import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotService from "../bots/BotService.ts";
import * as Mcp from "../mcp/McpInvocationContext.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { assertFullAccess, readCaller } from "../mcp/threadAccess.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { LINKED_COMMAND, linkedBotCallRefusal } from "./linkedCommandAuthorization.ts";
import { nukoLinkedBotLaunch } from "./linkedBotLaunchMode.ts";
import {
  makeCommandSecretMask,
  maskCommandText,
  runLinkedCommand,
} from "./linkedCommandProcess.ts";
import {
  LinkedCommandSecrets,
  LinkedSecretReferences,
  NUKO_LINKED_SECRET_RUN,
  readLinkedCommandSecrets,
  resolveLinkedCommandSecrets,
} from "./linkedCommandSecrets.ts";
import { nukoLoginPath } from "./loginPath.ts";

const commandFields = {
  command: TrimmedNonEmptyString.check(
    Schema.isMaxLength(32_000),
    Schema.isPattern(/^[^\r\n\0]+$/u),
  ),
  cwd: Schema.optional(Schema.String),
  timeoutSeconds: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 45 }))),
};
const encodeSecretNames = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const result = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
  outputCharacters: Schema.Int,
  note: Schema.optional(Schema.String),
});
const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  success: result,
} as const;
const failure = (message: string, code: OrchestratorMcpFailure["code"] = "capability_denied") =>
  new OrchestratorMcpFailure({ code, message });

const peerRun = <Name extends "t3_bot_linked_run" | typeof NUKO_LINKED_SECRET_RUN>(name: Name) =>
  Tool.make(name, {
    ...common,
    description: "Run a short command for a Bot over its full-access link.",
    dependencies: [
      Mcp.McpInvocationContext,
      SqlClient.SqlClient,
      Path.Path,
      Threads.ThreadManagementService,
    ],
    parameters: Schema.Struct(commandFields),
  }).annotate(McpSchema.EnabledWhen, () => {
    const fiber = Fiber.getCurrent();
    const scope = fiber && Context.getOrUndefined(fiber.context, Mcp.McpInvocationContext);
    return scope !== undefined && nukoLinkedBotLaunch(scope);
  });

export const NukoPeerRun = peerRun("t3_bot_linked_run");
export const NukoPeerSecretRun = peerRun(NUKO_LINKED_SECRET_RUN);

export const NukoBotRun = Tool.make("t3_bot_run", {
  ...common,
  description:
    "Run one non-interactive shell command on a linked machine with a 30-second default and 45-second maximum. Use a worker for longer work or anything that needs to keep running. With 1Password access, secrets maps up to 8 environment variable names to op://vault/item/field references.",
  dependencies: [Mcp.McpInvocationContext, BotService.BotService, Threads.ThreadManagementService],
  parameters: Schema.Struct({
    environmentId: EnvironmentId,
    ...commandFields,
    secrets: Schema.optional(LinkedSecretReferences),
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, Mcp.hiddenFromNonBots);

export const nukoBotRunHandler = Effect.fn("Nuko.forwardLinkedCommand")(function* (
  input: typeof NukoBotRun.parametersSchema.Type,
) {
  const scope = yield* Mcp.McpInvocationContext;
  const bots = yield* BotService.BotService;
  if (
    scope.thread === undefined ||
    scope.thread.subagent === true ||
    !(yield* bots.isBot(scope.thread.threadId))
  ) {
    return yield* failure("Only a live Bot can run a linked command.");
  }
  const forwarding = yield* Effect.serviceOption(PeerForwarding);
  if (scope.linkedEnvironments === false || Option.isNone(forwarding))
    return yield* failure("Linked environments are unavailable here.");
  const { secrets, environmentId, ...command } = input;
  if (secrets !== undefined && Object.keys(secrets).length > 0) {
    yield* assertFullAccess(
      yield* readCaller(),
      "This Bot cannot run linked commands at its current mode. Start a worker thread instead.",
    );
    const values = yield* resolveLinkedCommandSecrets(secrets);
    return yield* forwarding.value.call(scope, NukoPeerSecretRun, environmentId, command).pipe(
      Effect.provideService(LinkedCommandSecrets, values),
      Effect.mapError((error) =>
        peerLacksTool(error)
          ? failure(
              "This linked machine does not support commands with 1Password secrets. Update it before trying again.",
            )
          : error,
      ),
    );
  }
  return yield* forwarding.value
    .call(scope, NukoPeerRun, environmentId, command)
    .pipe(
      Effect.mapError((error) =>
        peerLacksTool(error)
          ? failure(
              "This linked machine did not offer Bot commands. Check the link or start a worker thread instead.",
            )
          : error,
      ),
    );
});

const peerLacksTool = (error: OrchestratorMcpFailure) =>
  /unknown tool|tool .*not found|no tool (?:named|found)/iu.test(error.message);

const runPeerCommand = Effect.fn("Nuko.runLinkedCommand")(function* (
  input: typeof NukoPeerRun.parametersSchema.Type,
  withSecrets: boolean,
) {
  const scope = yield* Mcp.McpInvocationContext;
  const refusal = linkedBotCallRefusal(scope, LINKED_COMMAND);
  if (refusal !== undefined) return yield* failure(refusal);
  const secrets = withSecrets ? yield* readLinkedCommandSecrets : {};
  if ((yield* HostProcess.Platform) === "win32") {
    return yield* failure(
      "Linked commands require POSIX process groups. Start a worker thread on Windows.",
    );
  }
  const home = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;
  const folder = input.cwd ?? home;
  const cwd =
    folder === "~" ? home : folder.startsWith("~/") ? path.join(home, folder.slice(2)) : folder;
  if (!path.isAbsolute(cwd) || cwd.includes("\0")) {
    return yield* failure("Use an absolute working directory or ~/.", "invalid_request");
  }

  const db = yield* SqlClient.SqlClient;
  const sender = scope.client!.senderThread!;
  const environment = { ...(yield* HostProcess.Environment), PATH: yield* nukoLoginPath() };
  const startedAt = yield* Clock.currentTimeMillis;
  const auditFailure = () =>
    failure("The command audit record could not be written.", "orchestration_error");
  const redact = makeCommandSecretMask(secrets);
  return yield* Effect.acquireUseRelease(
    db
      .withTransaction(
        Effect.gen(function* () {
          yield* db`
            CREATE TABLE IF NOT EXISTS nuko_linked_command_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT, started_at_ms INTEGER NOT NULL,
              home_environment_id TEXT NOT NULL, bot_thread_id TEXT NOT NULL, command TEXT NOT NULL,
              cwd TEXT NOT NULL, exit_code INTEGER, duration_ms INTEGER, secret_names TEXT
            )
          `;
          const columns = yield* db<{ name: string }>`PRAGMA table_info(nuko_linked_command_runs)`;
          if (!columns.some((column) => column.name === "secret_names")) {
            yield* db`ALTER TABLE nuko_linked_command_runs ADD COLUMN secret_names TEXT`;
          }
          const [row] = yield* db<{ id: number }>`
        INSERT INTO nuko_linked_command_runs
          (started_at_ms, home_environment_id, bot_thread_id, command, cwd, secret_names)
        VALUES (${startedAt}, ${sender.environmentId}, ${sender.threadId},
                ${maskCommandText(redact(input.command).text)}, ${redact(cwd).text},
                ${withSecrets ? encodeSecretNames(Object.keys(secrets)) : null})
        RETURNING id
      `;
          yield* db`
        DELETE FROM nuko_linked_command_runs WHERE id IN (
          SELECT id FROM nuko_linked_command_runs ORDER BY id DESC LIMIT -1 OFFSET 500
        )
      `;
          return {
            id: row!.id,
            execution: undefined as ReturnType<typeof runLinkedCommand> | undefined,
          };
        }),
      )
      .pipe(Effect.mapError(auditFailure)),
    (run) =>
      Effect.tryPromise({
        try: (signal) => {
          run.execution = runLinkedCommand(
            input.command,
            cwd,
            (input.timeoutSeconds ?? 30) * 1000,
            environment,
            signal,
            secrets,
          );
          return run.execution;
        },
        catch: () =>
          failure("The command could not be started in that directory.", "orchestration_error"),
      }),
    (run) =>
      Effect.gen(function* () {
        const outcome = yield* Effect.promise(async () => run.execution?.catch(() => undefined));
        const duration = (yield* Clock.currentTimeMillis) - startedAt;
        yield* db`
        UPDATE nuko_linked_command_runs
        SET exit_code = ${outcome?.exitCode ?? null}, duration_ms = ${Math.max(0, duration)}
        WHERE id = ${run.id}
      `.pipe(Effect.orDie);
      }),
  );
});

export const nukoPeerRunHandler = (input: typeof NukoPeerRun.parametersSchema.Type) =>
  runPeerCommand(input, false);

export const nukoPeerSecretRunHandler = (input: typeof NukoPeerSecretRun.parametersSchema.Type) =>
  runPeerCommand(input, true);
