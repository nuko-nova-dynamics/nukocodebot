import { beforeEach, assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { nukoDraftReplyMessageId, nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { recordCardOutcomes } from "../botChat/cardOutcomes.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
import { isKeptPrivate } from "../memory/privateText.ts";
import { setNukoOwner } from "../owner.ts";
import * as RsiService from "../rsi/RsiService.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  type CorrectionsReaderDeps,
  correctionWords,
  ensureCorrectionTables,
  readOwnerCorrections,
  withOwnCorrections,
} from "./corrections.ts";
import { DAY_REVIEW_SECTION_MAX_CHARS } from "./dayReview.ts";
import { swapBotDecidesOffTheRecord } from "../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const encode = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
const NOW = Date.UTC(2026, 11, 17, 10, 15);
const HOUR = 3_600_000;

const bot = Effect.fn("bot")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json, provider_instance_id
    ) VALUES (${id}, 'project:demo', ${id}, 'opencode', 'full-access', 'default',
      '2026-12-01T00:00:00.000Z', '2026-12-17T09:00:00.000Z',
      '{"botConfig":{"enabled":true}}', 'opencode')
  `;
});

const say = Effect.fn("say")(function* (
  botId: string,
  text: string,
  at: number,
  options: { readonly id?: string; readonly by?: "owner" | "bot" } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const sentAt = DateTime.makeUnsafe(at);
  const id = options.id ?? `${botId}-${at}`;
  const owner = options.by !== "bot";
  const message = {
    id: MessageId.make(id),
    threadId: ThreadId.make(botId),
    runId: RunId.make(`run:${id}`),
    nodeId: null,
    role: owner ? ("user" as const) : ("assistant" as const),
    text,
    attachments: [],
    streaming: false,
    createdBy: owner ? ("user" as const) : ("agent" as const),
    creationSource: owner ? ("web" as const) : ("provider" as const),
    createdAt: sentAt,
    updatedAt: sentAt,
  };
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${id}, ${botId}, ${message.runId}, NULL, ${message.role}, 0,
      ${DateTime.formatIso(sentAt)}, ${DateTime.formatIso(sentAt)}, ${yield* encode(message)})`;
});

interface Reproach {
  readonly said: string;
  readonly kind: string;
  readonly quote?: string;
  readonly sure?: number;
}

const linesOf = (prompt: string) =>
  prompt
    .split("\n")
    .filter((line) => line.startsWith('{"id":"m'))
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly id: string;
          readonly owner: string;
          readonly answered?: string;
        },
    );

const answers = (prompt: string, reproaches: ReadonlyArray<Reproach>) => ({
  findings: linesOf(prompt).flatMap(({ id, owner }) =>
    reproaches
      .filter(({ said }) => owner.startsWith(said))
      .map(({ said, kind, quote, sure }) => ({
        kind,
        severity: sure ?? 90,
        machine: "",
        threadId: id,
        evidence: quote ?? said,
        suggestedAction: "",
      })),
  ),
});

const PRIMARY: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "demo/first",
};
const SECOND: ModelSelection = { ...PRIMARY, model: "demo/second" };
const noRoute = new TextGenerationError({ operation: "generateDayReview", detail: "no route" });

const read = (
  generate: CorrectionsReaderDeps["generate"],
  models: ReadonlyArray<ModelSelection> = [PRIMARY],
  failedAt = new Map<string, number>(),
) =>
  Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    return yield* readOwnerCorrections({
      sql: yield* SqlClient.SqlClient,
      models: Effect.succeed(models),
      generate,
      failedAt,
      record: rsi.recordOwnerCorrection,
    });
  });

const reading = (reproaches: ReadonlyArray<Reproach>) => {
  const prompts: Array<string> = [];
  const generate: CorrectionsReaderDeps["generate"] = ({ prompt }) =>
    Effect.sync(() => {
      prompts.push(prompt);
      return answers(prompt, reproaches);
    });
  return { generate, prompts };
};

const recorded = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly bot: string; readonly title: string; readonly frequency: number }>`
    SELECT bot_thread_id AS bot, title, frequency FROM nuko_rsi_weaknesses
    WHERE source = 'correction' ORDER BY bot_thread_id, title
  `;
});

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient | RsiService.RsiService>) =>
  Effect.suspend(() => {
    setNukoOwner(TEST_OWNER);
    return TestClock.setTime(NOW).pipe(Effect.andThen(test));
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(RsiService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  );

const ANSWERED = "I already answered that in the thread";
const AGAIN = "again you ask me what I settled yesterday";
const REQUEST = "send the report to Mira";

it.effect(
  "records each correction for the Bot it was said to, and keeps the owner's words out",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* bot("bot:a");
        yield* bot("bot:b");
        yield* say("bot:a", ANSWERED, NOW - 3 * HOUR);
        yield* say("bot:a", REQUEST, NOW - 2 * HOUR);
        yield* say("bot:a", AGAIN, NOW - HOUR);
        yield* say("bot:b", "you never told me it finished", NOW - HOUR);
        const { generate, prompts } = reading([
          { said: ANSWERED, kind: "asked_again", quote: ANSWERED.toUpperCase() },
          { said: AGAIN, kind: "asked_again" },
          { said: "you never told me it finished", kind: "no_follow_up" },
        ]);
        assert.deepEqual(yield* read(generate), {
          read: 4,
          found: 3,
          problem: null,
          caughtUp: true,
        });
        assert.deepEqual(yield* recorded, [
          {
            bot: "bot:a",
            title: "Owner correction: asked for something already settled",
            frequency: 2,
          },
          { bot: "bot:b", title: "Owner correction: did not answer or report back", frequency: 1 },
        ]);
        assert.deepEqual(
          prompts.map((prompt) => linesOf(prompt).length),
          [4, 3],
        );
        const kept = [
          ...(yield* sql`SELECT * FROM nuko_rsi_corrections`),
          ...(yield* sql`SELECT * FROM nuko_rsi_weaknesses`),
          ...(yield* sql`SELECT * FROM nuko_rsi_live_eval_cases`),
          ...(yield* sql`SELECT * FROM nuko_rsi_telemetry`),
        ].flatMap((row) => Object.values(row));
        for (const said of [ANSWERED, AGAIN, "you never told me it finished"])
          assert.isFalse(kept.some((value) => String(value).includes(said)));
        assert.strictEqual((yield* read(generate)).read, 0);
      }),
    ),
);

it.effect("records nothing the second look rejects, is unsure of, or does not quote", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* say("bot:a", REQUEST, NOW - 3 * HOUR);
      yield* say("bot:a", ANSWERED, NOW - 2 * HOUR);
      yield* say("bot:a", AGAIN, NOW - HOUR);
      const doubtful = { said: ANSWERED, kind: "asked_again", sure: 70 };
      const misquoted = { said: AGAIN, kind: "asked_again", quote: "you are useless" };
      let calls = 0;
      yield* read(({ prompt }) =>
        Effect.sync(() => {
          calls += 1;
          return answers(
            prompt,
            calls === 1
              ? [{ said: REQUEST, kind: "pushed_back" }, doubtful, misquoted]
              : [doubtful, misquoted],
          );
        }),
      );
      assert.deepEqual(yield* recorded, []);
    }),
  ),
);

const seedMany = Effect.fn("seedMany")(function* (count: number, days: number) {
  yield* bot("bot:a");
  const step = Math.floor((days * 24 * HOUR) / count);
  for (let index = 0; index < count; index += 1) {
    const text = index % 40 === 7 ? `${ANSWERED} ${index}` : `${REQUEST} ${index}`;
    yield* say("bot:a", text, NOW - days * 24 * HOUR + index * step);
  }
});
const manyReproach = [{ said: ANSWERED, kind: "asked_again" }];
const countCorrections = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM nuko_rsi_corrections`;
  return row?.n ?? 0;
});

it.effect("a call that never returns costs one batch of a 400-message day, not the day", () =>
  run(
    Effect.gen(function* () {
      yield* seedMany(400, 1);
      const seen: Array<string> = [];
      let calls = 0;
      let stuckAt = 9;
      const stuck = yield* Deferred.make<void>();
      const generate: CorrectionsReaderDeps["generate"] = ({ prompt }) =>
        Effect.suspend(() => {
          calls += 1;
          if (calls === stuckAt)
            return Deferred.succeed(stuck, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.uninterruptible,
            );
          seen.push(...linesOf(prompt).map(({ owner }) => owner));
          return Effect.succeed(answers(prompt, manyReproach));
        });
      const first = yield* Effect.forkChild(read(generate));
      yield* Deferred.await(stuck);
      yield* TestClock.adjust("3 minutes");
      const stopped = yield* Fiber.join(first);
      assert.isFalse(stopped.caughtUp);
      assert.isAbove(stopped.read, 75);
      assert.strictEqual(yield* countCorrections, stopped.found);
      stuckAt = -1;
      const rest = yield* read(generate);
      assert.isTrue(rest.caughtUp);
      assert.strictEqual(stopped.read + rest.read, 400);
      assert.strictEqual(yield* countCorrections, 10);
      assert.strictEqual(new Set(seen).size, 400);
    }),
  ),
);

it.effect("catches up on five days with a slow model over a few runs, each of them bounded", () =>
  run(
    Effect.gen(function* () {
      yield* seedMany(1_500, 5);
      const generate: CorrectionsReaderDeps["generate"] = ({ prompt }) =>
        TestClock.adjust("40 seconds").pipe(Effect.as(answers(prompt, manyReproach)));
      let total = 0;
      let runs = 0;
      for (let caughtUp = false; !caughtUp; runs += 1) {
        assert.isBelow(runs, 10);
        const result = yield* read(generate);
        assert.isAbove(result.read, 0);
        total += result.read;
        caughtUp = result.caughtUp;
      }
      assert.isAbove(runs, 1);
      assert.strictEqual(total, 1_500);
      assert.strictEqual(yield* countCorrections, 38);
    }),
  ),
);

it.effect("goes on after a restart in the middle without losing or repeating a correction", () =>
  run(
    Effect.gen(function* () {
      yield* seedMany(400, 1);
      let calls = 0;
      const reached = yield* Deferred.make<void>();
      const generate: CorrectionsReaderDeps["generate"] = ({ prompt }) =>
        Effect.suspend(() => {
          calls += 1;
          return calls === 9
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(answers(prompt, manyReproach));
        });
      const cut = yield* Effect.forkChild(read(generate));
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(cut);
      const before = yield* countCorrections;
      assert.isAbove(before, 0);
      assert.isBelow(before, 10);
      assert.isTrue((yield* read(generate)).caughtUp);
      assert.strictEqual(yield* countCorrections, 10);
      assert.deepEqual(
        (yield* recorded).map(({ frequency }) => frequency),
        [10],
      );
    }),
  ),
);

it.effect(
  "keeps its place when every model fails, then reads the same messages in smaller batches",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedMany(60, 1);
        const failed = yield* read(() => Effect.fail(noRoute), [PRIMARY, SECOND]);
        assert.deepEqual([failed.read, failed.caughtUp], [0, false]);
        const [place] = yield* sql<{ readonly problem: string | null }>`
        SELECT problem FROM nuko_rsi_corrections_read`;
        assert.isNotNull(place?.problem);
        const { generate, prompts } = reading(manyReproach);
        assert.strictEqual((yield* read(generate)).read, 60);
        assert.lengthOf(linesOf(prompts[0]!), 10);
      }),
    ),
);

it.effect("ends a run on time when models hang, and starts the next with one that does not", () =>
  run(
    Effect.gen(function* () {
      yield* seedMany(30, 1);
      const started = yield* Queue.unbounded<void>();
      const models = [
        ...Array.from({ length: 4 }, (_, index) => ({ ...PRIMARY, model: `demo/hangs-${index}` })),
        SECOND,
      ];
      const failedAt = new Map<string, number>();
      const generate: CorrectionsReaderDeps["generate"] = ({ prompt, modelSelection }) =>
        modelSelection.model === SECOND.model
          ? Effect.succeed(answers(prompt, manyReproach))
          : Queue.offer(started, undefined).pipe(Effect.andThen(Effect.never));
      const hangs = yield* Effect.forkChild(read(generate, models, failedAt));
      for (const minutes of [3, 3, 3, 1]) {
        yield* Queue.take(started);
        yield* TestClock.adjust(`${minutes} minutes`);
      }
      assert.deepEqual(yield* Fiber.join(hangs), {
        read: 0,
        found: 0,
        problem: null,
        caughtUp: false,
      });
      const sql = yield* SqlClient.SqlClient;
      const failing = Effect.map(
        sql<{ readonly since: string | null }>`
          SELECT failing_since AS since FROM nuko_rsi_corrections_read`,
        ([row]) => row!.since,
      );
      assert.strictEqual(yield* failing, DateTime.formatIso(DateTime.makeUnsafe(NOW)));
      const next = yield* Effect.forkChild(read(generate, models, failedAt));
      yield* Queue.take(started);
      yield* TestClock.adjust("3 minutes");
      assert.strictEqual((yield* Fiber.join(next)).read, 30);
      assert.isNull(yield* failing);
    }),
  ),
);

it.effect("reaches the one model that recovers after every model failed at once", () =>
  run(
    Effect.gen(function* () {
      yield* seedMany(30, 1);
      const started = yield* Queue.unbounded<void>();
      const models = [
        ...Array.from({ length: 4 }, (_, index) => ({ ...PRIMARY, model: `demo/hangs-${index}` })),
        SECOND,
      ];
      const failedAt = new Map<string, number>();
      yield* read(() => Effect.fail(noRoute), models, failedAt);
      assert.strictEqual(failedAt.size, 5);
      const generate: CorrectionsReaderDeps["generate"] = ({ prompt, modelSelection }) =>
        modelSelection.model === SECOND.model
          ? Effect.succeed(answers(prompt, manyReproach))
          : Queue.offer(started, undefined).pipe(Effect.andThen(Effect.never));
      const hangs = yield* Effect.forkChild(read(generate, models, failedAt));
      for (const minutes of [3, 3, 3, 1]) {
        yield* Queue.take(started);
        yield* TestClock.adjust(`${minutes} minutes`);
      }
      assert.strictEqual((yield* Fiber.join(hangs)).read, 0);
      const next = yield* Effect.forkChild(read(generate, models, failedAt));
      yield* Queue.take(started);
      yield* TestClock.adjust("3 minutes");
      assert.strictEqual((yield* Fiber.join(next)).read, 30);
    }),
  ),
);

it.effect("asks the second model when the first fails, without a message forgotten meanwhile", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* bot("bot:a");
      yield* say("bot:a", "you brought up the lighthouse party again", NOW - 2 * HOUR);
      yield* say("bot:a", ANSWERED, NOW - HOUR);
      const retries: Array<string> = [];
      yield* read(
        ({ prompt, modelSelection }) =>
          Effect.gen(function* () {
            if (modelSelection.model === SECOND.model) {
              retries.push(prompt);
              return { findings: [] };
            }
            assert.include(prompt, "lighthouse");
            yield* addMemoryControlRule(
              { botThreadId: ThreadId.make("bot:a"), mode: "forget", claim: "lighthouse party" },
              sql,
            ).pipe(Effect.ignore);
            return yield* noRoute;
          }),
        [PRIMARY, SECOND],
      );
      assert.lengthOf(retries, 1);
      assert.include(retries[0]!, ANSWERED);
      assert.notInclude(retries[0]!, "lighthouse");
    }),
  ),
);

it.effect("goes back once over the days the old reader skipped without recording anything", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* bot("bot:a");
      yield* say("bot:a", ANSWERED, NOW - 9 * 24 * HOUR);
      yield* sql`CREATE TABLE nuko_rsi_corrections_read (
        id INTEGER PRIMARY KEY CHECK (id = 1), read_until TEXT NOT NULL)`;
      yield* sql`INSERT INTO nuko_rsi_corrections_read VALUES (1, '2026-12-17T10:00:00.000Z')`;
      const { generate } = reading(manyReproach);
      assert.strictEqual((yield* read(generate)).found, 1);
      yield* sql`DELETE FROM nuko_rsi_corrections`;
      assert.strictEqual((yield* read(generate)).read, 0);
    }),
  ),
);

it.effect("never reads what was off the record, forgotten or removed, nor what the Bot said", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* bot("bot:a");
      yield* say("bot:a", "off the record: you keep asking about the marina deal", NOW - 5 * HOUR);
      yield* say("bot:a", "Keep this private, my medical appointment moved", NOW - 4 * HOUR + 1);
      yield* say("bot:a", "Nothing about the harbor gets saved.", NOW - 4 * HOUR, { by: "bot" });
      yield* say("bot:a", ANSWERED, NOW - 3 * HOUR);
      yield* say("bot:a", "you brought up the lighthouse party again", NOW - 2 * HOUR);
      yield* say("bot:a", "you sent the glacier draft without asking", NOW - HOUR, { id: "gone" });
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:gone', 'bot:a', 4, 'opencode', 'rolled_back', '2026-12-17T09:00:04.000Z', '{}')`;
      yield* addMemoryControlRule({
        botThreadId: ThreadId.make("bot:a"),
        mode: "forget",
        claim: "lighthouse party",
      });
      const { generate, prompts } = reading(manyReproach);
      yield* read(generate);
      const sent = prompts.join("\n");
      assert.include(sent, ANSWERED);
      for (const hidden of ["marina", "harbor", "lighthouse", "glacier", "medical"])
        assert.notInclude(sent, hidden);
    }),
  ),
);

it.effect("reads the owner's own words on a card next to the question, not as the question", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* say("bot:a", `> May I start step 3 of 4?\n\n${ANSWERED}`, NOW - HOUR, {
        id: "nuko-question-answer:q1",
      });
      const { generate, prompts } = reading(manyReproach);
      assert.strictEqual((yield* read(generate)).found, 1);
      assert.deepInclude(linesOf(prompts[0]!)[0], {
        owner: ANSWERED,
        answered: "May I start step 3 of 4?",
      });
    }),
  ),
);

it.effect("reopens a resolved weakness only for a correction made after it was resolved", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const status = Effect.map(
        sql<{ readonly status: string }>`SELECT status FROM nuko_rsi_weaknesses`,
        ([row]) => row?.status,
      );
      const resolvedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW - 4 * HOUR));
      yield* bot("bot:a");
      yield* say("bot:a", ANSWERED, NOW - 8 * HOUR);
      const { generate } = reading([
        { said: ANSWERED, kind: "asked_again" },
        { said: AGAIN, kind: "asked_again" },
      ]);
      yield* read(generate);
      yield* sql`UPDATE nuko_rsi_weaknesses SET status = 'resolved', updated_at = ${resolvedAt}`;
      yield* say("bot:a", ANSWERED, NOW - 5 * HOUR);
      yield* read(generate);
      assert.strictEqual(yield* status, "resolved");
      yield* say("bot:a", AGAIN, NOW - 2 * HOUR);
      yield* read(generate);
      assert.strictEqual(yield* status, "open");
    }),
  ),
);

const shown = (botId: string, section = "head", since = "2026-12-16T10:15:00.000Z") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* withOwnCorrections(sql, botId, since, section, DAY_REVIEW_SECTION_MAX_CHARS);
  });

it.effect("shows a Bot its own new corrections in the owner's exact words, until they change", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const said = "İstanbul: you asked again (twice)!";
      yield* bot("bot:a");
      yield* bot("bot:b");
      yield* say("bot:a", said, NOW - 2 * HOUR);
      yield* say("bot:b", AGAIN, NOW - HOUR);
      const { generate } = reading([
        { said, kind: "asked_again", quote: "YOU asked again (twice)" },
        { said: AGAIN, kind: "asked_again" },
      ]);
      yield* read(generate);
      const own = yield* shown("bot:a");
      assert.include(
        own,
        'Alex corrected you (asked for something already settled): "you asked again (twice)"',
      );
      assert.notInclude(own, AGAIN);
      assert.strictEqual(yield* shown("bot:a", "head", "2026-12-18T10:15:00.000Z"), "head");
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.text', 'please book the flight to Lima now',
          '$.updatedAt', '2026-12-17T09:30:00.000Z') WHERE thread_id = 'bot:a'`;
      assert.strictEqual(yield* shown("bot:a"), "head");
      yield* addMemoryControlRule({
        botThreadId: ThreadId.make("bot:b"),
        mode: "forget",
        claim: "settled yesterday",
      });
      assert.strictEqual(yield* shown("bot:b"), "head");
    }),
  ),
);

it.effect("keeps the section within its limit, corrections before other findings", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      const said = Array.from({ length: 9 }, (_, index) => `${index} ${AGAIN} `.padEnd(400, "x"));
      for (const [index, text] of said.entries()) yield* say("bot:a", text, NOW - HOUR + index);
      yield* read(
        reading(
          said.map((text) => ({ said: text, kind: "asked_again", quote: text.slice(0, 390) })),
        ).generate,
      );
      for (let width = 60; width <= 160; width += 1) {
        const findings = Array.from({ length: 40 }, (_, index) =>
          `- [2] finding ${index} `.padEnd(width, "y"),
        );
        const section = yield* shown("bot:a", `head\n\n${findings.join("\n")}`);
        assert.isAtMost(section.length, DAY_REVIEW_SECTION_MAX_CHARS);
        assert.lengthOf(section.match(/Alex corrected you/gu) ?? [], 8);
        assert.include(section, findings[0]!);
        assert.isTrue(section.endsWith("y\n…and more findings."));
      }
    }),
  ),
);

it.each([
  "don't tell Rosa about the surprise lunch",
  "don't tell me... or Rosa about the offer",
  "don't tell me (or anyone else) about the offer",
  "don't mention me to Rosa about the surprise lunch",
  "please don't ever tell the team",
  "never share this with anyone",
  "do not mention the move to the team",
  "dont tell Rosa about the lunch",
  "remember not to share the offer",
  "stop telling clients the old price",
  "if I didn't order the extra towels, don't tell me about them",
  "never mention it to me again unless it breaks",
  "this stays between us",
  "please don't let the team know yet",
  "keep it to yourself for now",
  "the lunch is a secret",
])("leaves out every message that asks not to tell, whoever it is about: %s", (text) => {
  assert.isTrue(isKeptPrivate(text));
});

it.each(["you never told me it finished", "why did you not tell me it broke", ANSWERED, AGAIN])(
  "still reads a complaint that asks for no silence: %s",
  (text) => {
    assert.isFalse(isKeptPrivate(text));
  },
);

it.effect("never takes a quoted title or a citation link for the owner's own words", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* bot("bot:a");
      const title = "You asked me twice again";
      const link = "https://example.test/you-forgot";
      yield* say("bot:a", `what does "${title}" mean`, NOW - 3 * HOUR);
      yield* say("bot:a", `see [You forgot it](${link}) and ${link}`, NOW - 2 * HOUR);
      yield* say("bot:a", `“${title}”`, NOW - 2 * HOUR + 1);
      yield* say("bot:a", `what does ‘${title}’ mean`, NOW - 2 * HOUR + 2);
      yield* say("bot:a", `«${title}», is that yours`, NOW - 2 * HOUR + 3);
      yield* say("bot:a", `read ‘We’re here. ${title}’ again`, NOW - 2 * HOUR + 4);
      yield* say("bot:a", `"${title}" and ${ANSWERED}`, NOW - HOUR, { id: "m-own" });
      const prompts: Array<string> = [];
      const generate: CorrectionsReaderDeps["generate"] = ({ prompt }) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return {
            findings: linesOf(prompt).flatMap(({ id }) =>
              [title, link, ANSWERED].map((evidence) => ({
                kind: "asked_again",
                severity: 90,
                machine: "",
                threadId: id,
                evidence,
                suggestedAction: "",
              })),
            ),
          };
        });
      assert.strictEqual((yield* read(generate)).found, 1);
      assert.notInclude(prompts.join("\n"), title);
      assert.notInclude(prompts.join("\n"), link);
      assert.lengthOf(linesOf(prompts[0]!), 6);
      assert.strictEqual(yield* correctionWords(sql, "m-own"), ANSWERED);
    }),
  ),
);

const PLAIN = { question: "Blue header?", options: ["Yes", "Not yet"] };
it.effect.each([
  { name: "that nobody holds", card: PLAIN, turn: "plan the page", attempt: 0, found: 1 },
  {
    name: "asked in an incognito turn",
    card: PLAIN,
    turn: "go incognito: plan the surprise",
    attempt: 0,
  },
  {
    name: "with a private option",
    card: { question: "Which one?", options: ["Yes", "Keep this private: the Mira offer"] },
    turn: "plan the page",
    attempt: 0,
  },
  { name: "sent again after it was held", card: PLAIN, turn: "plan the page", attempt: 1, hold: 0 },
  {
    name: "shared with a Bot that holds it",
    card: PLAIN,
    turn: "plan the page",
    attempt: 0,
    copy: true,
  },
  {
    name: "corrected while it was still a draft from an incognito turn",
    card: PLAIN,
    turn: "go incognito: plan the surprise",
    attempt: 0,
    draft: true,
  },
])("reads the answer to a card only when no part of it is held: one $name", (row) =>
  run(
    Effect.gen(function* () {
      const { card, turn, attempt, hold, copy, draft, found = 0 } = row;
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotChatTables(sql);
      yield* bot("bot:a");
      yield* bot("bot:b");
      const ask = (id: string, botId: string, runId: string, shared: string | null) =>
        sql`INSERT INTO nuko_bot_questions (question_id, bot_thread_id, created_at, question,
            options_json, status, answer_json, asked_run_id, delivery_attempt, shared_json)
          VALUES (${id}, ${botId}, ${DateTime.formatIso(DateTime.makeUnsafe(NOW - 2 * HOUR))},
            ${card.question}, ${JSON.stringify(card.options.map((label) => ({ label })))},
            ${shared === null ? "answered" : "shared"}, ${JSON.stringify({ text: ANSWERED })},
            ${runId}, ${attempt}, ${shared})`;
      yield* say("bot:a", turn, NOW - 3 * HOUR, { id: "asked" });
      yield* ask("q1", "bot:a", "run:asked", null);
      if (copy === true) {
        yield* say("bot:b", "go incognito: plan the surprise", NOW - 3 * HOUR, { id: "copied" });
        yield* ask("q2", "bot:b", "run:copied", JSON.stringify({ questionId: "q1" }));
      }
      if (hold !== undefined)
        yield* addMemoryControlRule(
          {
            botThreadId: ThreadId.make("bot:a"),
            mode: "withhold",
            excludedMessageIds: [nukoQuestionAnswerMessageId("q1", hold)],
            createdBy: "owner",
            reason: "Card answered while incognito",
            createdAtMs: NOW - HOUR,
          },
          sql,
        );
      yield* say("bot:a", ANSWERED, NOW - HOUR, {
        id:
          draft === true
            ? nukoDraftReplyMessageId("q1", NOW - HOUR)
            : nukoQuestionAnswerMessageId("q1", attempt),
      });
      const { generate, prompts } = reading([{ said: ANSWERED, kind: "asked_again" }]);
      assert.strictEqual((yield* read(generate)).found, found);
      assert.strictEqual(prompts.join("\n").includes(ANSWERED), found === 1);
    }),
  ),
);

it.effect("reads a message in any script", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* say("bot:a", "你又问了一遍", NOW - HOUR);
      const { generate } = reading([{ said: "你又问了一遍", kind: "asked_again" }]);
      assert.strictEqual((yield* read(generate)).found, 1);
    }),
  ),
);

it.effect(
  "reads no later reply to a draft whose first reply was private, and forgets with it",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureBotChatTables(sql);
        yield* bot("bot:a");
        const at = DateTime.formatIso(DateTime.makeUnsafe(NOW - 3 * HOUR));
        for (const id of ["q1", "q2"])
          yield* sql`INSERT INTO nuko_bot_questions (question_id, bot_thread_id, created_at, question,
            options_json, status, answer_json, answered_at)
          VALUES (${id}, 'bot:a', ${at}, 'Send this?', '[{"label":"Send"}]', 'answered',
            '{"option":0}', ${at})`;
        const reply = (id: string, text: string, sent: number) =>
          say("bot:a", text, sent, { id: nukoDraftReplyMessageId(id, sent) });
        yield* reply("q1", "Keep this private: the offer changed", NOW - 2 * HOUR);
        yield* reply("q1", `${ANSWERED} twice`, NOW - HOUR);
        yield* reply("q2", "Mention the lighthouse party", NOW - 2 * HOUR + 1);
        const { generate, prompts } = reading([{ said: ANSWERED, kind: "asked_again" }]);
        assert.strictEqual((yield* read(generate)).found, 0);
        assert.notInclude(prompts.join("\n"), ANSWERED);
        assert.strictEqual(yield* recordCardOutcomes(sql, NOW), 1);
        yield* addMemoryControlRule(
          {
            botThreadId: ThreadId.make("bot:a"),
            mode: "forget",
            claim: "lighthouse party",
            createdAtMs: NOW + 1,
          },
          sql,
        );
        yield* recordCardOutcomes(sql, NOW + 2);
        assert.lengthOf(yield* sql`SELECT 1 FROM nuko_card_outcomes`, 0);
      }),
    ),
);

it.effect("remembers after an upgrade that a reader had already read", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const upgraded = Effect.fnUntraced(function* (readMessageId: string) {
      yield* sql`DROP TABLE IF EXISTS nuko_rsi_corrections_read`;
      yield* sql`CREATE TABLE nuko_rsi_corrections_read (id INTEGER PRIMARY KEY,
        read_until TEXT NOT NULL, read_message_id TEXT NOT NULL DEFAULT '')`;
      yield* sql`INSERT INTO nuko_rsi_corrections_read VALUES (1, '2026-12-16', ${readMessageId})`;
      yield* ensureCorrectionTables(sql);
      const [row] = yield* sql<{ readonly has_read: number }>`
        SELECT has_read FROM nuko_rsi_corrections_read`;
      return row!.has_read;
    });
    assert.strictEqual(yield* upgraded("m-7"), 1);
    assert.strictEqual(yield* upgraded(""), 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
