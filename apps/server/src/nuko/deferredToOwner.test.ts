import { beforeEach, assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { deferredLines } from "./deferredToOwner.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "./memory/controlRules.ts";
import { nukoPrepareSteerPrompt, nukoPrepareTurnPrompt } from "./memory/turnMemory.ts";
import { swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";
import { swapBotDecidesOffTheRecord } from "./memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const threadId = ThreadId.make("thread:deferred-to-owner");
const bot = {
  id: threadId,
  lineage: { parentThreadId: null, relationshipToParent: null },
  botConfig: { enabled: true, muteChildren: false },
} as never;

const encode = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
const message = (id: string, minute: number, role: "user" | "assistant", text: string) => {
  const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 20, 9, minute));
  return {
    id: MessageId.make(id),
    threadId,
    runId: RunId.make(`run:${id}`),
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? ("user" as const) : ("agent" as const),
    creationSource: role === "user" ? ("web" as const) : ("provider" as const),
    createdAt: at,
    updatedAt: at,
  };
};
type Stored = ReturnType<typeof message>;

const store = Effect.fn("store")(function* (messages: ReadonlyArray<Stored>) {
  swapNukoOwner(TEST_OWNER);
  const sql = yield* SqlClient.SqlClient;
  for (const stored of messages) {
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${stored.id}, ${threadId}, ${stored.runId}, NULL, ${stored.role}, 0,
        ${DateTime.formatIso(stored.createdAt)}, ${DateTime.formatIso(stored.updatedAt)},
        ${yield* encode(stored)})`;
  }
  return sql;
});

const turnText = (...messages: ReadonlyArray<Stored>) =>
  Effect.gen(function* () {
    const sql = yield* store(messages);
    const last = messages.at(-1)!;
    return (yield* nukoPrepareTurnPrompt(bot, false, last, [], last.text, undefined, sql)).text;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const SIMULATORS =
  "- **Old Mac disk:** 61 GB free. The 50 GB of iOS simulators is your call, so I'll ask you about it when you next write.";

it.effect("brings back what the Bot put off, however many private turns ago", () =>
  Effect.gen(function* () {
    const text = yield* turnText(
      message("m1", 0, "user", "Thanks, looks good."),
      message("m2", 1, "assistant", `I freed 8.8 GB.\n\n${SIMULATORS}`),
      ...Array.from({ length: 45 }, (_, index) =>
        message(`quiet-${index}`, 2 + index, "assistant", "Nothing new from this check."),
      ),
      message("m3", 55, "user", "How is the build going?"),
    );
    assert.include(text, "[You put these off until Alex next wrote.");
    assert.include(text, JSON.stringify(SIMULATORS));
  }),
);

const ownerTurns = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    message(`later-${index}`, 10 + index, "user", `Question ${index}?`),
  );

it.effect(
  "brings back what the Bot left out, then drops it after a few of the owner's messages",
  () =>
    Effect.gen(function* () {
      const held = [message("m0", 0, "user", "Thanks."), message("m1", 1, "assistant", SIMULATORS)];
      const second = yield* turnText(...held, ...ownerTurns(2));
      assert.include(second, JSON.stringify(SIMULATORS));
      const withSkillLikeWord = message("home", 9, "user", "Is $HOME set there?");
      const much = yield* turnText(...held, withSkillLikeWord, ...ownerTurns(5));
      assert.notInclude(much, "You put these off");
    }),
);

it.effect("keeps it through a slash command, whose turn cannot carry a note", () =>
  Effect.gen(function* () {
    const text = yield* turnText(
      message("m1", 0, "user", "Thanks."),
      message("m2", 1, "assistant", SIMULATORS),
      message("m3", 2, "user", "/compact"),
      message("m4", 3, "user", "How is the build going?"),
    );
    assert.include(text, JSON.stringify(SIMULATORS));
  }),
);

it.effect("reaches the owner's message when it joins a running turn", () =>
  Effect.gen(function* () {
    const joined = message("m3", 2, "user", "How is the build going?");
    const sql = yield* store([
      message("m1", 0, "user", "Thanks."),
      message("m2", 1, "assistant", SIMULATORS),
      joined,
    ]);
    const findThread = () => Effect.succeed(bot);
    const steer = yield* nukoPrepareSteerPrompt({ findThread }, threadId, joined, joined.text, sql);
    assert.include(steer.text, JSON.stringify(SIMULATORS));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("reads the ways a Bot says it, and adds the line above when the line alone is unclear", () => {
  assert.deepEqual(
    deferredLines("The vostro sign-in expired.\nI'll raise it when Alex next writes.", "Alex"),
    ["The vostro sign-in expired. I'll raise it when Alex next writes."],
  );
  for (const said of [
    "I'll mention it the next time he writes.",
    "I'm holding it until he next writes.",
    "It's on my list to raise when you next write.",
  ]) {
    assert.lengthOf(deferredLines(said, "Alex"), 1, said);
  }
  for (const said of [
    "A reply could land in the wrong chat when Alex writes while I'm mid-answer.",
    "Use this fixture when you next write a test.",
    "Use strict mode when you next write TypeScript.",
  ]) {
    assert.deepEqual(deferredLines(said, "Alex"), [], said);
  }
});

it("never quotes a secret, even one that a long line would be cut inside", () => {
  const value = "hunter2".repeat(45);
  const said = `The console login changed, password=${value}. I'll raise it when he next writes.`;
  assert.deepEqual(deferredLines(said, "Alex"), []);
});

it.effect("reaches the owner's first message to a Bot", () =>
  Effect.gen(function* () {
    const text = yield* turnText(
      message("m1", 0, "assistant", SIMULATORS),
      message("m1b", 1, "user", "/compact"),
      message("m2", 2, "user", "Hi, what are you working on?"),
    );
    assert.include(text, JSON.stringify(SIMULATORS));
  }),
);

const run = Effect.fn("run")(function* (id: string, status: string, payload = "{}") {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${id}, ${threadId}, (SELECT COUNT(*) FROM orchestration_v2_projection_runs), 'opencode',
      ${status}, '2026-12-20T09:00:00.000Z', ${payload})`;
});

const noteAfter = <E>(
  asked: string,
  before: Effect.Effect<unknown, E, SqlClient.SqlClient>,
  answeredIn = "run:ask",
) =>
  Effect.gen(function* () {
    const last = message("now", 9, "user", "How is the build going?");
    const sql = yield* store([
      { ...message("ask", 1, "user", asked), runId: RunId.make("run:ask") },
      { ...message("reply", 2, "assistant", SIMULATORS), runId: RunId.make(answeredIn) },
      last,
    ]);
    yield* before;
    return (yield* nukoPrepareTurnPrompt(bot, false, last, [], last.text, undefined, sql)).text;
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  );

const forget = (claim: string) =>
  addMemoryControlRule({ botThreadId: threadId, mode: "forget", claim });

it.effect("never brings back a turn the owner removed", () =>
  Effect.gen(function* () {
    assert.include(yield* noteAfter("Any news?", run("run:ask", "completed")), "You put these off");
    const removed = yield* noteAfter("Any news?", run("run:ask", "rolled_back"));
    assert.notInclude(removed, "You put these off");
  }),
);

it.effect("never brings back what the owner asked to forget or withhold", () =>
  Effect.gen(function* () {
    const forgotten = yield* noteAfter("Any news?", forget("iOS simulators"));
    assert.notInclude(forgotten, "You put these off");
    const withheld = yield* noteAfter(
      "Any news?",
      addMemoryControlRule({
        botThreadId: threadId,
        mode: "withhold",
        excludedMessageIds: ["reply"],
      }),
    );
    assert.notInclude(withheld, "You put these off");
    const other = yield* noteAfter("Any news?", forget("lighthouse party"));
    assert.include(other, "You put these off");
  }),
);

it.effect("never brings back an answer to something private, even after a restart", () =>
  Effect.gen(function* () {
    for (const [asked, rule] of [
      ["Off the record: is the disk full?", Effect.void],
      ["What about the lighthouse party?", forget("lighthouse party")],
    ] as const) {
      assert.notInclude(yield* noteAfter(asked, rule), "You put these off", asked);
      const resumed = rule.pipe(
        Effect.andThen(run("run:ask", "interrupted")),
        Effect.andThen(run("run:resumed", "completed", '{"restartContinuationOfRunId":"run:ask"}')),
      );
      const text = yield* noteAfter(asked, resumed, "run:resumed");
      assert.notInclude(text, "You put these off", `${asked} (resumed)`);
    }
  }),
);

it.effect("never brings back a wake that also reported on a turn it did not record", () =>
  Effect.gen(function* () {
    const wake = Effect.andThen(
      run("run:ask", "completed"),
      run(
        "run:wake",
        "completed",
        '{"backgroundContinuationOfRunId":"run:ask","nukoMixedOriginWake":true}',
      ),
    );
    const resumed = Effect.andThen(
      wake,
      run("run:resumed", "completed", '{"restartContinuationOfRunId":"run:wake"}'),
    );
    assert.notInclude(yield* noteAfter("Any news?", wake, "run:wake"), "You put these off");
    assert.notInclude(yield* noteAfter("Any news?", resumed, "run:resumed"), "You put these off");
    const oneOrigin = Effect.andThen(
      run("run:ask", "completed"),
      run("run:wake", "completed", '{"backgroundContinuationOfRunId":"run:ask"}'),
    );
    assert.include(yield* noteAfter("Any news?", oneOrigin, "run:wake"), "You put these off");
  }),
);

it.effect("never brings back what work delegated off the record found", () =>
  Effect.gen(function* () {
    const report = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const wake = {
        ...message("wake", 1, "user", "Delegated task finished."),
        runId: RunId.make("run:wake"),
        createdBy: "agent" as const,
        creationSource: "server" as const,
        delegatedCompletion: { parentRunId: RunId.make("run:ask"), generation: 1, taskIds: [] },
      };
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${wake.id}, ${threadId}, ${wake.runId}, NULL, 'user', 0,
          ${DateTime.formatIso(wake.createdAt)}, ${DateTime.formatIso(wake.updatedAt)},
          ${yield* encode(wake)})`;
      yield* run("run:ask", "completed");
      yield* run("run:wake", "completed");
    });
    const open = yield* noteAfter("Is the disk full?", report, "run:wake");
    assert.include(open, "You put these off");
    const offRecord = yield* noteAfter("Off the record: is the disk full?", report, "run:wake");
    assert.notInclude(offRecord, "You put these off");
  }),
);
