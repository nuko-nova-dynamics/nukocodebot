// @effect-diagnostics nodeBuiltinImport:off - Resolve paths according to the receiving host.
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type ThreadBotConfig,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { linkedEnvironmentsOff, PeerForwarding, remoteTarget } from "../../peer/PeerForwarding.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { LINKED_FILE_WRITE, linkedBotCallRefusal } from "../linkedCommandAuthorization.ts";
import * as Project from "../../project/ProjectService.ts";
import { refusedHomePath, refusedWritePath } from "./refusedPaths.ts";
import { errno, isWriteRefusal, prepareChange, realOrSelf, writeRefusal } from "./change.ts";

const target = {
  path: TrimmedNonEmptyString,
  environmentId: Schema.optional(EnvironmentId),
};
const Parameters = Schema.Union([
  Schema.Struct({
    ...target,
    action: Schema.Literal("replace"),
    oldText: Schema.String,
    newText: Schema.String,
    replaceAll: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    ...target,
    action: Schema.Literal("create"),
    text: Schema.String,
    overwrite: Schema.optional(Schema.Boolean),
  }),
]);
type Parameters = typeof Parameters.Type;

const enabledHere = () => {
  if (McpInvocationContext.hiddenFromNonBots()) return true;
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  // A linked server forwards a Bot's call; the handler decides whether it may write.
  return scope?.thread === undefined && scope?.client?.linked === true;
};

export const NukoBotFileWrite = Tool.make("t3_bot_file_write", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ServerConfig.ServerConfig,
    SqlClient.SqlClient,
    ThreadManagement.ThreadManagementService,
  ],
  description:
    "Make a small change to one text file here or on a linked machine. Use replace for a unique match or create for a new file.",
  parameters: Parameters,
  success: Schema.Struct({
    path: Schema.String,
    action: Schema.Literals(["create", "replace"]),
    bytesBefore: Schema.Number,
    bytesAfter: Schema.Number,
    replacements: Schema.Number,
  }),
})
  .annotate(Tool.Title, "Change a file")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledHere);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const failure = (message: string, code: OrchestratorMcpFailure["code"] = "invalid_request") =>
  new OrchestratorMcpFailure({ code, message });

const fs = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      failure(
        isWriteRefusal(cause)
          ? cause.message
          : `File change failed (${errno(cause) ?? "filesystem error"}).`,
      ),
  });

/** The folders of the calling Bot's home project here: its root and every tracked folder. */
const homeRootsOf = Effect.fn("Nuko.botFileWriteHomeRoots")(function* (
  botConfig: ThreadBotConfig | null | undefined,
  environmentId: EnvironmentId,
) {
  const home = botConfig?.homeProject;
  if (home === undefined || home.environmentId !== environmentId) return [];
  const projects = yield* Effect.serviceOption(Project.ProjectService);
  if (Option.isNone(projects)) return [];
  const project = yield* projects.value
    .getById(home.projectId)
    .pipe(Effect.orElseSucceed(Option.none));
  if (Option.isNone(project)) return [];
  const { workspaceRoot, trackedFolders = [] } = project.value;
  return [workspaceRoot, ...trackedFolders.map((folder) => folder.path)];
});

const writeHere = Effect.fn("Nuko.botFileWriteHere")(function* (
  input: Parameters,
  homeRoots: ReadonlyArray<string> = [],
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const sender =
    scope.thread === undefined
      ? scope.client!.senderThread!
      : { environmentId: scope.environmentId, threadId: scope.thread.threadId };
  const home = yield* HostProcess.HomeDirectory;
  const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
  const written =
    input.path === "~"
      ? home
      : input.path.startsWith("~/")
        ? NodePath.join(home, input.path.slice(2))
        : input.path;
  if (!NodePath.isAbsolute(written) || written.includes("\0"))
    return yield* failure("Give an absolute path or one starting with ~/.");
  const platform = yield* HostProcess.Platform;
  if (
    platform === "win32" &&
    (NodePath.parse(written).root.startsWith("\\") ||
      written
        .slice(NodePath.parse(written).root.length)
        .split(/[\\/]/u)
        .some(
          (part) => part.includes(":") || (part !== "." && part !== ".." && /[. ]$/u.test(part)),
        ))
  )
    return yield* failure(
      "Give a local Windows path without alternate streams or trailing dots or spaces.",
    );
  const homes = [home, yield* fs(() => realOrSelf(home))];
  const protectedFolders = [stateDir, secretsDir].filter(Boolean);
  const resolvedFolders = yield* fs(() => Promise.all(protectedFolders.map(realOrSelf)));
  const resolvedHomeRoots = yield* fs(() => Promise.all(homeRoots.map(realOrSelf)));
  const refuse = (path: string) => {
    const homeReason = refusedHomePath(path, [...homeRoots, ...resolvedHomeRoots]);
    if (homeReason !== undefined) throw writeRefusal(`File change refused because ${homeReason}.`);
    for (const base of homes) {
      const reason = refusedWritePath(path, base, [...protectedFolders, ...resolvedFolders]);
      if (reason !== undefined) throw writeRefusal(`File change refused because ${reason}.`);
    }
  };
  const db = yield* SqlClient.SqlClient;
  const auditFailure = () =>
    failure(
      "The file change audit could not be saved. Check the file before retrying.",
      "orchestration_error",
    );
  yield* db`
    CREATE TABLE IF NOT EXISTS nuko_file_writes (
      id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, home_environment_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL, path TEXT NOT NULL, action TEXT NOT NULL,
      bytes_before INTEGER NOT NULL, bytes_after INTEGER NOT NULL, previous_sha256 TEXT
    )
  `.pipe(Effect.mapError(auditFailure));
  return yield* db
    .withTransaction(
      Effect.gen(function* () {
        const { result, previousHash, publish } = yield* fs(() =>
          prepareChange(NodePath.resolve(written), input, refuse),
        );
        const at = yield* Clock.currentTimeMillis;
        yield* db`
      INSERT INTO nuko_file_writes
        (at_ms, home_environment_id, bot_thread_id, path, action, bytes_before, bytes_after, previous_sha256)
      VALUES (${at}, ${sender.environmentId}, ${sender.threadId}, ${result.path}, ${result.action},
              ${result.bytesBefore}, ${result.bytesAfter}, ${previousHash})
    `;
        yield* db`
      DELETE FROM nuko_file_writes WHERE id IN (
        SELECT id FROM nuko_file_writes ORDER BY id DESC LIMIT -1 OFFSET 500
      )
    `;
        yield* fs(publish);
        return result;
      }),
    )
    .pipe(
      Effect.mapError((error) => (isMcpFailure(error) ? error : auditFailure())),
      Effect.uninterruptible,
    );
});

const TOO_OLD = /'t3_bot_file_write' not found|Unknown tool:? '?t3_bot_file_write/u;

const writeLinked = Effect.fn("Nuko.botFileWriteLinked")(function* (
  environmentId: EnvironmentId,
  input: Parameters,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.linkedEnvironments === false) return yield* linkedEnvironmentsOff;
  const forwarding = yield* Effect.serviceOption(PeerForwarding);
  if (Option.isNone(forwarding))
    return yield* failure("This machine cannot reach linked machines.", "orchestration_error");
  return yield* forwarding.value.call(scope, NukoBotFileWrite, environmentId, input).pipe(
    Effect.catchIf(
      (error) => TOO_OLD.test(error.message),
      Effect.fnUntraced(function* () {
        const links = yield* Effect.serviceOption(PeerLinks);
        const link = Option.isNone(links)
          ? Option.none()
          : yield* links.value.get(environmentId).pipe(Effect.orElseSucceed(Option.none));
        const machine = Option.isSome(link) ? link.value.label : environmentId;
        return yield* failure(
          `${machine}'s Nuko is too old to write files. Start a worker there with t3_thread_launch to change the file, or ask Julio to update Nuko on ${machine}.`,
          "capability_denied",
        );
      }),
    ),
  );
});

export const nukoBotFileWrite = Effect.fn("Nuko.botFileWrite")(function* (input: Parameters) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    const refusal = linkedBotCallRefusal(scope, LINKED_FILE_WRITE);
    if (refusal !== undefined) return yield* failure(refusal, "capability_denied");
    return yield* writeHere(input);
  }
  const bots = yield* BotService.BotService;
  if (scope.thread.subagent === true || !(yield* bots.isBot(scope.thread.threadId)))
    return yield* failure("Only a Bot can change files with this tool.", "capability_denied");
  const target =
    input.environmentId === undefined ? undefined : remoteTarget(scope, input.environmentId);
  if (target !== undefined) return yield* writeLinked(target, input);
  const caller = yield* loadCaller();
  const message =
    "This Bot cannot write files on this machine at its current mode. Start a worker thread instead.";
  const clientMode =
    scope.client === undefined ? undefined : McpInvocationContext.clientModeCeiling(scope.client);
  if (
    (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access") ||
    (clientMode !== undefined &&
      (clientMode.runtimeMode !== "full-access" || clientMode.interactionMode !== "default"))
  )
    return yield* failure(message, "capability_denied");
  yield* assertFullAccess(caller, message);
  // nuko: a Bot reads its home project but hands every change there to a worker.
  const homeRoots = yield* homeRootsOf(caller.caller?.botConfig, scope.environmentId);
  return yield* writeHere(input, homeRoots);
});

export const nukoBotFileWriteHandler = McpToolAccess.writes(nukoBotFileWrite, {
  linkedCallers: "allowed",
});
