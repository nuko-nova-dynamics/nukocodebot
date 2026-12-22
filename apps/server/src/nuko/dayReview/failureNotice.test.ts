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
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { type DayReviewInput, runDayReviewStage } from "./dayReview.ts";
import type { DayReviewGenerate } from "./model.ts";

const works: DayReviewGenerate = () => Effect.succeed({ findings: [] });
const cannotRun: DayReviewGenerate = () =>
  Effect.fail(
    new TextGenerationError({
      operation: "generateDayReview",
      detail: "The selected model cannot run without tools.",
    }),
  );

const review = (night: number, bot: string, generate: DayReviewGenerate) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (day: number) => `2026-12-${day}T10:15:00.000Z`;
    const worked = `worker:${night}:${bot}`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json, provider_instance_id
      ) VALUES (${worked}, 'project:demo', 'Fix the login flow', 'opencode', 'full-access', 'default',
        ${at(night - 1)}, ${at(night - 1)}, '{"createdBy":"user","creationSource":"web"}', 'opencode')
    `;
    const input: DayReviewInput = {
      sql,
      occurrenceId: `occ:${night}:${bot}`,
      taskId: `dream:${bot}`,
      botThreadId: bot,
      startedAt: at(night),
      windowStart: at(night - 2),
      machine: "laptop",
      environmentId: null,
      primary: { instanceId: ProviderInstanceId.make("opencode"), model: "demo/model" },
      fallback: null,
      generate,
      linked: null,
      standingRules: "",
    };
    yield* runDayReviewStage(input);
  });

const wakes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly bot: string; readonly text: string }>`
    SELECT bot_thread_id AS bot, text FROM nuko_bot_wakes ORDER BY queued_at
  `;
});

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    setNukoOwner(TEST_OWNER);
    yield* ensureBotWakeBatch(yield* SqlClient.SqlClient);
    return yield* test;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a failed review wakes one Bot once a night, with the error and how long it has failed",
  () =>
    run(
      Effect.gen(function* () {
        yield* review(17, "bot:a", cannotRun);
        yield* review(17, "bot:b", cannotRun);
        yield* review(18, "bot:a", cannotRun);
        const sent = yield* wakes;
        assert.deepEqual(
          sent.map(({ bot }) => bot),
          ["bot:a", "bot:a"],
        );
        assert.include(sent[0]!.text, "The nightly review failed.");
        assert.include(sent[0]!.text, "The selected model cannot run without tools.");
        assert.include(sent[1]!.text, "has failed 2 nights in a row");
      }),
    ),
);

it.effect("a review that works wakes nobody and starts the count again", () =>
  run(
    Effect.gen(function* () {
      yield* review(17, "bot:a", cannotRun);
      yield* review(18, "bot:a", works);
      yield* review(19, "bot:a", cannotRun);
      const sent = yield* wakes;
      assert.lengthOf(sent, 2);
      assert.include(sent[1]!.text, "The nightly review failed.");
    }),
  ),
);

it.effect("nights in a row count across Bots and stop at a night with no review", () =>
  run(
    Effect.gen(function* () {
      yield* review(14, "bot:a", cannotRun);
      yield* review(16, "bot:a", cannotRun);
      yield* review(17, "bot:b", cannotRun);
      const sent = yield* wakes;
      assert.include(sent[1]!.text, "The nightly review failed.");
      assert.include(sent[2]!.text, "has failed 2 nights in a row");
    }),
  ),
);

it.effect("the chief of staff hears of it when there is one", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json, provider_instance_id
        ) VALUES ('bot:chief', 'project:demo', 'Chief', 'opencode', 'full-access', 'default',
          '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
          '{"botConfig":{"enabled":true,"chief":true}}', 'opencode')
      `;
      yield* review(17, "bot:a", cannotRun);
      assert.deepEqual(
        (yield* wakes).map(({ bot }) => bot),
        ["bot:chief"],
      );
    }),
  ),
);

const ownerWroteToBot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json, provider_instance_id
    ) VALUES ('bot:a', 'project:demo', 'A', 'opencode', 'full-access', 'default',
      '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
      '{"botConfig":{"enabled":true}}', 'opencode')
  `;
  const encode = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
  const at = DateTime.makeUnsafe("2026-12-16T09:00:00.000Z");
  const payload = yield* encode({
    id: MessageId.make("m1"),
    threadId: ThreadId.make("bot:a"),
    runId: RunId.make("run:m1"),
    nodeId: null,
    role: "user",
    text: "you never told me it finished",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: at,
    updatedAt: at,
  });
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES ('m1', 'bot:a', 'run:m1', NULL, 'user', 0, ${DateTime.formatIso(at)},
      ${DateTime.formatIso(at)}, ${payload})`;
});

const onlyCorrectionsFail: DayReviewGenerate = (input) =>
  input.prompt.startsWith("[Corrections, from Nuko]")
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateDayReview",
          detail: "bad request: you never told me it finished",
        }),
      )
    : works(input);

it.effect("wakes a Bot once the corrections alone could not be read two nights in a row", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ownerWroteToBot;
      yield* review(16, "bot:a", onlyCorrectionsFail);
      assert.lengthOf(yield* wakes, 0);
      yield* review(17, "bot:a", onlyCorrectionsFail);
      const [sent] = yield* wakes;
      assert.strictEqual(sent?.bot, "bot:a");
      assert.include(sent?.text, "read Alex's corrections since the night of 2026-12-16");
      assert.include(sent?.text, "What went wrong: the model calls failed.");
      assert.notInclude(sent?.text, "you never told me");

      yield* review(18, "bot:a", works);
      yield* sql`UPDATE nuko_rsi_corrections_read
        SET read_until = '2026-12-16T00:00:00.000Z', read_message_id = ''`;
      yield* review(19, "bot:a", onlyCorrectionsFail);
      assert.lengthOf(yield* wakes, 1);
    }),
  ),
);

it.live("counts a night whose review was cut off after the corrections had failed", () =>
  run(
    Effect.gen(function* () {
      yield* ownerWroteToBot;
      const reviewNeverEnds: DayReviewGenerate = (input) =>
        input.prompt.startsWith("[Corrections, from Nuko]")
          ? onlyCorrectionsFail(input)
          : Effect.never;
      yield* review(16, "bot:a", reviewNeverEnds).pipe(Effect.timeoutOption("1 second"));
      yield* review(17, "bot:a", onlyCorrectionsFail);
      const [sent] = yield* wakes;
      assert.include(sent?.text, "since the night of 2026-12-16");
    }),
  ),
);
