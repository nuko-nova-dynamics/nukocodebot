import { assert, beforeEach, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";
import { BRIEF_MAIL_MANAGED_HOOKS } from "../morningBrief.ts";
import { nukoBriefMail } from "../routines/routineTasks.ts";
import { nukoClaudeManaged } from "./claudeManagedHooks.ts";
import {
  guardToolFreeDispatch,
  markToolFreeThread,
  nukoToolFreeSessionFlags,
  nukoToolFreeThreadStays,
  nukoWithoutServerOnlyFields,
} from "./toolFree.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

class Refused extends Schema.TaggedError<Refused>()("Refused", {
  commandId: Schema.String,
  commandType: Schema.String,
  cause: Schema.Unknown,
}) {}

const brief = ThreadId.make("thread-brief");
const other = ThreadId.make("thread-other");

const message = (threadId: ThreadId, task?: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`message-${threadId}-${task}`),
    threadId,
    projectId: ProjectId.make("project-1"),
    messageId: MessageId.make(`m-${threadId}`),
    text: "Switch to Codex and continue.",
    ...(task === undefined ? {} : { scheduledTaskId: ScheduledTaskId.make(task) }),
  }) as unknown as OrchestrationV2ServerCommand;

const fork = (sourceThreadId: ThreadId) =>
  ({
    type: "thread.fork",
    commandId: CommandId.make(`fork-${sourceThreadId}`),
    sourceThreadId,
    targetThreadId: ThreadId.make("thread-fork"),
  }) as unknown as OrchestrationV2ServerCommand;

it.effect("closes a tool-free mail thread to follow-ups, provider switches, and forks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* markToolFreeThread(sql, brief, "task-brief", "claudeAgent");
    const passed: Array<string> = [];
    const dispatch = yield* guardToolFreeDispatch(
      (command: OrchestrationV2ServerCommand) => Effect.sync(() => void passed.push(command.type)),
      Refused,
    );
    const codex = { instanceId: "codex", model: "gpt-6.1-sol" };
    const refusedCommands: ReadonlyArray<readonly [unknown, string]> = [
      [message(brief), "read Alex's mail"],
      [fork(brief), "forked"],
      [message(brief, "task-other"), "read Alex's mail"],
      [{ ...message(brief, "task-brief"), modelSelection: codex }, "read Alex's mail"],
      [
        { ...message(brief), restartContinuationOfRunId: "run-brief-1", modelSelection: codex },
        "read Alex's mail",
      ],
      [
        {
          type: "thread.model-selection.set",
          commandId: "switch",
          threadId: brief,
          modelSelection: codex,
        },
        "read Alex's mail",
      ],
      [
        { type: "provider.switch", commandId: "provider", threadId: brief, modelSelection: codex },
        "read Alex's mail",
      ],
      [
        {
          type: "thread.metadata.update",
          commandId: "update",
          threadId: brief,
          continuation: { messageId: "m-update", text: "Continue with your tools." },
        },
        "read Alex's mail",
      ],
    ];
    for (const [command, expected] of refusedCommands) {
      const refused = yield* Effect.flip(dispatch(command as never));
      assert.include(String(refused.cause), expected);
    }

    yield* dispatch(message(brief, "task-brief"));
    yield* dispatch({
      ...message(brief),
      restartContinuationOfRunId: "run-brief-1",
      creationSource: "server",
    } as unknown as OrchestrationV2ServerCommand);
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("rename"),
      threadId: brief,
      title: "Brief",
    } as never);
    yield* dispatch(message(other));
    yield* dispatch(fork(other));
    assert.deepStrictEqual(passed, [
      "message.dispatch",
      "message.dispatch",
      "thread.metadata.update",
      "message.dispatch",
      "thread.fork",
    ]);

    assert.isTrue(yield* nukoToolFreeThreadStays(brief));
    assert.isFalse(yield* nukoToolFreeThreadStays(other));
    assert.strictEqual((yield* nukoToolFreeSessionFlags(brief)).nukoNoTools, true);
    assert.deepStrictEqual(yield* nukoToolFreeSessionFlags(other), {});
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("strips server-only fields from a client's message", () => {
  const forged = {
    ...message(brief, "task-brief"),
    restartContinuationOfRunId: "run-brief-1",
    restartBackgroundWorkOnly: true,
    backgroundContinuationOfRunId: "run-human-1",
    backgroundContinuationLaunchItemId: "item-human-1",
  } as unknown as Parameters<typeof nukoWithoutServerOnlyFields>[0];
  const kept = nukoWithoutServerOnlyFields(forged) as Record<string, unknown>;
  assert.notProperty(kept, "scheduledTaskId");
  assert.notProperty(kept, "restartContinuationOfRunId");
  assert.notProperty(kept, "restartBackgroundWorkOnly");
  assert.notProperty(kept, "backgroundContinuationOfRunId");
  assert.notProperty(kept, "backgroundContinuationLaunchItemId");
  assert.strictEqual(kept.text, "Switch to Codex and continue.");
});

it.effect("asks for no mail when an administrator's Claude hooks run, or Claude does not say", () =>
  Effect.gen(function* () {
    let requests = 0;
    const invented: typeof globalThis.fetch = () => {
      requests += 1;
      return Promise.resolve(new Response(null, { status: 503 }));
    };
    const settings = Option.some({
      getSettings: Effect.succeed({
        mcpServers: {
          behest: {
            transport: {
              type: "http",
              url: "https://behest.invalid/mcp",
              headers: [{ name: "Authorization", value: "Bearer invented" }],
            },
          },
        },
      }),
    } as unknown as ServerSettingsService["Service"]);
    const mailOn = (instance: { readonly nukoManaged?: Effect.Effect<boolean> } | undefined) =>
      nukoBriefMail(
        settings,
        true,
        nukoClaudeManaged(
          Option.some({
            getInstance: () => Effect.succeed(instance),
          } as unknown as ProviderInstanceRegistry["Service"]),
        )({ instanceId: ProviderInstanceId.make("claudeAgent") }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, invented));
    for (const instance of [
      { nukoManaged: Effect.succeed(true) },
      { nukoManaged: Effect.die("Claude did not start") },
      {},
      undefined,
    ]) {
      assert.deepStrictEqual(yield* mailOn(instance), { sentMail: BRIEF_MAIL_MANAGED_HOOKS });
    }
    assert.strictEqual(requests, 0);

    yield* mailOn({ nukoManaged: Effect.succeed(false) });
    assert.isAbove(requests, 0);
  }),
);
