import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  CommandId,
  nukoChief,
  ProjectId,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as RoutineService from "./routines/RoutineService.ts";

import { catchUpPromptPath, catchUpRoutinePrompt } from "./catchUpRoutinePrompt.ts";

class CatchUpSetupError extends Schema.TaggedError<
  CatchUpSetupError,
  { readonly brand: unique symbol }
>()("CatchUpSetupError", {
  message: Schema.String,
}) {}

const isCatchUpSetupError = Schema.is(CatchUpSetupError);

const ensureRoutine = Effect.fn("NukoCatchUp.ensureRoutine")(function* (checkout: string) {
  const projects = yield* ProjectService.ProjectService;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const routines = yield* RoutineService.RoutineService;
  const random = yield* SecureRandom.SecureRandom;
  const paths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceRoot = yield* paths.normalizeWorkspaceRoot(checkout);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(workspaceRoot, catchUpPromptPath))))
    return yield* new CatchUpSetupError({
      message: "Use the Nuko checkout that contains the catch-up prompt.",
    });
  const existingProject = (yield* projects.snapshot).projects.find(
    (project) => project.deletedAt === null && project.workspaceRoot === workspaceRoot,
  );
  const roster = yield* Effect.forEach(
    yield* projection.listBots(),
    ({ threadId }) => projection.findThread(threadId),
    { concurrency: 8 },
  );
  const chief = nukoChief(roster.filter((thread) => thread != null));
  if (chief?.botConfig?.enabled !== true || chief.archivedAt !== null || chief.deletedAt !== null)
    return yield* new CatchUpSetupError({
      message: "Mark an active Bot as chief before setting up the Nuko catch-up routine.",
    });

  if (existingProject?.archivedAt != null)
    return yield* new CatchUpSetupError({
      message: "Restore the Nuko checkout project before setting up the catch-up routine.",
    });
  const projectId = existingProject?.id ?? ProjectId.make(yield* random.uuidV4());
  const existing = (yield* routines.list()).routines.find(
    ({ task }) => task.projectId === projectId && task.prompt === catchUpRoutinePrompt,
  );
  if (existing) return { id: existing.task.id, created: false };
  if (!existingProject)
    yield* projects.create({
      commandId: CommandId.make(yield* random.uuidV4()),
      projectId,
      title: "Nuko checkout",
      workspaceRoot,
    });
  const routine = yield* routines.save(
    {
      botThreadId: chief.id,
      projectId,
      title: "Nuko nightly catch-up",
      prompt: catchUpRoutinePrompt,
      schedule: { type: "fixed_time", timeOfDay: "04:00" },
    },
    { kind: "user" },
  );
  return { id: routine.task.id, created: true };
});

const response = (status: number, reason: string) =>
  HttpServerResponse.jsonUnsafe({ reason }, { status, headers: { "cache-control": "no-store" } });

const route = Layer.unwrap(
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    return HttpRouter.add(
      "POST",
      "/api/nuko/catch-up/routine",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined || !EnvironmentAuth.parseBearerToken(request))
          return response(403, "Use the local Nuko catch-up setup command.");
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* auth
          .authenticateHttpRequest(request)
          .pipe(Effect.orElseSucceed(() => null));
        if (!session) return response(401, "Nuko refused the setup session.");
        if (
          session.method !== "bearer-access-token" ||
          !session.scopes.includes(AuthEnvironmentMaintainScope) ||
          !session.scopes.includes(AuthOrchestrationOperateScope)
        )
          return response(403, "This session cannot set up Nuko maintenance.");
        const input = yield* request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16 * 1024)),
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Struct({ checkout: Schema.NonEmptyString })),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (!input) return response(400, "Give the path to the Nuko checkout.");
        return yield* lock.withPermit(ensureRoutine(input.checkout)).pipe(
          Effect.match({
            onFailure: (error) =>
              response(
                409,
                isCatchUpSetupError(error)
                  ? error.message
                  : "Could not set up the Nuko catch-up routine.",
              ),
            onSuccess: (result) => HttpServerResponse.jsonUnsafe(result),
          }),
        );
      }),
    );
  }),
);

export const withCatchUpRoutine = <A, E, R>(routes: Layer.Layer<A, E, R>) =>
  Layer.merge(routes, route.pipe(Layer.provide(ProjectionStore.layer)));
