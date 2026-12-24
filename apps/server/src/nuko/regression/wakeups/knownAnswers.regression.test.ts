import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../../botWakeBatch.ts";
import { ensureCheckBacksTable } from "../../checkBacks/store.ts";
import { nukoQueuedNewsIsOver } from "../../queuedNews.ts";
import { nukoReadHoldsTheEnd } from "../../readAnswers.ts";
import { answers, createsBots, linkedTurnEnds } from "../bot-messaging/ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");
const worker = Thread.ref("worker-one");
const RUN = "ONE";
const WAKE = "nuko:checkback:cb_1";

const threadRead = (over: { readonly run?: string; readonly cut?: boolean } = {}) => ({
  structuredContent: {
    thread: { threadId: worker },
    recentRuns: [
      {
        runId: over.run ?? RUN,
        ordinal: 2,
        status: over.run === undefined ? "completed" : "running",
      },
      { runId: "before", ordinal: 1, status: "completed" },
    ],
    items: [
      { position: 7, runId: RUN, type: "assistant_message", textTruncated: over.cut === true },
      { position: 6, runId: RUN, type: "user_message", textTruncated: false },
    ],
    hasMore: true,
  },
});

const botCalls = (toolName: string, output: object): Steps =>
  Story.emit(Provider.toolCompleted(bot, { toolName, input: {}, output }));

const checkBackFires = (note: string): Steps =>
  Story.perform(
    "a check-back fires",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* ensureCheckBacksTable(sql);
      const until = { type: "pr_checks_done", pr: "https://github.com/acme/app/pull/12" };
      yield* sql`
        INSERT INTO nuko_check_backs (
          check_back_id, bot_thread_id, run_at, note, state, set_by, created_at, wake_id, until_json
        ) VALUES (
          'cb_1', ${bot}, '1970-01-02T00:00:00.000Z', ${note}, 'sent', 'bot',
          '1970-01-01T00:00:00.000Z', ${WAKE}, ${JSON.stringify(until)}
        )
      `;
      const shell = yield* threads.getThreadShell(bot);
      yield* threads.sendToThread({
        projectId: shell!.projectId,
        commandId: CommandId.make(WAKE),
        messageId: MessageId.make(WAKE),
        threadId: bot,
        text: `Checks passed. Note: ${note}`,
        notification: {
          source: { kind: "system" },
          outcome: "completed",
          summary: "Check-back",
        },
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      });
    }),
  );

const whileTheBotWorks = (
  name: string,
  steps: ReadonlyArray<Steps>,
  ...after: ReadonlyArray<Steps>
) =>
  Story.make({ name, openEnded: true })(
    ...[
      createsBots(bot, other),
      Story.when(Thread.send(bot, "Check the deploy")),
      Story.turnStarts(bot, /Check the deploy/),
      ...steps,
      answers(bot, "Deployed."),
      ...after,
    ].flat(),
  );
const assertTurnsLeft = (expected: number) =>
  Story.projection(bot, ({ runs }: OrchestrationV2ThreadProjection) => {
    assert.lengthOf(
      runs.filter(({ status }) => status === "queued" || status === "running"),
      expected,
    );
  });
const merged = {
  structuredContent: { repository: "acme/app", number: 12, state: "merged" },
};

// Regression for #190
describe("news that waits in a Bot's queue", () => {
  it.effect("#190 starts no turn when the Bot read that answer meanwhile", () =>
    whileTheBotWorks(
      "read-meanwhile",
      [linkedTurnEnds(bot, RUN, worker), botCalls("mcp__t3-code__t3_thread_read", threadRead())],
      assertTurnsLeft(0),
    ),
  );

  it.effect("#190 starts a turn when what the Bot read was cut off", () =>
    whileTheBotWorks(
      "read-cut-off",
      [
        linkedTurnEnds(bot, RUN, worker),
        botCalls("mcp__t3-code__t3_thread_read", threadRead({ cut: true })),
      ],
      Story.turnStarts(bot, /ONE completed/),
      assertTurnsLeft(1),
    ),
  );

  it.effect("#190 starts no turn for the checks of a pull request the Bot merged meanwhile", () =>
    whileTheBotWorks(
      "merged-meanwhile",
      [
        checkBackFires("If checks pass, merge #12."),
        botCalls("mcp__t3-code__pull_request_merge", merged),
      ],
      assertTurnsLeft(0),
    ),
  );

  it.effect("#190 starts a turn when the note asks for something after the merge", () =>
    whileTheBotWorks(
      "after-the-merge",
      [
        checkBackFires("After the merge, deploy it."),
        botCalls("mcp__t3-code__pull_request_merge", merged),
      ],
      Story.turnStarts(bot, /After the merge/),
      assertTurnsLeft(1),
    ),
  );
});

// Regression for #190
it("#190 a read holds an answer only when that turn is the newest, over, and read to its end", () => {
  const holds = (read: object, input = {}) =>
    nukoReadHoldsTheEnd(
      { input: JSON.stringify(input), output: JSON.stringify(read) },
      worker,
      RunId.make(RUN),
    );
  assert.isTrue(holds(threadRead()));
  assert.isFalse(holds(threadRead({ cut: true })));
  assert.isFalse(holds(threadRead({ run: "next" })));
  assert.isFalse(holds(threadRead(), { beforePosition: 9 }));
  assert.isFalse(holds(threadRead(), { afterPosition: 2 }));
  assert.isFalse(holds({ structuredContent: { thread: { threadId: worker } } }));
});

// Regression for #190
it.effect("#190 an update the worker's end replaced does not keep a read answer waiting", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    const batches = makeBotWakeBatch(sql);
    const at = { environmentId: EnvironmentId.make("mac"), threadId: worker };
    const update = (key: string) => ({
      key,
      text: key,
      notification: {
        source: { kind: "system" as const },
        outcome: "completed" as const,
        summary: key,
      },
    });
    yield* batches.queue(bot, update("stalled"), 1, undefined, undefined, at, true);
    yield* batches.queue(
      bot,
      update(`["mac","${worker}","${bot}","run:${RUN}"]`),
      2,
      undefined,
      at,
    );
    const batch = yield* batches.next(bot, "1", new Set());
    const message = { id: `bot-wake:${batch!.id}`, createdBy: "agent", notification: {}, text: "" };
    const over = nukoQueuedNewsIsOver(
      sql,
      { threadId: bot, userMessageId: message.id, nukoVisibility: "private" } as never,
      [message] as never,
    );
    assert.isFalse(yield* over);

    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES ('reader', ${bot}, 1, 'codex', 'completed', ${now}, '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES ('read', ${bot}, 'reader', 1, 'dynamic_tool', 'completed', ${now}, ${JSON.stringify({
        toolName: "mcp__t3-code__t3_thread_read",
        input: {},
        output: threadRead(),
      })})
    `;
    assert.isTrue(yield* over);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
