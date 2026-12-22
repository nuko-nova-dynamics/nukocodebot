import { assert, it } from "@effect/vitest";
import {
  MessageId,
  OrchestrationV2ConversationMessageJson,
  ProviderInstanceId,
  RunId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { withOwnCorrections } from "./corrections.ts";
import {
  DAY_REVIEW_SECTION_MAX_CHARS,
  type DayReviewInput,
  runDayReviewStage,
} from "./dayReview.ts";
import type { DayReviewGenerate } from "./model.ts";
import { findDayReview } from "./store.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));

const chat = Effect.fn("chat")(function* (
  bot: string,
  lines: ReadonlyArray<readonly ["owner" | "bot", string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json, provider_instance_id
    ) VALUES (${bot}, 'project:demo', ${bot}, 'opencode', 'full-access', 'default',
      '2026-12-01T00:00:00.000Z', '2026-12-17T09:00:00.000Z',
      '{"botConfig":{"enabled":true}}', 'opencode')
  `;
  for (const [index, [who, text]] of lines.entries()) {
    const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 17, 9) + index * 1000);
    const message = {
      id: MessageId.make(`${bot}-${index}`),
      threadId: ThreadId.make(bot),
      runId: RunId.make(`run:${bot}-${index}`),
      nodeId: null,
      role: who === "owner" ? ("user" as const) : ("assistant" as const),
      text,
      attachments: [],
      streaming: false,
      createdBy: who === "owner" ? ("user" as const) : ("agent" as const),
      creationSource: who === "owner" ? ("web" as const) : ("provider" as const),
      createdAt: at,
      updatedAt: at,
    };
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${message.id}, ${bot}, ${message.runId}, NULL, ${message.role}, 0,
        ${DateTime.formatIso(at)}, ${DateTime.formatIso(at)}, ${yield* encode(message)})`;
  }
});

type Said = { readonly owner: string; readonly kind: string; readonly quote?: string };

const reads = (...passes: ReadonlyArray<ReadonlyArray<Said & { readonly sure: number }>>) => {
  const asked: Array<string> = [];
  const generate: DayReviewGenerate = ({ prompt, onUsage }) =>
    Effect.sync(() => {
      if (!prompt.startsWith("[Corrections, from Nuko]")) return { findings: [] };
      const pass = passes[Math.min(asked.length, passes.length - 1)]!;
      asked.push(prompt);
      onUsage({ inputTokens: 100, outputTokens: 7 });
      return {
        findings: pass.flatMap(({ owner, kind, quote, sure }) => {
          const line = prompt.split("\n").find((entry) => entry.includes(`"owner":"${owner}`));
          const id = line === undefined ? null : /"id":"(m\d+)"/u.exec(line)?.[1];
          return id == null
            ? []
            : [
                {
                  kind,
                  severity: sure,
                  machine: "",
                  threadId: id,
                  evidence: quote ?? owner,
                  suggestedAction: "",
                },
              ];
        }),
      };
    });
  return { generate, asked };
};

const review = Effect.fn("review")(function* (
  bot: string,
  generate: DayReviewGenerate,
  day = 17,
  fallback: DayReviewInput["fallback"] = null,
) {
  const sql = yield* SqlClient.SqlClient;
  const input: DayReviewInput = {
    sql,
    occurrenceId: day === 17 ? `occ:${bot}` : `occ:${bot}:${day}`,
    taskId: `dream:${bot}`,
    botThreadId: bot,
    startedAt: `2026-12-${day}T10:15:00.000Z`,
    windowStart: `2026-12-${day - 1}T10:15:00.000Z`,
    machine: "laptop",
    environmentId: null,
    primary: { instanceId: ProviderInstanceId.make("opencode"), model: "demo/model" },
    fallback,
    generate,
    linked: null,
    standingRules: "",
  };
  return yield* runDayReviewStage(input);
});

const recorded = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly bot: string; readonly title: string; readonly frequency: number }>`
    SELECT bot_thread_id AS bot, title, frequency FROM nuko_rsi_weaknesses
    WHERE source = 'correction' ORDER BY bot_thread_id, title
  `;
});

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.suspend(() => {
    setNukoOwner(TEST_OWNER);
    return test;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const ANSWERED = "I already answered that in the thread";
const AGAIN = "again you ask me what I settled yesterday";
const REQUEST = "send the report to Mira";

it.effect(
  "records each correction by cause for the Bot it was said to, and shows only that Bot",
  () =>
    run(
      Effect.gen(function* () {
        yield* chat("bot:a", [
          ["bot", "Which plan should I use?"],
          ["owner", ANSWERED],
          ["owner", REQUEST],
          ["owner", AGAIN],
        ]);
        yield* chat("bot:b", [["owner", "you never told me it finished"]]);
        const { generate } = reads([
          { owner: ANSWERED, kind: "asked_again", quote: ANSWERED.toUpperCase(), sure: 90 },
          { owner: AGAIN, kind: "asked_again", sure: 80 },
          { owner: "you never told me it finished", kind: "no_follow_up", sure: 85 },
        ]);
        const own = yield* review("bot:a", generate);
        assert.deepEqual(yield* recorded, [
          {
            bot: "bot:a",
            title: "Owner correction: asked for something already settled",
            frequency: 2,
          },
          { bot: "bot:b", title: "Owner correction: did not answer or report back", frequency: 1 },
        ]);
        assert.include(
          own,
          `Alex corrected you (asked for something already settled): "${ANSWERED}"`,
        );
        assert.notInclude(own, "you never told me it finished");
        const sql = yield* SqlClient.SqlClient;
        const kept = [
          ...(yield* sql`SELECT * FROM nuko_rsi_corrections`),
          ...(yield* sql`SELECT * FROM nuko_rsi_weaknesses`),
          ...(yield* sql`SELECT * FROM nuko_rsi_telemetry`),
        ].flatMap((row) => Object.values(row));
        for (const said of [ANSWERED, AGAIN, "you never told me it finished"])
          assert.isFalse(kept.some((value) => String(value).includes(said)));
        const saved = yield* findDayReview(yield* SqlClient.SqlClient, "occ:bot:a");
        assert.deepEqual(
          saved?.calls.map((call) => [call.inputTokens, call.outputTokens, call.findings]),
          [
            [100, 7, 3],
            [100, 7, 3],
          ],
        );
      }),
    ),
);

it.effect("records nothing the two passes disagree on, are unsure of, or do not quote", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [
        ["owner", REQUEST],
        ["owner", ANSWERED],
        ["owner", AGAIN],
      ]);
      const doubtful = { owner: ANSWERED, kind: "asked_again", sure: 70 };
      const misquoted = { owner: AGAIN, kind: "asked_again", quote: "you are useless", sure: 95 };
      const { generate } = reads(
        [{ owner: REQUEST, kind: "pushed_back", sure: 95 }, doubtful, misquoted],
        [doubtful, misquoted],
      );
      yield* review("bot:a", generate);
      assert.deepEqual(yield* recorded, []);
    }),
  ),
);

it.effect("reads a night's messages once, however many Bots dream", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [["owner", ANSWERED]]);
      yield* chat("bot:b", [["owner", AGAIN]]);
      const { generate, asked } = reads([
        { owner: ANSWERED, kind: "asked_again", sure: 90 },
        { owner: AGAIN, kind: "asked_again", sure: 90 },
      ]);
      yield* review("bot:a", generate);
      const second = yield* review("bot:b", generate);
      assert.lengthOf(asked, 2);
      assert.include(second, AGAIN);
      assert.notInclude(second, ANSWERED);
      assert.deepEqual(
        (yield* recorded).map(({ frequency }) => frequency),
        [1, 1],
      );
    }),
  ),
);

it.effect("a failed reading is reported and leaves the review standing", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [["owner", ANSWERED]]);
      const section = yield* review("bot:a", ({ prompt }) =>
        prompt.startsWith("[Corrections, from Nuko]")
          ? Effect.fail(
              new TextGenerationError({ operation: "generateDayReview", detail: "no route" }),
            )
          : Effect.succeed({ findings: [] }),
      );
      const saved = yield* findDayReview(yield* SqlClient.SqlClient, "occ:bot:a");
      assert.strictEqual(saved?.status, "completed");
      assert.include(section, "not checked: Alex's corrections:");
    }),
  ),
);

it.effect("reads the next night what a failed night could not", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [["owner", ANSWERED]]);
      yield* review("bot:a", ({ prompt }) =>
        prompt.startsWith("[Corrections, from Nuko]")
          ? Effect.fail(
              new TextGenerationError({ operation: "generateDayReview", detail: "no route" }),
            )
          : Effect.succeed({ findings: [] }),
      );
      const { generate } = reads([{ owner: ANSWERED, kind: "asked_again", sure: 90 }]);
      yield* review("bot:a", generate, 18);
      assert.lengthOf(yield* recorded, 1);
    }),
  ),
);

it.effect("reads the oldest messages first on a full night and the rest the night after", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [["owner", ANSWERED]]);
      yield* chat("bot:b", [
        ...Array.from({ length: 400 }, () => ["owner", REQUEST] as const),
        ["owner", AGAIN],
      ]);
      const { generate } = reads([
        { owner: ANSWERED, kind: "asked_again", sure: 90 },
        { owner: AGAIN, kind: "asked_again", sure: 90 },
      ]);
      const bots = Effect.map(recorded, (rows) => rows.map(({ bot }) => bot));
      yield* review("bot:a", generate);
      assert.deepEqual(yield* bots, ["bot:a"]);
      yield* review("bot:a", generate, 18);
      assert.deepEqual(yield* bots, ["bot:a", "bot:b"]);
    }),
  ),
);

it.effect("never reads what was off the record, forgotten or removed, nor what the Bot said", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [
        ["owner", "off the record: you keep asking about the marina deal"],
        ["bot", "Understood, nothing about the harbor gets saved."],
        ["owner", ANSWERED],
        ["owner", "you brought up the lighthouse party again"],
        ["owner", "you sent the glacier draft without asking"],
      ]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:bot:a-4', 'bot:a', 4, 'opencode', 'rolled_back', '2026-12-17T09:00:04.000Z', '{}')`;
      yield* addMemoryControlRule({
        botThreadId: ThreadId.make("bot:a"),
        mode: "forget",
        claim: "lighthouse party",
      });
      const { generate, asked } = reads([{ owner: ANSWERED, kind: "asked_again", sure: 90 }]);
      yield* review("bot:a", generate);
      const read = asked.join("\n");
      assert.include(read, ANSWERED);
      for (const hidden of ["marina", "harbor", "lighthouse", "glacier"])
        assert.notInclude(read, hidden);
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

it.effect("keeps the section within its limit, corrections before other findings", () =>
  run(
    Effect.gen(function* () {
      const said = Array.from({ length: 9 }, (_, index) => `${index} ${AGAIN} `.padEnd(400, "x"));
      yield* chat(
        "bot:a",
        said.map((text) => ["owner", text] as const),
      );
      const { generate } = reads(
        said.map((owner) => ({ owner, kind: "asked_again", quote: owner.slice(0, 390), sure: 90 })),
      );
      yield* review("bot:a", generate);
      for (let width = 60; width <= 160; width += 1) {
        const findings = Array.from({ length: 40 }, (_, index) =>
          `- [2] finding ${index} `.padEnd(width, "y"),
        );
        const section = yield* withOwnCorrections(
          yield* SqlClient.SqlClient,
          "bot:a",
          "2026-12-17",
          `head\n\n${findings.join("\n")}`,
          DAY_REVIEW_SECTION_MAX_CHARS,
        );
        assert.isAtMost(section.length, DAY_REVIEW_SECTION_MAX_CHARS);
        assert.lengthOf(section.match(/Alex corrected you/gu) ?? [], 8);
        assert.include(section, findings[0]!);
        assert.isTrue(section.endsWith("y\n…and more findings."));
      }
    }),
  ),
);

it.effect("does not show a correction the owner had forgotten after it was read", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:a", [["owner", ANSWERED]]);
      yield* chat("bot:b", [
        ["owner", "you brought up the lighthouse party again"],
        ["owner", AGAIN],
      ]);
      const { generate } = reads([
        { owner: "you brought up the lighthouse party again", kind: "came_back", sure: 90 },
        { owner: AGAIN, kind: "asked_again", sure: 90 },
      ]);
      yield* review("bot:a", generate);
      assert.lengthOf(yield* recorded, 2);
      yield* addMemoryControlRule({
        botThreadId: ThreadId.make("bot:b"),
        mode: "forget",
        claim: "lighthouse party",
      });
      const section = yield* review("bot:b", generate);
      assert.include(section, AGAIN);
      assert.notInclude(section, "lighthouse");
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

it.effect("stops sending a message the owner has forgotten while the reading runs", () =>
  run(
    Effect.gen(function* () {
      const party = "you brought up the lighthouse party again";
      yield* chat("bot:a", [
        ["owner", party],
        ["owner", ANSWERED],
      ]);
      const sql = yield* SqlClient.SqlClient;
      const prompts: Array<string> = [];
      const retries: Array<string> = [];
      const generate: DayReviewGenerate = ({ prompt, modelSelection }) =>
        Effect.gen(function* () {
          if (!prompt.startsWith("[Corrections, from Nuko]")) return { findings: [] };
          if (modelSelection.model === "demo/second") {
            retries.push(prompt);
            return { findings: [] };
          }
          prompts.push(prompt);
          yield* addMemoryControlRule(
            { botThreadId: ThreadId.make("bot:a"), mode: "forget", claim: "lighthouse party" },
            sql,
          ).pipe(Effect.ignore);
          return yield* new TextGenerationError({
            operation: "generateDayReview",
            detail: "no route",
          });
        });
      yield* review("bot:a", generate, 17, {
        instanceId: ProviderInstanceId.make("opencode"),
        model: "demo/second",
      });
      assert.include(prompts[0]!, party);
      assert.lengthOf(retries, 2);
      for (const retry of retries) {
        assert.include(retry, ANSWERED);
        assert.notInclude(retry, "lighthouse");
      }
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

it.effect("quotes the owner's exact words, and nothing once the message was edited", () =>
  run(
    Effect.gen(function* () {
      const said = "İstanbul: you asked again (twice)!";
      yield* chat("bot:a", [["owner", said]]);
      const { generate } = reads([
        { owner: said, kind: "asked_again", quote: "YOU asked again (twice)", sure: 90 },
      ]);
      assert.include(yield* review("bot:a", generate), ': "you asked again (twice)"');
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.text', 'please book the flight to Lima now',
          '$.updatedAt', '2026-12-17T09:30:00.000Z')`;
      const later = yield* withOwnCorrections(sql, "bot:a", "2026-12-17", "head", 4_000);
      assert.strictEqual(later, "head");
    }),
  ),
);

it.effect("reads every message when a full page ends between two sent at the same moment", () =>
  run(
    Effect.gen(function* () {
      yield* chat("bot:b", [
        ...Array.from({ length: 399 }, () => ["owner", REQUEST] as const),
        ["owner", ANSWERED],
        ["owner", AGAIN],
      ]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET created_at = (SELECT created_at FROM orchestration_v2_projection_messages
          WHERE message_id = 'bot:b-399') WHERE message_id = 'bot:b-400'`;
      const { generate } = reads([
        { owner: ANSWERED, kind: "asked_again", sure: 90 },
        { owner: AGAIN, kind: "asked_again", sure: 90 },
      ]);
      const found = Effect.map(recorded, ([row]) => row?.frequency);
      yield* review("bot:b", generate);
      assert.strictEqual(yield* found, 1);
      yield* review("bot:b", generate, 18);
      assert.strictEqual(yield* found, 2);
    }),
  ),
);

it.effect(
  "reopens a resolved weakness when one night holds corrections from before and after",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const third = "you asked me the same thing a third time";
        yield* chat("bot:a", [
          ["owner", ANSWERED],
          ["owner", AGAIN],
          ["owner", third],
        ]);
        const sentAt = (id: string, at: string) =>
          sql`UPDATE orchestration_v2_projection_messages SET created_at = ${at} WHERE message_id = ${id}`;
        yield* sentAt("bot:a-1", "2026-12-17T18:00:00.000Z");
        yield* sentAt("bot:a-2", "2026-12-17T20:00:00.000Z");
        const { generate } = reads(
          [[ANSWERED], [AGAIN], [third]].map(([owner]) => ({
            owner: owner!,
            kind: "asked_again",
            sure: 90,
          })),
        );
        yield* review("bot:a", generate);
        yield* sql`UPDATE nuko_rsi_weaknesses
        SET status = 'resolved', updated_at = '2026-12-17T19:00:00.000Z'`;
        yield* review("bot:a", generate, 18);
        const [weakness] = yield* sql<{ readonly status: string; readonly frequency: number }>`
        SELECT status, frequency FROM nuko_rsi_weaknesses`;
        assert.deepEqual({ ...weakness }, { status: "open", frequency: 3 });
      }),
    ),
);

it.effect("reopens a resolved weakness only for a correction made after it was resolved", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const resolveAt = (at: string) => sql`UPDATE nuko_rsi_weaknesses
        SET status = 'resolved', updated_at = ${at}`;
      const status = Effect.map(
        sql<{ readonly status: string }>`SELECT status FROM nuko_rsi_weaknesses`,
        ([row]) => row?.status,
      );
      yield* chat("bot:a", [
        ["owner", ANSWERED],
        ["owner", AGAIN],
      ]);
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET created_at = '2026-12-17T20:00:00.000Z' WHERE message_id = 'bot:a-1'`;
      const { generate } = reads([
        { owner: ANSWERED, kind: "asked_again", sure: 90 },
        { owner: AGAIN, kind: "asked_again", sure: 90 },
      ]);
      yield* review("bot:a", generate);
      yield* resolveAt("2026-12-17T21:00:00.000Z");
      yield* review("bot:a", generate, 18);
      assert.strictEqual(yield* status, "resolved");
      yield* sql`DELETE FROM nuko_rsi_corrections WHERE message_id = 'bot:a-1'`;
      yield* sql`UPDATE nuko_rsi_corrections_read SET read_until = '2026-12-17T10:15:00.000Z'`;
      yield* resolveAt("2026-12-17T19:00:00.000Z");
      yield* review("bot:a", generate, 19);
      assert.strictEqual(yield* status, "open");
    }),
  ),
);
