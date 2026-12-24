import { nukoBotRoster } from "./botRoster.ts";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { nukoChief } from "@t3tools/contracts/nuko";
import * as ByteSize from "effect/ByteSize";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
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

export const ensureRoutine = Effect.fn("NukoCatchUp.ensureRoutine")(function* (checkout: string) {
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
  const roster = yield* nukoBotRoster(projection);
  const chief = nukoChief(roster);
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

/**
 * Starts a run of the checkout's catch-up routine now, launched like a scheduled run: a fresh
 * worker under the chief, refused while the routine's last run still works. A paused routine
 * stays paused.
 */
export const runRoutineNow = Effect.fn("NukoCatchUp.runRoutineNow")(function* (checkout: string) {
  const projects = yield* ProjectService.ProjectService;
  const routines = yield* RoutineService.RoutineService;
  const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
  const paths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceRoot = yield* paths.normalizeWorkspaceRoot(checkout);
  const project = (yield* projects.snapshot).projects.find(
    (candidate) => candidate.deletedAt === null && candidate.workspaceRoot === workspaceRoot,
  );
  const routine = (yield* routines.list()).routines.find(
    ({ task }) => task.projectId === project?.id && task.prompt === catchUpRoutinePrompt,
  );
  if (!routine)
    return yield* new CatchUpSetupError({
      message: "Set up the Nuko catch-up routine before starting it.",
    });
  if (!routine.task.enabled || routine.disabledReason !== null || routine.pausedWithBot)
    return yield* new CatchUpSetupError({
      message: routine.disabledReason ?? "The Nuko catch-up routine is paused.",
    });
  const started = yield* scheduled.runNow({ id: routine.task.id });
  if (started.threadId === null)
    return yield* new CatchUpSetupError({
      message: started.task.lastRunError ?? "The catch-up routine did not start a run.",
    });
  return { threadId: started.threadId };
});

const response = (status: number, reason: string) =>
  HttpServerResponse.jsonUnsafe({ reason }, { status, headers: { "cache-control": "no-store" } });

/** A local maintenance command: a bearer session with maintain and operate scopes, no origin. */
const route = <A, E, R>(
  path: "/api/nuko/catch-up/routine" | "/api/nuko/catch-up/run",
  handle: (checkout: string) => Effect.Effect<A, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      return HttpRouter.add(
        "POST",
        path,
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
          return yield* lock.withPermit(handle(input.checkout)).pipe(
            Effect.match({
              onFailure: (error) =>
                response(
                  409,
                  isCatchUpSetupError(error)
                    ? error.message
                    : "Could not use the Nuko catch-up routine.",
                ),
              onSuccess: (result) => HttpServerResponse.jsonUnsafe(result),
            }),
          );
        }),
      );
    }),
  );

export const withCatchUpRoutine = <A, E, R>(routes: Layer.Layer<A, E, R>) =>
  Layer.mergeAll(
    routes,
    route("/api/nuko/catch-up/routine", ensureRoutine).pipe(Layer.provide(ProjectionStore.layer)),
    route("/api/nuko/catch-up/run", runRoutineNow),
  );
