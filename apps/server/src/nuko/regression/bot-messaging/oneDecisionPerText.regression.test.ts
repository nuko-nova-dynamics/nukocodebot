import * as SlowClock from "../../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { NukoShows } from "@t3tools/contracts/nuko/botTurnNote";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import {
  nukoAlertTextOf,
  nukoLoadRunAlertReplies,
  nukoLoadRunHumanReplies,
} from "../../notifications/messagedKind.ts";
import { makeNukoStoreOldTexts } from "../../oldTexts.ts";
import { makeNukoRunVisibility } from "../../runVisibility.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("These checks run no provider session."),
};
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProviderReplayHarness.layerWithRegistry(
    { name: "nuko-one-decision" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

type Phase = "commentary" | "final_answer";
type Step =
  | {
      readonly text: string;
      readonly phase?: Phase;
      readonly streaming?: true;
      readonly cut?: true;
    }
  | { readonly stop: string; readonly by?: "a worker" }
  | { readonly owner: string; readonly above?: string }
  | { readonly studio: string }
  | { readonly result: RunId }
  | { readonly tool: string }
  | { readonly saves: string }
  | { readonly end: OrchestrationV2Run["status"] };

let written = 0;
const startRun = Effect.fnUntraced(function* (bot: ThreadId, by: "owner" | "routine" | "studio") {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  written += 1;
  const messageId = MessageId.make(`start:${bot}:${by}:${written}`);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`dispatch:${messageId}`),
    threadId: bot,
    messageId,
    text: "Start",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    ...(by === "owner"
      ? { createdBy: "user", creationSource: "mobile" }
      : by === "routine"
        ? {
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:hotels"),
          }
        : {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:studio"),
          }),
  });
  const { runs } = yield* orchestrator.getThreadProjection(bot);
  return runs.find((run) => run.userMessageId === messageId)!.id;
});

const newBot = Effect.fnUntraced(function* (name: string) {
  const bot = ThreadId.make(`thread:one-decision:${name}`);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`create:${name}`),
    threadId: bot,
    projectId: ProjectId.make("project:one-decision"),
    title: "Nico",
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: "/tmp/one-decision",
    botConfig: { enabled: true, muteChildren: false },
  });
  return bot;
});

const play = Effect.fnUntraced(function* (bot: ThreadId, runId: RunId, steps: ReadonlyArray<Step>) {
  const sink = yield* EventSink.EventSinkV2;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const itemId = (name: string) => TurnItemId.make(`item:${runId}:${name}`);
  for (const step of steps) {
    written += 1;
    const now = yield* DateTime.now;
    const { turnItems, runs } = yield* store.getThreadRecords(bot, ["turnItems", "runs"], {
      turnItemRunId: runId,
      runIds: [runId],
    });
    const event = (type: string, payload: object) => ({
      id: EventId.make(`event:${runId}:${written}:${type}`),
      type,
      threadId: bot,
      runId,
      occurredAt: now,
      payload,
    });
    if ("end" in step) {
      const run = runs.find((candidate) => candidate.id === runId)!;
      yield* sink.write({
        events: [event("run.updated", { ...run, status: step.end, completedAt: now })],
      } as never);
      continue;
    }
    const name =
      "text" in step
        ? step.text
        : "owner" in step
          ? step.owner
          : "studio" in step
            ? step.studio
            : "tool" in step
              ? step.tool
              : "saves" in step
                ? step.saves
                : "stop" in step
                  ? step.stop
                  : "result";
    const existing = turnItems.find((item) => item.id === itemId(name));
    const scope = { threadId: bot, runId, nodeId: null };
    const messageId = MessageId.make(`message:${runId}:${name}`);
    const item = {
      ...scope,
      id: itemId(name),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: existing?.ordinal ?? Math.max(0, ...turnItems.map(({ ordinal }) => ordinal)) + 1,
      title: null,
      status:
        "text" in step && step.streaming
          ? "running"
          : "text" in step && step.cut
            ? "interrupted"
            : "completed",
      startedAt: now,
      completedAt: "text" in step && step.streaming ? null : now,
      updatedAt: now,
    };
    if ("tool" in step) {
      yield* sink.write({
        events: [event("turn-item.updated", { ...item, type: "command_execution", input: name })],
      } as never);
      continue;
    }
    if ("stop" in step) {
      yield* sink.write({
        events: [
          event("turn-item.updated", {
            ...item,
            type: "run_interrupt_request",
            message: step.stop,
            ...(step.by === undefined ? {} : { stoppedBy: { threadId: "thread:worker" } }),
          }),
        ],
      } as never);
      continue;
    }
    if ("saves" in step) {
      yield* sink.write({
        events: [
          event("turn-item.updated", {
            ...item,
            type: "dynamic_tool",
            toolName: "mcp__t3-code__t3_bot_note_write",
            input: {},
            output: {},
          }),
        ],
      } as never);
      continue;
    }
    if ("text" in step) {
      yield* sink.write({
        events: [
          event("turn-item.updated", {
            ...item,
            type: "assistant_message",
            messageId,
            text: name,
            streaming: step.streaming === true,
            ...(step.phase === undefined ? {} : { phase: step.phase }),
          }),
        ],
      } as never);
      continue;
    }
    const sender =
      "owner" in step
        ? { createdBy: "user", creationSource: "mobile" }
        : "studio" in step
          ? {
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("thread:studio"),
            }
          : { createdBy: "agent", creationSource: "server" };
    yield* sink.write({
      events: [
        event("message.updated", {
          ...scope,
          ...sender,
          id: messageId,
          role: "user",
          text: name,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          ...("result" in step
            ? { delegatedCompletion: { parentRunId: step.result, taskIds: [], generation: 1 } }
            : {}),
        }),
        event("turn-item.updated", {
          ...item,
          ...sender,
          type: "user_message",
          messageId,
          text: name,
          attachments: [],
          inputIntent: "steer",
        }),
      ],
      ...("owner" in step && step.above !== undefined
        ? { moveTurnItemBefore: { itemId: item.id, beforeItemId: itemId(step.above) } }
        : {}),
    } as never);
  }
});

const values = Effect.fnUntraced(function* (bot: ThreadId, runId: RunId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { turnItems } = yield* store.getThreadRecords(bot, ["turnItems"], {
    turnItemRunId: runId,
  });
  return Object.fromEntries(
    turnItems
      .filter(
        (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
          item.type === "assistant_message",
      )
      .map((item) => [item.text, item.nukoShows ?? null]),
  );
});

// Regression for #483
it.layer(layerTest)("#483 one decision per text", (it) => {
  const decides = (
    title: string,
    by: "routine" | "studio",
    steps: (owners: RunId) => ReadonlyArray<Step>,
    expected: Readonly<Record<string, string | null>>,
  ) =>
    it.effect(`#483 ${title}`, () =>
      Effect.gen(function* () {
        const bot = yield* newBot(title);
        const owners = yield* startRun(bot, "owner");
        yield* play(bot, owners, [{ text: "On it." }, { end: "completed" }]);
        assert.deepStrictEqual(yield* values(bot, owners), { "On it.": "answer" });
        const runId = yield* startRun(bot, by);
        yield* play(bot, runId, steps(owners));
        assert.deepStrictEqual(yield* values(bot, runId), expected);
      }),
    );

  decides(
    "keeps an answer Alex got after a result opened the turn",
    "routine",
    (owners) => [
      { text: "The card was declined." },
      { result: owners },
      { text: "The guest list is printed.", phase: "final_answer" },
      { owner: "Any news?" },
      { text: "Friday at 6 PM.", phase: "final_answer" },
      { end: "completed" },
    ],
    {
      "The card was declined.": "kept",
      "The guest list is printed.": "answer",
      "Friday at 6 PM.": "answer",
    },
  );

  decides(
    "keeps a working text to itself when a message is placed above it later",
    "routine",
    () => [
      { text: "The card was declined." },
      { owner: "Any news?" },
      { owner: "And the hotel?", above: "The card was declined." },
      { text: "Friday at 6 PM." },
      { end: "completed" },
    ],
    { "The card was declined.": "kept", "Friday at 6 PM.": "answer" },
  );

  decides(
    "shows an answer when the message it answers opens the turn late",
    "routine",
    () => [
      { text: "Reading the mail." },
      { tool: "mail" },
      { text: "Friday at 6 PM." },
      { owner: "Any news?", above: "Friday at 6 PM." },
      { end: "completed" },
    ],
    { "Reading the mail.": "kept", "Friday at 6 PM.": "answer" },
  );

  decides(
    "decides a text that Alex's message overtook once it is finished",
    "routine",
    () => [
      { owner: "Any news?" },
      { text: "Friday at 6 PM.", streaming: true },
      { owner: "And the hotel?" },
      { text: "Friday at 6 PM." },
      { text: "Booked." },
      { end: "completed" },
    ],
    { "Friday at 6 PM.": "answer", "Booked.": "answer" },
  );

  decides(
    "keeps its decision when a text is written again after the end, and shows a late one",
    "routine",
    () => [
      { owner: "Any news?" },
      { text: "Looking.", phase: "commentary" },
      { text: "Friday at 6 PM.", phase: "final_answer" },
      { end: "completed" },
      { text: "Friday at 6 PM.", phase: "commentary" },
      { text: "Here is the map." },
    ],
    { "Looking.": null, "Friday at 6 PM.": "answer", "Here is the map.": "answer" },
  );

  decides(
    "gives another Bot its answer and shows Alex none",
    "studio",
    () => [{ text: "The invoice is paid." }, { end: "completed" }],
    { "The invoice is paid.": "bot" },
  );

  decides(
    "shows what a cut turn left without quoting a progress note",
    "routine",
    () => [
      { owner: "Any news?" },
      { text: "Calling the venue.", phase: "commentary" },
      { end: "cancelled" },
    ],
    { "Calling the venue.": "also" },
  );

  decides(
    "never takes Claude Code's own filler for the answer",
    "routine",
    (owners) => [
      { result: owners },
      { text: "The guest list is printed." },
      { text: "No response requested." },
      { end: "completed" },
    ],
    { "The guest list is printed.": "answer", "No response requested.": null },
  );

  decides(
    "keeps working text hidden when Alex writes after a result opened the turn",
    "routine",
    (owners) => [
      { result: owners },
      { text: "Checking the inbox first." },
      { tool: "mail" },
      { owner: "Any news?" },
      { end: "completed" },
    ],
    { "Checking the inbox first.": "kept" },
  );

  decides(
    "keeps a text to itself that was still being written when a result opened the turn",
    "routine",
    (owners) => [
      { text: "The card was declined.", streaming: true },
      { result: owners },
      { text: "The card was declined." },
      { owner: "Any news?", above: "The card was declined." },
      { text: "Friday at 6 PM." },
      { end: "completed" },
    ],
    { "The card was declined.": "kept", "Friday at 6 PM.": "answer" },
  );

  decides(
    "keeps a text to itself that finishes after a second message was placed above it",
    "routine",
    () => [
      { text: "The card was declined.", streaming: true },
      { owner: "Any news?" },
      { owner: "And the hotel?", above: "The card was declined." },
      { text: "The card was declined." },
      { text: "Friday at 6 PM." },
      { end: "completed" },
    ],
    { "The card was declined.": "kept", "Friday at 6 PM.": "answer" },
  );

  decides(
    "shows a picture that finishes after the end when Alex was in the turn",
    "routine",
    () => [
      { owner: "Draw the stage" },
      { tool: "image" },
      { end: "completed" },
      { text: "![stage](stage.png)" },
    ],
    { "![stage](stage.png)": "answer" },
  );

  decides(
    "keeps a picture that finishes after the end of a routine's own turn hidden",
    "routine",
    () => [{ tool: "image" }, { end: "completed" }, { text: "![stage](stage.png)" }],
    { "![stage](stage.png)": null },
  );

  decides(
    "keeps a routine's text to itself",
    "routine",
    () => [{ text: "Nothing new." }, { end: "completed" }],
    { "Nothing new.": null },
  );

  // Regression for #483
  it.effect.each([
    {
      cut: "Alex stopped it",
      ends: [{ stop: "Stopped by user" }, { end: "interrupted" }],
      shows: "answer",
      alerts: [],
    },
    {
      cut: "a worker stopped it",
      ends: [{ stop: "Stopped by user", by: "a worker" }, { end: "interrupted" }],
      shows: "answer",
      alerts: ["The hall is free."],
    },
    { cut: "it failed", ends: [{ end: "failed" }], shows: "answer", alerts: ["The hall is free."] },
  ] satisfies ReadonlyArray<{
    readonly cut: string;
    readonly ends: ReadonlyArray<Step>;
    readonly shows: NukoShows;
    readonly alerts: ReadonlyArray<string>;
  }>)("#483 a turn that ends in a half-written text because $cut", ({ cut, ends, shows, alerts }) =>
    Effect.gen(function* () {
      const bot = yield* newBot(cut);
      const runId = yield* startRun(bot, "owner");
      yield* play(bot, runId, [
        { text: "The hall is free." },
        { text: "It would co", cut: true },
        ...ends,
      ]);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const replies = yield* nukoLoadRunAlertReplies(store, bot, runId);
      assert.deepStrictEqual([...new Set(replies.map(nukoAlertTextOf))], alerts);
      assert.deepStrictEqual(yield* values(bot, runId), {
        "The hall is free.": shows,
        "It would co": "also",
      });
    }),
  );

  it.effect.each([
    {
      cut: "Alex stopped it",
      wrote: [{ text: "The hall is free." }],
      ends: [{ stop: "Stopped by user" }, { end: "interrupted" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: [],
    },
    {
      cut: "Alex stopped it after a labelled answer",
      wrote: [{ text: "The hall is free.", phase: "final_answer" }],
      ends: [{ stop: "Stopped by user" }, { end: "interrupted" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: [],
    },
    {
      cut: "it failed",
      wrote: [{ text: "The hall is free." }],
      ends: [{ end: "failed" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: ["The hall is free."],
    },
    {
      cut: "it failed, with a note saved before it",
      wrote: [{ text: "The hall is free." }, { saves: "note" }],
      ends: [{ end: "failed" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: ["The hall is free."],
    },
    {
      cut: "Alex stopped it, with a note saved after it",
      wrote: [{ text: "The hall is free." }],
      ends: [{ saves: "note" }, { stop: "Stopped by user" }, { end: "interrupted" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: [],
    },
    {
      cut: "Alex wrote meanwhile and stopped it",
      wrote: [
        { text: "The hall is free." },
        { text: "It would co", streaming: true },
        { owner: "And the price?" },
      ],
      ends: [{ stop: "Stopped by user" }, { end: "interrupted" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: [],
    },
    {
      cut: "Alex wrote meanwhile and a worker stopped it",
      wrote: [
        { text: "The hall is free." },
        { saves: "note" },
        { text: "It would co", streaming: true },
        { owner: "And the price?" },
      ],
      ends: [{ stop: "Stopped by user", by: "a worker" }, { end: "interrupted" }],
      stored: { "The hall is free.": "answer", "It would co": "also" },
      alerts: ["The hall is free."],
    },
    {
      cut: "it failed before any answer",
      wrote: [{ text: "Asking the hall.", phase: "commentary" }, { tool: "mail" }],
      ends: [{ end: "failed" }],
      stored: { "Asking the hall.": null, "It would co": "also" },
      alerts: [],
    },
  ] satisfies ReadonlyArray<{
    readonly cut: string;
    readonly wrote: ReadonlyArray<Step>;
    readonly ends: ReadonlyArray<Step>;
    readonly stored: Readonly<Record<string, NukoShows | null>>;
    readonly alerts: ReadonlyArray<string>;
  }>)(
    "#483 a turn a result opened ends in a half-written text because $cut",
    ({ cut, wrote, ends, stored, alerts }) =>
      Effect.gen(function* () {
        const bot = yield* newBot(`result opened: ${cut}`);
        const owners = yield* startRun(bot, "owner");
        yield* play(bot, owners, [{ text: "On it." }, { end: "completed" }]);
        const runId = yield* startRun(bot, "routine");
        yield* play(bot, runId, [
          { result: owners },
          ...wrote,
          { text: "It would co", cut: true },
          ...ends,
        ]);
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const replies = yield* nukoLoadRunAlertReplies(store, bot, runId);
        assert.deepStrictEqual([...new Set(replies.map(nukoAlertTextOf))], alerts);
        assert.deepStrictEqual(yield* values(bot, runId), stored);
      }),
  );

  it.effect.each([
    {
      turn: "an error cuts after more work",
      steps: [
        { text: "The hall is free." },
        { tool: "mail" },
        { text: "It would co", cut: true },
        { end: "failed" },
      ],
      alerts: ["The hall is free."],
    },
    {
      turn: "ends although its last text never finished",
      steps: [
        { text: "Asking the hall.", phase: "commentary" },
        { tool: "mail" },
        { text: "It would co", streaming: true },
        { end: "completed" },
      ],
      alerts: ["Asking the hall."],
    },
  ] satisfies ReadonlyArray<{
    readonly turn: string;
    readonly steps: ReadonlyArray<Step>;
    readonly alerts: ReadonlyArray<string>;
  }>)("#483 still alerts in a turn of Alex's that $turn", ({ turn, steps, alerts }) =>
    Effect.gen(function* () {
      const bot = yield* newBot(turn);
      const runId = yield* startRun(bot, "owner");
      yield* play(bot, runId, steps);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const replies = yield* nukoLoadRunAlertReplies(store, bot, runId);
      assert.deepStrictEqual([...new Set(replies.map(nukoAlertTextOf))], alerts);
      assert.deepStrictEqual((yield* values(bot, runId))["It would co"], "also");
    }),
  );

  it.effect("#483 alerts the newest answer when the turn's last decision was not stored", () =>
    Effect.gen(function* () {
      const bot = yield* newBot("last decision not stored");
      const runId = yield* startRun(bot, "owner");
      yield* play(bot, runId, [
        { text: "The hall is free." },
        { owner: "And the caterer?" },
        { text: "The caterer said yes." },
        { end: "completed" },
      ]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_remove(payload_json, '$.nukoShows')
        WHERE run_id = ${runId} AND json_extract(payload_json, '$.text') = 'The caterer said yes.'
      `;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const replies = yield* nukoLoadRunHumanReplies(store, bot, runId);
      assert.deepStrictEqual(replies.map(nukoAlertTextOf), [
        "The hall is free.",
        "The caterer said yes.",
      ]);
    }),
  );

  const startsWhileReadsFail = Effect.fnUntraced(function* (
    bot: ThreadId,
    runId: RunId,
    reports: RunId | undefined,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { runs } = yield* store.getThreadRecords(bot, ["runs"], { runIds: [runId] });
    const { nukoVisibility: _opening, ...run } = runs[0]!;
    if (reports !== undefined) {
      const completion = JSON.stringify({ parentRunId: reports, taskIds: [], generation: 1 });
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_remove(
          json_set(payload_json, '$.delegatedCompletion', json(${completion})), '$.scheduledTaskId')
        WHERE message_id = ${run.userMessageId}
      `;
    }
    const decides = makeNukoRunVisibility(sql, {
      findThread: store.findThread,
      getThreadRecords: () => Effect.die("The database did not answer."),
    } as never);
    const event = { type: "run.created", threadId: bot, runId, payload: run };
    const [saved] = yield* decides([event as never]);
    assert.deepStrictEqual(saved, event as never);
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_remove(payload_json, '$.nukoVisibility')
      WHERE run_id = ${runId}
    `;
  });

  // Regression for #483
  it.effect.each([
    { turn: "a result of Alex's work", shows: "answer", opening: "owner" },
    { turn: "a routine", shows: null, opening: "private" },
  ] as const)(
    "#483 decides the opening of $turn at its end when the first decision failed",
    ({ turn, shows, opening }) =>
      Effect.gen(function* () {
        const bot = yield* newBot(`failed ${turn}`);
        const owners = yield* startRun(bot, "owner");
        yield* play(bot, owners, [{ text: "On it." }, { end: "completed" }]);
        const runId = yield* startRun(bot, "routine");
        yield* startsWhileReadsFail(bot, runId, opening === "owner" ? owners : undefined);
        yield* play(bot, runId, [
          { text: "Checking the count.", phase: "commentary" },
          { tool: "count" },
          { text: "The list is printed." },
          { end: "completed" },
        ]);
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { runs } = yield* store.getThreadRecords(bot, ["runs"], { runIds: [runId] });
        assert.strictEqual(runs[0]?.nukoVisibility, opening);
        const replies = yield* nukoLoadRunHumanReplies(store, bot, runId);
        assert.deepStrictEqual(
          replies.map(nukoAlertTextOf),
          shows === null ? [] : ["The list is printed."],
        );
        assert.deepStrictEqual(yield* values(bot, runId), {
          "Checking the count.": null,
          "The list is printed.": shows,
        });
      }),
  );

  const setOpening = Effect.fnUntraced(function* (runId: RunId, opening: "owner" | "private") {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.nukoVisibility', ${opening})
      WHERE run_id = ${runId}
    `;
  });
  const whileUnreadable = Effect.fnUntraced(function* <A, E, R>(
    runId: RunId,
    effect: Effect.Effect<A, E, R>,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const [saved] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
    `;
    const put = (payload: string) =>
      sql`UPDATE orchestration_v2_projection_runs SET payload_json = ${payload} WHERE run_id = ${runId}`;
    yield* put('{"id":"unreadable"}');
    yield* effect;
    yield* put(saved!.payload);
  });
  const ANSWERS: ReadonlyArray<Step> = [{ text: "The list is printed." }, { end: "completed" }];

  // Regression for #483
  it.effect("#483 opens a turn where a result joined, also when that was decided at the end", () =>
    Effect.gen(function* () {
      const bot = yield* newBot("late join");
      const owners = yield* startRun(bot, "owner");
      yield* play(bot, owners, [{ text: "On it." }, { end: "completed" }]);
      const runId = yield* startRun(bot, "routine");
      yield* play(bot, runId, [{ text: "The card was declined." }]);
      yield* whileUnreadable(owners, play(bot, runId, [{ result: owners }]));
      yield* play(bot, runId, ANSWERS);
      assert.deepStrictEqual(yield* values(bot, runId), {
        "The card was declined.": "kept",
        "The list is printed.": "answer",
      });
    }),
  );

  // Regression for #483
  it.effect("#483 keeps a turn private when the run its result came from opens only later", () =>
    Effect.gen(function* () {
      const bot = yield* newBot("later opening");
      const source = yield* startRun(bot, "studio");
      yield* play(bot, source, [{ text: "Started." }, { end: "completed" }]);
      const runId = yield* startRun(bot, "routine");
      yield* play(bot, runId, [{ result: source }]);
      yield* setOpening(source, "owner");
      yield* play(bot, runId, ANSWERS);
      assert.deepStrictEqual(yield* values(bot, runId), { "The list is printed.": null });
    }),
  );

  // Regression for #483
  it.effect("#483 stores for old turns what the chat showed, and changes nothing else", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const bot = yield* newBot("old turns");
      const owners = yield* startRun(bot, "owner");
      yield* play(bot, owners, [
        { text: "Looking.", phase: "commentary" },
        { tool: "list" },
        { text: "On it.", phase: "final_answer" },
        { end: "completed" },
      ]);
      const NOTE: ReadonlyArray<Step> = [
        { tool: "mail" },
        { text: "Private note.", phase: "final_answer" },
      ];
      const THEN_ALEX: ReadonlyArray<Step> = [
        { owner: "Any news?" },
        { tool: "calendar" },
        { text: "Friday." },
        { end: "completed" },
      ];
      const noted = yield* startRun(bot, "routine");
      yield* play(bot, noted, [...NOTE, { studio: "Is it done?" }, ...THEN_ALEX]);
      const asked = yield* startRun(bot, "studio");
      yield* play(bot, asked, [{ text: "It is free.", phase: "final_answer" }, ...THEN_ALEX]);
      const alone = yield* startRun(bot, "routine");
      yield* play(bot, alone, [{ text: "Nothing new." }, { end: "completed" }]);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_remove(payload_json, '$.nukoShows') WHERE thread_id = ${bot}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_remove(payload_json, '$.nukoVisibility', '$.nukoOwnerJoinedItemId')
        WHERE thread_id = ${bot}
      `;
      const everythingElse = Effect.all([
        sql`SELECT count(*) AS events FROM orchestration_v2_events`,
        sql`SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id`,
        sql`SELECT * FROM orchestration_v2_projection_runs ORDER BY run_id`,
        sql`SELECT * FROM orchestration_v2_projection_messages ORDER BY message_id`,
        sql`
          SELECT turn_item_id, ordinal, status, json_remove(payload_json, '$.nukoShows') AS payload
          FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id
        `,
      ]);
      const before = yield* everythingElse;
      const storesOldTexts = TestClock.withLive(makeNukoStoreOldTexts(sql, store)());
      yield* storesOldTexts;
      assert.deepStrictEqual(yield* values(bot, owners), {
        "Looking.": "kept",
        "On it.": "answer",
      });
      assert.deepStrictEqual(yield* values(bot, noted), {
        "Private note.": "kept",
        "Friday.": "answer",
      });
      assert.deepStrictEqual(yield* values(bot, asked), {
        "It is free.": "answer",
        "Friday.": "answer",
      });
      assert.deepStrictEqual(yield* values(bot, alone), { "Nothing new.": "kept" });
      assert.deepStrictEqual(yield* everythingElse, before);

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_remove(payload_json, '$.nukoShows') WHERE run_id = ${alone}
      `;
      yield* storesOldTexts;
      assert.deepStrictEqual(yield* values(bot, alone), { "Nothing new.": null });
    }),
  );

  // Regression for #483
  it.effect("#483 stores the other Bots' old turns when one chat cannot be read", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const unreadable = yield* newBot("unreadable");
      const bot = yield* newBot("beside an unreadable one");
      const old = yield* startRun(bot, "owner");
      yield* play(bot, old, [{ text: "On it." }, { end: "completed" }]);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_remove(payload_json, '$.nukoShows') WHERE run_id = ${old}
      `;
      yield* sql`DELETE FROM nuko_old_texts_stored`.pipe(Effect.ignore);
      const reads: typeof store.getThreadRecords = (threadId, ...rest) =>
        threadId === unreadable
          ? Effect.die("This chat cannot be read.")
          : store.getThreadRecords(threadId, ...rest);
      yield* TestClock.withLive(makeNukoStoreOldTexts(sql, { getThreadRecords: reads })());
      assert.deepStrictEqual(yield* values(bot, old), { "On it.": "answer" });
      const done = yield* sql<{ readonly id: string }>`
        SELECT thread_id AS id FROM nuko_old_texts_stored WHERE thread_id IN ('all', ${unreadable}, ${bot})
      `;
      assert.deepStrictEqual(done, [{ id: bot }]);
    }),
  );

  // Regression for #483
  it.effect("#483 stores old turns of a busy Bot in a gap between two of its turns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const bot = yield* newBot("busy");
      const old = yield* startRun(bot, "owner");
      yield* play(bot, old, [{ text: "On it." }, { end: "completed" }]);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_remove(payload_json, '$.nukoShows') WHERE run_id = ${old}
      `;
      yield* sql`DELETE FROM nuko_old_texts_stored`.pipe(Effect.ignore);
      const working = yield* startRun(bot, "owner");
      yield* play(bot, working, [{ text: "Working.", phase: "commentary" }]);
      const run = yield* Effect.forkChild(makeNukoStoreOldTexts(sql, store)());
      const ticks = SlowClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow));
      yield* Effect.repeat(ticks, { times: 100 });
      assert.deepStrictEqual(yield* values(bot, old), { "On it.": null });
      yield* play(bot, working, [{ end: "completed" }]);
      yield* Effect.raceFirst(Fiber.join(run), Effect.forever(ticks));
      assert.deepStrictEqual(yield* values(bot, old), { "On it.": "answer" });
    }),
  );

  // Regression for #429
  it.effect("#429 quotes the answer the chat shows, not a progress note it hides", () =>
    Effect.gen(function* () {
      const bot = yield* newBot("quote");
      const runId = yield* startRun(bot, "owner");
      yield* play(bot, runId, [
        { text: "Comparing the three quotes from the printers now.", phase: "commentary" },
        { saves: "note" },
        { text: "Take the second one.", phase: "final_answer" },
        { tool: "calendar" },
        { end: "completed" },
      ]);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const replies = yield* nukoLoadRunHumanReplies(store, bot, runId);
      assert.deepStrictEqual(replies.map(nukoAlertTextOf), ["Take the second one."]);
      assert.deepStrictEqual(yield* values(bot, runId), {
        "Comparing the three quotes from the printers now.": null,
        "Take the second one.": "answer",
      });
    }),
  );

  // Regression for #483
  it.effect("#483 counts a cut turn's progress note as no reply", () =>
    Effect.gen(function* () {
      const bot = yield* newBot("cut");
      const runId = yield* startRun(bot, "owner");
      yield* play(bot, runId, [
        { text: "Calling the venue.", phase: "commentary" },
        { end: "cancelled" },
      ]);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      assert.deepStrictEqual(yield* nukoLoadRunHumanReplies(store, bot, runId), []);
      assert.deepStrictEqual(yield* values(bot, runId), { "Calling the venue.": "also" });
    }),
  );
});
