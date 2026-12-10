// @effect-diagnostics nodeBuiltinImport:off - the read-only test hashes a real database file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError, type ModelSelection } from "@t3tools/contracts";
import { DayReviewOutput } from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { collectLocalThreads } from "./collector.ts";
import {
  capDayReviewStage,
  computeDayReview,
  DAY_REVIEW_SECTION_MAX_CHARS,
  type DayReviewInput,
  dayReviewSection,
  maskPhones,
  runDayReviewStage,
  sendDayReviewToRsi,
} from "./dayReview.ts";
import { mechanicalFindings } from "./findings.ts";
import {
  clampDayReviewModel,
  dayReviewPrompt,
  type DayReviewGenerate,
  planDayReviewChunks,
} from "./model.ts";
import { withoutClaudeUnderManagedHooks } from "./routine.ts";
import { ensureDayReviewTable, findDayReview, saveDayReview } from "./store.ts";
import type {
  DayReviewCollection,
  DayReviewFinding,
  DayReviewMachine,
  DayReviewRecord,
  DayReviewThread,
} from "./types.ts";

const decodeDayReviewOutput = Schema.decodeUnknownResult(DayReviewOutput);
const SINCE = "2026-12-09T08:00:00.000Z";
const UNTIL = "2026-12-10T08:00:00.000Z";
const IN_WINDOW = "2026-12-09T20:00:00.000Z";
const SECRET = `ghp_${"a".repeat(36)}`;

const ember: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "opencode/muse-ember-1.1-free",
};
const flash: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "px/go-deepseek-v4.1-flash",
  options: [{ id: "variant", value: "low" }],
};

const insertThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly title: string;
    readonly updatedAt: string;
    readonly payload: object;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
     created_at, updated_at, payload_json, provider_instance_id)
  VALUES (${input.id}, 'project:a', ${input.title}, 'opencode', 'full-access', 'default',
    ${input.updatedAt}, ${input.updatedAt}, ${JSON.stringify(input.payload)}, 'opencode')
`;

const insertRun = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: string;
    readonly status: string;
    readonly at: string;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
  VALUES (${input.id}, ${input.threadId}, 1, 'opencode', ${input.status}, ${input.at},
    ${input.status === "running" ? null : input.at}, '{}')
`;

const insertMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: string;
    readonly runId: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly at: string;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
  VALUES (${input.id}, ${input.threadId}, ${input.runId}, 'node:root', ${input.role}, 0,
    ${input.at}, ${input.at}, ${JSON.stringify({
      id: input.id,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: "node:root",
      role: input.role,
      text: input.text,
      attachments: [],
      streaming: false,
      createdBy: input.role === "user" ? "user" : "agent",
      creationSource: input.role === "user" ? "web" : "server",
      createdAt: input.at,
      updatedAt: input.at,
    })})
`;

/** One finished worker a Bot started, a thread outside the window, and the Bot itself. */
const seedDay = Effect.fn("DayReviewTest.seedDay")(function* (sql: SqlClient.SqlClient) {
  yield* insertThread(sql, {
    id: "thread:worker",
    title: "Fix the login flow",
    updatedAt: IN_WINDOW,
    payload: {
      createdBy: "agent",
      creationSource: "mcp",
      modelSelection: { instanceId: "opencode", model: "opencode/muse-ember-1.1-free" },
      pullRequests: [
        { url: "https://github.com/acme/app/pull/7", number: 7, snapshot: { state: "open" } },
      ],
    },
  });
  yield* insertRun(sql, {
    id: "run:worker",
    threadId: "thread:worker",
    status: "completed",
    at: IN_WINDOW,
  });
  yield* insertMessage(sql, {
    id: "m:brief",
    threadId: "thread:worker",
    runId: "run:worker",
    role: "user",
    text: `Fix login. Token: ${SECRET}`,
    at: IN_WINDOW,
  });
  yield* insertMessage(sql, {
    id: "m:julio",
    threadId: "thread:worker",
    runId: "run:worker",
    role: "user",
    text: "Again: run the suite on instabox, not here.",
    at: "2026-12-09T20:05:00.000Z",
  });
  yield* insertMessage(sql, {
    id: "m:report",
    threadId: "thread:worker",
    runId: "run:worker",
    role: "assistant",
    text: "Done at 2026-12-09T20:10:00Z, PR open.",
    at: "2026-12-09T20:10:00.000Z",
  });
  yield* insertThread(sql, {
    id: "thread:old",
    title: "Old work",
    updatedAt: "2026-12-01T00:00:00.000Z",
    payload: { createdBy: "user", creationSource: "web" },
  });
  yield* insertRun(sql, {
    id: "run:old",
    threadId: "thread:old",
    status: "completed",
    at: "2026-12-01T00:00:00.000Z",
  });
  yield* insertThread(sql, {
    id: "thread:bot",
    title: "Nico",
    updatedAt: IN_WINDOW,
    payload: { botConfig: {}, lineage: { parentThreadId: null } },
  });
});

const baseInput = (
  sql: SqlClient.SqlClient,
  overrides: Partial<DayReviewInput> = {},
): DayReviewInput => ({
  sql,
  occurrenceId: "occ:1",
  taskId: "task:dream",
  botThreadId: "thread:bot",
  startedAt: UNTIL,
  windowStart: SINCE,
  machine: "hermes-home",
  environmentId: null,
  primary: ember,
  fallback: flash,
  generate: () => Effect.succeed({ findings: [] }),
  linked: null,
  standingRules: "Effort: every new worker starts at high. never max.",
  ...overrides,
});

const thread = (overrides: Partial<DayReviewThread>): DayReviewThread => ({
  machine: "hermes-home",
  environmentId: null,
  threadId: "t",
  title: "Work",
  isBot: false,
  launchedBy: "bot",
  launcherBotThreadId: "thread:bot",
  launcherBotName: "Nico",
  instanceId: "claude",
  provider: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  startedAt: IN_WINDOW,
  endedAt: IN_WINDOW,
  runStatus: "completed",
  settled: true,
  archived: false,
  pullRequests: [
    { url: "https://github.com/acme/app/pull/1", number: 1, state: "merged", watched: true },
  ],
  brief: "Do it.",
  finalReport: "Done.",
  julioMessages: [],
  isCodexReview: false,
  secretsMasked: false,
  ...overrides,
});

const machine = (overrides: Partial<DayReviewMachine>): DayReviewMachine => ({
  machine: "hermes-home",
  environmentId: null,
  reachable: true,
  error: null,
  threads: [],
  routineRuns: [],
  leftovers: [],
  leftoverChecks: [],
  ...overrides,
});

describe("day review collector", () => {
  it.effect("reads only non-Bot threads in the window and withholds secrets", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      // The run executed on another model than the thread's default: the run's is reviewed.
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = ${JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-opus-5-5" } })}
        WHERE run_id = 'run:worker'
      `;
      const threads = yield* collectLocalThreads(sql, {
        machine: "hermes-home",
        environmentId: null,
        windowStart: SINCE,
        windowEnd: UNTIL,
      });
      assert.deepStrictEqual(
        threads.map((entry) => entry.threadId),
        ["thread:worker"],
      );
      const [worker] = threads;
      assert.notInclude(worker!.brief, SECRET);
      assert.isTrue(worker!.secretsMasked);
      assert.include(worker!.finalReport, "PR open");
      assert.deepStrictEqual(worker!.julioMessages, [
        "Again: run the suite on instabox, not here.",
      ]);
      assert.strictEqual(worker!.launchedBy, "bot");
      assert.strictEqual(worker!.model, "claude-opus-5-5");
      assert.deepStrictEqual(
        worker!.pullRequests.map((pr) => pr.state),
        ["open"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

describe("day review mechanical findings", () => {
  it("reports each kind computed in code, and nothing for clean work", () => {
    const nowMs = Date.parse(UNTIL);
    const collection: DayReviewCollection = {
      windowStart: SINCE,
      windowEnd: UNTIL,
      previousFailure: "timed_out: stopped at the 10-minute cap",
      machines: [
        machine({
          threads: [
            thread({ threadId: "clean" }),
            thread({ threadId: "no-pr", pullRequests: [], brief: "Fix the bug and open a PR." }),
            thread({ threadId: "research", pullRequests: [], brief: "Research the options." }),
            thread({
              threadId: "closed",
              pullRequests: [{ url: "u1", number: 1, state: "closed", watched: false }],
            }),
            thread({
              threadId: "open-watched",
              pullRequests: [{ url: "u2", number: 2, state: "open", watched: true }],
            }),
            thread({
              threadId: "open-unwatched",
              pullRequests: [{ url: "u3", number: 3, state: "open", watched: false }],
            }),
            thread({ threadId: "unsettled", settled: false }),
            thread({
              threadId: "routine-unsettled",
              title: "Hourly mail check",
              launchedBy: "routine",
              launcherBotName: null,
              settled: false,
            }),
            thread({
              threadId: "routine-unsettled-2",
              title: "Hourly mail check",
              launchedBy: "routine",
              launcherBotName: null,
              settled: false,
            }),
            thread({
              threadId: "routine-payload",
              launchedBy: "routine",
              brief: '{"event":"mail","at":"2026-12-10T06:53:00Z"}',
            }),
            thread({ threadId: "utc-brief", brief: "Start at 14:00 UTC." }),
            thread({ threadId: "utc-report", finalReport: "Merged at 20:00 UTC." }),
            thread({ threadId: "iso-stamp", finalReport: "Message at 2026-12-09T20:00:00Z." }),

            thread({ threadId: "max", effort: "max" }),
            thread({
              threadId: "flash-low",
              instanceId: "opencode",
              model: "px/go-deepseek-v4.1-flash",
              effort: "low",
            }),
            thread({ threadId: "left" }),
          ],
          routineRuns: [
            {
              taskId: "r1",
              title: "Heartbeat",
              kind: "heartbeat",
              state: "settled",
              resultKind: "failed",
              skipReason: null,
              startedAt: IN_WINDOW,
              threadId: "rt1",
            },
            {
              taskId: "r2",
              title: "Inbox",
              kind: "routine",
              state: "running",
              resultKind: null,
              skipReason: null,
              startedAt: "2026-12-09T09:00:00.000Z",
              threadId: "rt2",
            },
          ],
          leftovers: [{ source: "instabox box", threadId: "left", detail: "box-1" }],
        }),
        machine({ machine: "buypower", reachable: false, error: "no answer" }),
      ],
    };
    const findings = mechanicalFindings(collection, "never max. Start at high.", nowMs);
    const byThread = (id: string) =>
      findings.filter((finding) => finding.threadId === id).map((finding) => finding.kind);
    assert.deepStrictEqual(byThread("clean"), []);
    assert.deepStrictEqual(byThread("no-pr"), ["no_merged_pr"]);
    assert.deepStrictEqual(byThread("closed"), ["no_merged_pr"]);
    assert.deepStrictEqual(byThread("open-watched"), ["pr_left_open"]);
    assert.deepStrictEqual(byThread("open-unwatched"), ["pr_open_unwatched"]);
    assert.deepStrictEqual(byThread("unsettled"), ["unsettled_thread"]);
    assert.deepStrictEqual(byThread("research"), []);
    // Unsettled runs of one routine make one finding, and a routine's machine payload is not a brief.
    assert.deepStrictEqual(byThread("routine-unsettled"), ["unsettled_thread"]);
    assert.deepStrictEqual(byThread("routine-unsettled-2"), []);
    assert.include(
      findings.find((finding) => finding.threadId === "routine-unsettled")?.evidence ?? "",
      "2 finished runs",
    );
    assert.deepStrictEqual(byThread("routine-payload"), []);
    assert.deepStrictEqual(byThread("utc-brief"), ["utc_time_in_brief"]);
    assert.deepStrictEqual(byThread("utc-report"), ["utc_time_in_report"]);
    assert.deepStrictEqual(byThread("iso-stamp"), []);
    assert.strictEqual(
      maskPhones("Saved as +1 (305) 555-0142 for a.b@example.com, PR #700, at 8:05."),
      "Saved as [phone] for [email], PR #700, at 8:05.",
    );
    assert.deepStrictEqual(byThread("max"), ["wrong_model_or_effort"]);
    assert.deepStrictEqual(byThread("flash-low"), []);
    assert.deepStrictEqual(byThread("left"), ["left_running"]);
    assert.deepStrictEqual(byThread("rt1"), ["routine_failed"]);
    assert.deepStrictEqual(byThread("rt2"), ["routine_stuck"]);
    const kinds = new Set(findings.map((finding) => finding.kind));
    assert.isTrue(kinds.has("previous_day_review_failed"));
    assert.isTrue(kinds.has("machine_unreachable"));
  });
});

describe("day review model pass", () => {
  it("plans a busy day's prompts under the limit, with evidence, most relevant threads first", () => {
    const machines = ["hermes-home", "buypower", "hopper", "oled"].map((name) =>
      machine({
        machine: name,
        threads: Array.from({ length: 400 }, (_, index) =>
          thread({
            machine: name,
            threadId: `${name}-t${index}`,
            brief: "x".repeat(5_000),
            finalReport: "y".repeat(5_000),
            // Every tenth thread failed: those are reviewed before the rest.
            runStatus: index % 10 === 9 ? "failed" : "completed",
          }),
        ),
      }),
    );
    const frame = {
      standingRules: "r".repeat(8_000),
      windowStart: SINCE,
      windowEnd: UNTIL,
    };
    const plan = planDayReviewChunks(machines, { chunkChars: 30_000, maxChunks: 12, ...frame });
    assert.isAtMost(plan.chunks.length, 12);
    const reviewed = plan.chunks.flatMap((chunk) => chunk.threadIds);
    assert.strictEqual(reviewed.length + plan.omittedThreads, 1_600);
    assert.isAbove(plan.omittedThreads, 0);
    for (const chunk of plan.chunks) {
      assert.isAtMost(dayReviewPrompt({ chunk, ...frame }).length, 30_000);
      for (const block of chunk.blocks) {
        assert.include(block, '"brief":"xxx');
        assert.include(block, '"finalReport":"yyy');
      }
    }
    // Each machine gets its share of calls, and its failed threads come first.
    for (const { machine: name } of machines) {
      const mine = reviewed.filter((id) => id.startsWith(`${name}-`));
      assert.isAbove(mine.length, 0);
      assert.isTrue(mine.slice(0, 40).every((id) => Number(id.split("-t")[1]) % 10 === 9));
    }
  });

  it("drops a private key's whole block from the standing rules", () => {
    const body = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQDdKey4BodyLine"];
    const plan = planDayReviewChunks([machine({ threads: [thread({ threadId: "t1" })] })], {
      chunkChars: 30_000,
      maxChunks: 1,
      standingRules: "",
      windowStart: SINCE,
      windowEnd: UNTIL,
    });
    const prompt = dayReviewPrompt({
      chunk: plan.chunks[0]!,
      standingRules: [
        "Effort: every new worker starts at high.",
        "-----BEGIN PRIVATE KEY-----",
        ...body,
        "-----END PRIVATE KEY-----",
        "Never use max.",
      ].join("\n"),
      windowStart: SINCE,
      windowEnd: UNTIL,
    });
    for (const line of body) assert.notInclude(prompt, line);
    assert.notInclude(prompt, "PRIVATE KEY");
    assert.include(prompt, "Effort: every new worker starts at high.\nNever use max.");
  });

  it("keeps every prompt under an 8,000-character limit with whole JSON lines", () => {
    const frame = { standingRules: "r".repeat(5_000), windowStart: SINCE, windowEnd: UNTIL };
    const plan = planDayReviewChunks(
      [
        machine({
          threads: [
            ...Array.from({ length: 6 }, (_, index) =>
              thread({
                threadId: `t${index}`,
                brief: "x".repeat(5_000),
                finalReport: "y".repeat(5_000),
              }),
            ),
            // Even bare, this thread's facts are over the limit: it is omitted, not cut.
            thread({
              threadId: "huge",
              title: "z".repeat(160),
              pullRequests: Array.from({ length: 80 }, (_, index) => ({
                url: `https://github.com/acme/app/pull/${index}`,
                number: index,
                state: "open" as const,
                watched: true,
              })),
            }),
          ],
        }),
      ],
      { chunkChars: 8_000, maxChunks: 12, ...frame },
    );
    assert.isAbove(plan.chunks.length, 0);
    assert.strictEqual(plan.omittedThreads, 1);
    for (const chunk of plan.chunks) {
      assert.isAtMost(dayReviewPrompt({ chunk, ...frame }).length, 8_000);
      for (const block of chunk.blocks) assert.doesNotThrow(() => JSON.parse(block));
    }
  });

  it.effect("merges findings from many chunks and dedupes repeats", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (let index = 0; index < 40; index += 1) {
        yield* insertThread(sql, {
          id: `thread:w${index}`,
          title: `Worker ${index}`,
          updatedAt: IN_WINDOW,
          payload: { createdBy: "user", creationSource: "web" },
        });
        yield* insertRun(sql, {
          id: `run:w${index}`,
          threadId: `thread:w${index}`,
          status: "running",
          at: IN_WINDOW,
        });
        yield* insertMessage(sql, {
          id: `m:w${index}`,
          threadId: `thread:w${index}`,
          runId: `run:w${index}`,
          role: "user",
          text: "z".repeat(3_000),
          at: IN_WINDOW,
        });
      }
      const generate: DayReviewGenerate = ({ prompt }) => {
        const first = /"threadId":"(thread:w\d+)"/u.exec(prompt)?.[1] ?? "";
        const finding = {
          kind: "repeated_correction",
          severity: 2,
          machine: "hermes-home",
          threadId: "thread:w0",
          evidence: "z".repeat(20),
          suggestedAction: "Add a rule.",
        };
        return Effect.succeed({ findings: [finding, { ...finding, threadId: first }] });
      };
      const record = yield* computeDayReview(
        baseInput(sql, { generate, chunkChars: 12_000, maxChunks: 20 }),
        null,
      );
      assert.strictEqual(record.status, "completed");
      assert.isAbove(record.calls.length, 1);
      const repeated = record.findings.filter((finding) => finding.kind === "repeated_correction");
      assert.strictEqual(
        new Set(repeated.map((finding) => finding.fingerprint)).size,
        repeated.length,
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("retries a chunk once on the fallback model when the primary fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const generate: DayReviewGenerate = ({ modelSelection, onUsage }) =>
        modelSelection.model === ember.model
          ? Effect.fail(
              new TextGenerationError({ operation: "generateDayReview", detail: "Ember is down." }),
            )
          : Effect.sync(() => {
              onUsage({ inputTokens: 1_200, outputTokens: 80 });
              return { findings: [] };
            });
      const record = yield* computeDayReview(baseInput(sql, { generate }), null);
      assert.deepStrictEqual(
        record.calls.map((call) => [call.model, call.fallback, call.error === null]),
        [
          [ember.model, false, false],
          [flash.model, true, true],
        ],
      );
      assert.strictEqual(record.calls[1]!.inputTokens, 1_200);
      assert.strictEqual(record.status, "completed");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("runs every review call at low reasoning, whatever the dream's level", () => {
    const max = { ...flash, options: [{ id: "variant", value: "max" }] };
    assert.deepStrictEqual(clampDayReviewModel(max).options, [{ id: "variant", value: "low" }]);
    assert.strictEqual(clampDayReviewModel(flash), flash);
    assert.deepStrictEqual(clampDayReviewModel(ember).options, [{ id: "variant", value: "low" }]);
    const opusMax = {
      ...ember,
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "max" }],
    };
    assert.deepStrictEqual(clampDayReviewModel(opusMax).options, [{ id: "effort", value: "low" }]);
  });

  it.effect("keeps only findings that quote their thread, and an empty reply fails the call", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      assert.isTrue(decodeDayReviewOutput({})._tag === "Failure");
      const finding = {
        kind: "repeated_correction",
        severity: 2,
        machine: "hermes-home",
        threadId: "thread:worker",
        suggestedAction: "Write a standing rule.",
      };
      const generate: DayReviewGenerate = () =>
        Effect.succeed({
          findings: [
            { ...finding, evidence: '"Again:   run the suite on instabox"' },
            { ...finding, kind: "other", evidence: "The worker deleted the database." },
            // Too short to prove anything, and a quote stitched across two fields.
            { ...finding, kind: "other", evidence: '" Again "' },
            { ...finding, kind: "standing_rule_broken", evidence: "PR open. Again: run the suite" },
          ],
        });
      const record = yield* computeDayReview(baseInput(sql, { generate }), null);
      const model = record.findings.filter((entry) => entry.source === "model");
      assert.deepStrictEqual(
        model.map((entry) => entry.kind),
        ["repeated_correction"],
      );
      assert.strictEqual(model[0]!.suggestedAction, "Write a standing rule.");
      assert.notInclude(dayReviewSection(record), "Write a standing rule.");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("skips a Claude model while managed hooks are active and records why", () =>
    Effect.gen(function* () {
      let called = 0;
      const generate = withoutClaudeUnderManagedHooks(
        () =>
          Effect.sync(() => {
            called += 1;
            return { findings: [] };
          }),
        (selection) => Effect.succeed(selection.instanceId === "claude"),
        Effect.succeed(true),
      );
      const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" };
      const failed = yield* generate({
        modelSelection: claude,
        prompt: "",
        onUsage: () => {},
      }).pipe(Effect.flip);
      assert.include(failed.detail, "managed hooks");
      yield* generate({ modelSelection: ember, prompt: "", onUsage: () => {} });
      assert.strictEqual(called, 1);
    }),
  );
});

describe("day review stage", () => {
  it.live(
    "stops at its time cap, returns the unavailable note, and the next review reports it",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDay(sql);
        const section = yield* runDayReviewStage(
          baseInput(sql, { generate: () => Effect.never, timeCapMs: 200 }),
        );
        assert.include(section, "Day review unavailable: stopped at");
        const saved = yield* findDayReview(sql, "occ:1");
        assert.strictEqual(saved?.status, "timed_out");
        // Mechanical findings made before the cap survive it.
        assert.isTrue(saved!.findings.some((finding) => finding.kind === "pr_open_unwatched"));
        const next = yield* computeDayReview(
          baseInput(sql, {
            occurrenceId: "occ:2",
            startedAt: "2026-12-11T08:00:00.000Z",
            windowStart: undefined,
          }),
          saved,
        );
        assert.isTrue(
          next.findings.some((finding) => finding.kind === "previous_day_review_failed"),
        );
        assert.strictEqual(next.windowStart, UNTIL);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("keeps the finished chunks as a partial review when the cap stops the rest", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (let index = 0; index < 12; index += 1) {
        yield* insertThread(sql, {
          id: `thread:w${index}`,
          title: `Worker ${index}`,
          updatedAt: IN_WINDOW,
          payload: { createdBy: "user", creationSource: "web" },
        });
        yield* insertRun(sql, {
          id: `run:w${index}`,
          threadId: `thread:w${index}`,
          status: "completed",
          at: IN_WINDOW,
        });
        yield* insertMessage(sql, {
          id: `m:w${index}`,
          threadId: `thread:w${index}`,
          runId: `run:w${index}`,
          role: "user",
          text: "z".repeat(3_000),
          at: IN_WINDOW,
        });
      }
      let calls = 0;
      const generate: DayReviewGenerate = () =>
        Effect.suspend(() => (calls++ === 0 ? Effect.succeed({ findings: [] }) : Effect.never));
      const record = yield* computeDayReview(
        baseInput(sql, { generate, fallback: null, chunkChars: 8_000, timeCapMs: 300 }),
        null,
      );
      assert.strictEqual(record.status, "partial");
      assert.match(
        record.error ?? "",
        /stopped at the .* cap: \d+ of \d+ model calls not finished/u,
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("saves a timed-out record when the whole stage runs out, and keeps its window", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const section = yield* capDayReviewStage(Effect.never, baseInput(sql), 300, 100);
      assert.include(section, "Day review unavailable: stopped at");
      const saved = yield* findDayReview(sql, "occ:1");
      assert.strictEqual(saved?.status, "timed_out");
      // It read nothing, so the next review starts where this one would have.
      const next = yield* computeDayReview(
        baseInput(sql, {
          occurrenceId: "occ:2",
          startedAt: "2026-12-11T08:00:00.000Z",
          windowStart: undefined,
        }),
        saved,
      );
      assert.strictEqual(next.windowStart, SINCE);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("delivers an earlier night's undelivered findings once, with its own", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* ensureDayReviewTable(sql);
      // Night N saved its record, but its RSI delivery failed.
      const nightN = yield* computeDayReview(baseInput(sql), null);
      yield* saveDayReview(sql, nightN);
      const frequency = () =>
        sql<{ readonly frequency: number }>`
          SELECT frequency FROM nuko_rsi_weaknesses WHERE fingerprint = 'day_review:pr_open_unwatched'
        `.pipe(Effect.map((rows) => rows.map((row) => row.frequency)));
      const nextNight = baseInput(sql, {
        occurrenceId: "occ:2",
        startedAt: "2026-12-11T08:00:00.000Z",
        windowStart: SINCE,
      });
      yield* runDayReviewStage(nextNight);
      // Night N's observation and night N+1's own.
      assert.deepStrictEqual(yield* frequency(), [2]);
      yield* runDayReviewStage(nextNight);
      assert.deepStrictEqual(yield* frequency(), [2]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("a timed-out record after a gap keeps the whole window since the last review", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* ensureDayReviewTable(sql);
      const lastReview = "2026-12-07T08:00:00.000Z";
      const earlier = yield* computeDayReview(baseInput(sql, { occurrenceId: "occ:0" }), null);
      yield* saveDayReview(sql, { ...earlier, startedAt: lastReview, status: "completed" });
      yield* capDayReviewStage(Effect.never, baseInput(sql, { windowStart: undefined }), 300, 100);
      const saved = yield* findDayReview(sql, "occ:1");
      assert.strictEqual(saved?.status, "timed_out");
      assert.strictEqual(saved?.windowStart, lastReview);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a late earlier finding never reopens a weakness resolved after it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* ensureDayReviewTable(sql);
      // Night N saved its record, but its RSI delivery failed.
      const nightN = yield* computeDayReview(baseInput(sql), null);
      yield* saveDayReview(sql, nightN);
      // A later night reported the same problem, and the weakness was then resolved.
      const later = yield* saveDayReview(sql, {
        ...nightN,
        occurrenceId: "occ:2",
        finishedAt: "2026-12-11T09:00:00.000Z",
      });
      yield* sendDayReviewToRsi(sql, later);
      const resolvedAt = "2026-12-11T10:00:00.000Z";
      yield* sql`
        UPDATE nuko_rsi_weaknesses SET status = 'resolved', updated_at = ${resolvedAt}
        WHERE fingerprint = 'day_review:pr_open_unwatched'
      `;
      // Tonight's run already saved a record without findings; it delivers night N late.
      yield* saveDayReview(sql, {
        ...nightN,
        occurrenceId: "occ:3",
        startedAt: "2026-12-12T08:00:00.000Z",
        findings: [],
      });
      yield* runDayReviewStage(
        baseInput(sql, { occurrenceId: "occ:3", startedAt: "2026-12-12T08:00:00.000Z" }),
      );
      const rows = yield* sql<{
        readonly frequency: number;
        readonly status: string;
        readonly updated_at: string;
      }>`
        SELECT frequency, status, updated_at FROM nuko_rsi_weaknesses
        WHERE fingerprint = 'day_review:pr_open_unwatched'
      `;
      assert.deepStrictEqual(
        rows.map((row) => ({ ...row })),
        [{ frequency: 2, status: "resolved", updated_at: resolvedAt }],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("replays reuse the saved record and never call the model again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      let calls = 0;
      const generate: DayReviewGenerate = () =>
        Effect.sync(() => {
          calls += 1;
          return { findings: [] };
        });
      const first = yield* runDayReviewStage(baseInput(sql, { generate }));
      const replay = yield* runDayReviewStage(baseInput(sql, { generate }));
      assert.strictEqual(calls, 1);
      assert.strictEqual(replay, first);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("writes nothing but its own record and RSI observations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const counts = () =>
        Effect.gen(function* () {
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          `;
          const out = new Map<string, number>();
          for (const { name } of tables) {
            const rows = yield* sql.unsafe<{ readonly n: number }>(
              `SELECT COUNT(*) AS n FROM "${name}"`,
            );
            out.set(name, rows[0]?.n ?? 0);
          }
          return out;
        });
      const before = yield* counts();
      yield* runDayReviewStage(baseInput(sql));
      const after = yield* counts();
      const changed = [...after]
        .filter(([name, n]) => before.get(name) !== n)
        .map(([name]) => name);
      assert.isTrue(changed.length > 0);
      for (const name of changed) {
        assert.isTrue(name === "nuko_day_reviews" || name.startsWith("nuko_rsi_"), `wrote ${name}`);
      }
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("sends each finding to RSI once per occurrence", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* ensureDayReviewTable(sql);
      const record = yield* computeDayReview(baseInput(sql), null);
      const saved = yield* saveDayReview(sql, record);
      yield* sendDayReviewToRsi(sql, saved);
      yield* sendDayReviewToRsi(sql, saved);
      const frequency = () =>
        sql<{ readonly frequency: number }>`
          SELECT frequency FROM nuko_rsi_weaknesses WHERE fingerprint = 'day_review:pr_open_unwatched'
        `.pipe(Effect.map((rows) => rows.map((row) => row.frequency)));
      assert.deepStrictEqual(yield* frequency(), [1]);
      // The same problem on another night raises the weakness's frequency.
      const nextNight = yield* saveDayReview(sql, { ...saved, occurrenceId: "occ:2" });
      yield* sendDayReviewToRsi(sql, nextNight);
      assert.deepStrictEqual(yield* frequency(), [2]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a replay after a lost delivery sends the saved findings once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* ensureDayReviewTable(sql);
      // The run saved its record, then stopped before RSI heard of it.
      yield* saveDayReview(sql, yield* computeDayReview(baseInput(sql), null));
      const frequency = () =>
        sql<{ readonly frequency: number }>`
          SELECT frequency FROM nuko_rsi_weaknesses WHERE fingerprint = 'day_review:pr_open_unwatched'
        `.pipe(Effect.map((rows) => rows.map((row) => row.frequency)));
      yield* runDayReviewStage(baseInput(sql));
      assert.deepStrictEqual(yield* frequency(), [1]);
      yield* runDayReviewStage(baseInput(sql));
      assert.deepStrictEqual(yield* frequency(), [1]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("never reads a paused box, and never reports one as running from its row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* sql`
        CREATE TABLE nuko_boxes (box_id TEXT, box_name TEXT, caller_thread_id TEXT,
          thread_id TEXT, environment_id TEXT, state TEXT)
      `;
      // A box the finished worker made: paused, though its row still says ready.
      yield* sql`
        INSERT INTO nuko_boxes VALUES ('box:1', 'worker-box', 'thread:worker', 'thread:worker',
          'env:box', 'ready')
      `;
      let listed = 0;
      const record = yield* computeDayReview(
        baseInput(sql, {
          runningBoxes: Effect.succeed(new Set<string>()),
          linked: {
            links: Effect.succeed([
              { environmentId: "env:box", label: "worker-box", status: "reachable" as const },
            ]),
            listThreads: () =>
              Effect.sync(() => {
                listed += 1;
                return { threads: [], nextCursor: null } as never;
              }),
            readThread: () => Effect.die("never read"),
          },
        }),
        null,
      );
      assert.strictEqual(listed, 0);
      assert.include(
        record.notChecked,
        "not checked: threads on worker-box: not reviewed: paused box",
      );
      assert.isFalse(record.findings.some((finding) => finding.kind === "left_running"));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("masks or drops outside fields that hold a secret", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.pullRequests[0].url',
          ${`https://github.com/acme/app/pull/7?token=${SECRET}`})
        WHERE thread_id = 'thread:worker'
      `;
      const prompts: Array<string> = [];
      const record = yield* computeDayReview(
        baseInput(sql, {
          machine: `hermes ${SECRET}`,
          standingRules: `Deploy key: ${SECRET}\nEffort: every new worker starts at high.`,
          generate: ({ prompt }) =>
            Effect.suspend(() => {
              prompts.push(prompt);
              return Effect.fail(
                new TextGenerationError({
                  operation: "generateDayReview",
                  detail: `bad request echoing ${SECRET}`,
                }),
              );
            }),
        }),
        null,
      );
      const saved = JSON.stringify(record);
      assert.notInclude(saved, SECRET);
      assert.include(saved, "[withheld: it held a secret]");
      assert.isAbove(prompts.length, 0);
      for (const prompt of prompts) {
        assert.notInclude(prompt, SECRET);
        assert.notInclude(prompt, "Deploy key");
        assert.include(prompt, "Effort: every new worker starts at high.");
      }
      assert.deepStrictEqual(
        record.machines.map((entry) => entry.machine),
        ["a machine"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("keeps the dream's section within its budget however many findings there are", () => {
    const findings: Array<DayReviewFinding> = Array.from({ length: 500 }, (_, index) => ({
      kind: "unsettled_thread",
      severity: 1,
      machine: "hermes-home",
      threadId: `t${index}`,
      threadTitle: `A long thread title number ${index} ${"word ".repeat(20)}`,
      evidence: "Finished completed but not settled by Nico. ".repeat(6),
      suggestedAction: "Settle it with t3_thread_organize.",
      source: "mechanical",
      fingerprint: `unsettled_thread:hermes-home:t${index}`,
    }));
    const record: DayReviewRecord = {
      occurrenceId: "occ:1",
      taskId: "task:dream",
      botThreadId: "thread:bot",
      windowStart: SINCE,
      windowEnd: UNTIL,
      startedAt: UNTIL,
      finishedAt: UNTIL,
      status: "completed",
      error: null,
      findings,
      calls: [],
      machines: Array.from({ length: 60 }, (_, index) => ({
        machine: `box-${index}-${"x".repeat(20)}`,
        reachable: true,
        threads: 500,
        findings: 0,
      })),
      notChecked: Array.from(
        { length: 30 },
        (_, index) => `not checked: preview tabs on box-${index}: only the running server sees it`,
      ),
    };
    const section = dayReviewSection(record);
    // A long machine list never pushes out the coverage line; both lists say how many are hidden.
    const head = section.split("\n\n")[0]!;
    assert.isAtMost(head.length, 700);
    assert.match(head, /Machines: .* \+\d+ more\./u);
    assert.match(head, /Not checked \(30\): .* \+\d+ more/u);
    assert.isAtMost(section.length, DAY_REVIEW_SECTION_MAX_CHARS);
    assert.include(section, "more.");
    assert.include(section, "ET");
    assert.notInclude(section, "Z to");
  });

  it.effect("a dry run against a read-only database writes nothing", () =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "day-review-ro-"));
      const dbPath = NodePath.join(directory, "statev2.sqlite");
      yield* Effect.gen(function* () {
        yield* seedDay(yield* SqlClient.SqlClient);
      }).pipe(
        Effect.provide(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      const digest = () =>
        NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(dbPath)).digest("hex");
      const before = digest();
      const readOnly = NodeSqliteClient.layer({ filename: dbPath, readonly: true });
      const record = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const result = yield* computeDayReview(baseInput(sql), null);
        // The connection itself refuses writes, so even a mistaken save cannot land.
        const write = yield* ensureDayReviewTable(sql).pipe(
          Effect.andThen(saveDayReview(sql, result)),
          Effect.result,
        );
        assert.strictEqual(write._tag, "Failure");
        return result;
      }).pipe(Effect.provide(readOnly));
      assert.isAbove(record.findings.length, 0);
      assert.strictEqual(digest(), before);
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }),
  );
});
