// oxlint-disable effecttsgo/node-builtin-import -- the read-only test hashes a real database file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeEach, assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestratorMcpThreadListItem,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeLazyProviderTextGeneration } from "@t3tools/provider-core/server/lazyAdapter";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { setNukoOwner } from "../owner.ts";
import { collectLocalThreads, type LinkedReader } from "./collector.ts";
import {
  capDayReviewStage,
  computeDayReview,
  DAY_REVIEW_SECTION_MAX_CHARS,
  type DayReviewInput,
  dayReviewSection,
  dayReviewWeaknessFingerprint,
  runDayReviewStage,
  sendDayReviewToRsi,
} from "./dayReview.ts";
import { mechanicalFindings } from "./findings.ts";
import {
  clampDayReviewModel,
  dayReviewPrompt,
  type DayReviewGenerate,
  findingFingerprint,
  hasDayReviewThreadSignal,
  maskPhones,
  mergeDayReviewFindings,
  planDayReviewChunks,
  runDayReviewModelPass,
  triageDayReviewMachines,
} from "./model.ts";
import { makePrivateThreads } from "./privateThreads.ts";
import { makeDayReviewRunner, withoutClaudeUnderManagedHooks } from "./routine.ts";
import { ensureDayReviewTable, findDayReview, saveDayReview } from "./store.ts";
import { ownerDayKey } from "./time.ts";
import type {
  DayReviewCollection,
  DayReviewFinding,
  DayReviewMachine,
  DayReviewRecord,
  DayReviewThread,
} from "./types.ts";
import { swapBotDecidesOffTheRecord } from "../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const decodeDayReviewOutput = Schema.decodeUnknownResult(TextGenerationOperations.DayReviewOutput);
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
    readonly ordinal?: number;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
  VALUES (${input.id}, ${input.threadId}, ${input.ordinal ?? 1}, 'opencode', ${input.status}, ${input.at},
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
    id: "m:alex",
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

const seedBotThreads = Effect.fn("DayReviewTest.seedBotThreads")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  workers: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly text: string;
  }>,
) {
  for (const worker of workers) {
    yield* insertThread(sql, {
      id: worker.id,
      title: worker.title,
      updatedAt: IN_WINDOW,
      payload: {
        createdBy: "agent",
        creationSource: "mcp",
        groupedUnderThreadId: botThreadId,
      },
    });
    yield* insertRun(sql, {
      id: `run:${worker.id}`,
      threadId: worker.id,
      status: "completed",
      at: IN_WINDOW,
    });
    yield* insertMessage(sql, {
      id: `m:${worker.id}`,
      threadId: worker.id,
      runId: `run:${worker.id}`,
      role: "user",
      text: worker.text,
      at: IN_WINDOW,
    });
  }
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
  machine: "laptop",
  environmentId: null,
  primary: ember,
  fallback: flash,
  generate: () => Effect.succeed({ findings: [] }),
  linked: null,
  standingRules: "Effort: every new worker starts at high. never max.",
  ...overrides,
});

it.effect("sends no model any text of a thread in which the owner said something private", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const MARK = "zebrafish";
    const kept = `keep this private: the ${MARK} plan`;
    const plain = "Tidy the settings page";
    yield* insertThread(sql, {
      id: "thread:bot",
      title: "Nico",
      updatedAt: IN_WINDOW,
      payload: { botConfig: { enabled: true }, lineage: { parentThreadId: null } },
    });
    const spots = ["owner", "off-record", "forgotten", "middle", "removed"] as const;
    for (const spot of spots) {
      const id = `thread:${spot}`;
      const words = {
        "off-record": `off the record: ${MARK}`,
        forgotten: "bring back the lighthouse party page",
      }[spot as string];
      yield* insertThread(sql, {
        id,
        title: `${plain} ${spot}`,
        updatedAt: IN_WINDOW,
        payload: {
          createdBy: "agent",
          creationSource: "mcp",
          groupedUnderThreadId: "thread:bot",
        },
      });
      yield* insertRun(sql, { id: `run:${id}`, threadId: id, status: "completed", at: IN_WINDOW });
      const say = (
        name: string,
        role: "user" | "assistant",
        text: string,
        minute: number,
        runId = `run:${id}`,
      ) =>
        insertMessage(sql, {
          id: `m:${id}:${name}`,
          threadId: id,
          runId,
          role,
          text,
          at: `2026-12-09T20:${String(minute).padStart(2, "0")}:00.000Z`,
        });
      if (spot === "middle") {
        yield* say("quiet", "user", "off the record from here on", 2);
        for (let index = 0; index < 45; index += 1)
          yield* say(`more-${index}`, "user", plain, 3 + index);
      }
      if (spot === "removed") {
        yield* insertRun(sql, {
          id: "run:gone",
          threadId: id,
          status: "rolled_back",
          ordinal: 2,
          at: "2026-12-09T20:30:00.000Z",
        });
        yield* say("gone", "user", `${plain} ${MARK}`, 30, "run:gone");
        yield* say("gone-answer", "assistant", `Done, ${MARK}.`, 31, "run:gone");
      }
      yield* say("brief", "user", plain, 1);
      yield* say("owner", "user", spot === "owner" ? kept : (words ?? plain), 2);
      yield* say("report", "assistant", spot === "removed" ? "Done." : `Done, ${MARK} too.`, 50);
    }
    yield* addMemoryControlRule(
      { botThreadId: ThreadId.make("thread:bot"), mode: "forget", claim: "lighthouse party" },
      sql,
    );
    const prompts: Array<string> = [];
    yield* runDayReviewStage(
      baseInput(sql, {
        botStandingRules: "Always run the tests before a report.",
        generate: ({ prompt }) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return { findings: [] };
          }),
      }),
    );
    assert.isAbove(prompts.length, 1);
    assert.include(prompts.join("\n"), "[withheld: private]");
    for (const word of [MARK, "lighthouse"]) assert.notInclude(prompts.join("\n"), word);
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

const thread = (overrides: Partial<DayReviewThread>): DayReviewThread => ({
  machine: "laptop",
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
  ownerMessages: [],
  isCodexReview: false,
  secretsMasked: false,
  ...overrides,
});

const machine = (overrides: Partial<DayReviewMachine>): DayReviewMachine => ({
  machine: "laptop",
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
      const threads = yield* collectLocalThreads(
        sql,
        { machine: "laptop", environmentId: null, windowStart: SINCE, windowEnd: UNTIL },
        yield* makePrivateThreads(sql, SINCE),
      );
      assert.deepStrictEqual(
        threads.map((entry) => entry.threadId),
        ["thread:worker"],
      );
      const [worker] = threads;
      assert.notInclude(worker!.brief, SECRET);
      assert.isTrue(worker!.secretsMasked);
      assert.include(worker!.finalReport, "PR open");
      assert.deepStrictEqual(worker!.ownerMessages, [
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
        machine({ machine: "laptop", reachable: false, error: "no answer" }),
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
    const machines = ["box-1", "laptop", "box-2", "box-3"].map((name) =>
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
          machine: "laptop",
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

  it("keeps quoted personal data out of finding fingerprints", () => {
    const fingerprint = findingFingerprint(
      "repeated_correction",
      "laptop",
      "thread:a",
      "Call me at +1 305 555 0101 or jo@example.com",
    );
    assert.notInclude(fingerprint, "555");
    assert.notInclude(fingerprint, "example.com");
  });

  it("treats a correction with or without final punctuation as the same finding", () => {
    const fingerprint = (threadId: string, evidence: string) =>
      findingFingerprint("repeated_correction", "laptop", threadId, evidence);
    const base = "Again: run the suite on instabox, not here";
    assert.strictEqual(fingerprint("thread:a", base), fingerprint("thread:a", `${base}.`));
    assert.strictEqual(fingerprint("thread:a", base), fingerprint("thread:a", `"${base}..."`));
    assert.strictEqual(fingerprint("thread:a", base), fingerprint("thread:a", `${base}…`));
    assert.strictEqual(
      fingerprint("thread:a", "别在本地跑测试"),
      fingerprint("thread:a", "别在本地跑测试。"),
    );
    assert.notStrictEqual(
      fingerprint("thread:a", "keep a > b"),
      fingerprint("thread:a", "keep a < b"),
    );
    const finding = (threadId: string, evidence: string): DayReviewFinding => ({
      kind: "repeated_correction",
      severity: 2,
      machine: "laptop",
      threadId,
      threadTitle: threadId,
      evidence,
      suggestedAction: "Follow the standing rule.",
      source: "model",
      fingerprint: fingerprint(threadId, evidence),
    });
    const merged = mergeDayReviewFindings([
      finding("thread:a", `${base}.`),
      finding("thread:b", `${base}…`),
    ]);
    assert.strictEqual(merged.length, 1);
  });

  it.effect("merges the same correction from different threads and counts it once in RSI", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* ensureDayReviewTable(sql);
      const finding = (
        kind: string,
        severity: 1 | 2 | 3,
        threadId: string,
        threadTitle: string,
        evidence: string,
        fingerprint: string,
      ): DayReviewFinding => ({
        kind,
        severity,
        machine: "laptop",
        threadId,
        threadTitle,
        evidence,
        suggestedAction: "Follow the standing rule.",
        source: "model",
        fingerprint,
      });
      const merged = mergeDayReviewFindings([
        finding(
          "repeated_correction",
          1,
          "thread:worker",
          "Fix the login flow",
          "Again: run the suite on instabox, not here.",
          "repeated_correction:laptop:thread:worker",
        ),
        finding(
          "repeated_correction",
          3,
          "thread:dream",
          "Nightly dream",
          '"again:   run the suite on instabox, not here."',
          "repeated_correction:laptop:thread:dream",
        ),
        finding(
          "rule_broken",
          1,
          "thread:worker",
          "Fix the login flow",
          "Merged the PR without a Codex review.",
          "rule_broken:laptop:thread:worker",
        ),
        finding(
          "rule_broken",
          2,
          "thread:dream",
          "Nightly dream",
          "Merged the PR without a Codex review.",
          "rule_broken:laptop:thread:dream",
        ),
      ]);
      const repeated = merged.filter((entry) => entry.kind === "repeated_correction");
      assert.strictEqual(repeated.length, 1);
      assert.strictEqual(repeated[0]!.severity, 3);
      assert.include(repeated[0]!.threadTitle ?? "", "Fix the login flow");
      assert.include(repeated[0]!.threadTitle ?? "", "Nightly dream");
      assert.deepInclude([...(repeated[0]!.threadIds ?? [])], "thread:worker");
      assert.deepInclude([...(repeated[0]!.threadIds ?? [])], "thread:dream");
      const ruleBroken = merged.filter((entry) => entry.kind === "rule_broken");
      assert.strictEqual(ruleBroken.length, 1);
      assert.strictEqual(ruleBroken[0]!.severity, 2);
      assert.include(ruleBroken[0]!.threadTitle ?? "", "Fix the login flow");
      assert.include(ruleBroken[0]!.threadTitle ?? "", "Nightly dream");
      const record: DayReviewRecord = {
        occurrenceId: "occ:same-correction",
        taskId: "task:dream",
        botThreadId: "thread:bot",
        windowStart: SINCE,
        windowEnd: UNTIL,
        startedAt: UNTIL,
        finishedAt: UNTIL,
        status: "completed",
        error: null,
        findings: repeated,
        calls: [],
        machines: [],
        notChecked: [],
      };
      yield* saveDayReview(sql, record);
      yield* sendDayReviewToRsi(sql, record);
      const rows = yield* sql<{ readonly frequency: number }>`
        SELECT frequency FROM nuko_rsi_weaknesses
        WHERE bot_thread_id = 'thread:bot'
          AND fingerprint = ${dayReviewWeaknessFingerprint(repeated[0]!)}
      `;
      assert.deepStrictEqual(
        rows.map((row) => row.frequency),
        [1],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("merges repeated corrections only when normalized quotes match", () => {
    const finding = (threadId: string, evidence: string): DayReviewFinding => ({
      kind: "repeated_correction",
      severity: 2,
      machine: "laptop",
      threadId,
      threadTitle: `Thread ${threadId}`,
      evidence,
      suggestedAction: "Follow the correction.",
      source: "model",
      fingerprint: `repeated_correction:laptop:${threadId}`,
    });
    const merged = mergeDayReviewFindings([
      finding("thread:a", "Always deploy to staging first."),
      finding("thread:b", "Always deploy to production first."),
      finding("thread:c", "Never deploy to staging first."),
      finding("thread:d", '"always deploy to staging first."'),
    ]);
    const repeated = merged.filter((entry) => entry.kind === "repeated_correction");
    assert.strictEqual(repeated.length, 3);
    const staging = repeated.find((entry) =>
      (entry.threadIds ?? []).some((id) => id === "thread:a"),
    );
    assert.isDefined(staging);
    assert.deepStrictEqual([...(staging?.threadIds ?? [])].toSorted(), ["thread:a", "thread:d"]);
    assert.isDefined(
      repeated.find(
        (entry) =>
          entry.threadId === "thread:b" || (entry.threadIds ?? []).some((id) => id === "thread:b"),
      ),
    );
    assert.isDefined(
      repeated.find(
        (entry) =>
          entry.threadId === "thread:c" || (entry.threadIds ?? []).some((id) => id === "thread:c"),
      ),
    );
  });

  it("keeps operator characters and Chinese correction text distinct when merging", () => {
    const finding = (threadId: string, evidence: string): DayReviewFinding => ({
      kind: "repeated_correction",
      severity: 2,
      machine: "laptop",
      threadId,
      threadTitle: `Thread ${threadId}`,
      evidence,
      suggestedAction: "Follow the correction.",
      source: "model",
      fingerprint: `repeated_correction:laptop:${threadId}`,
    });
    const merged = mergeDayReviewFindings([
      finding("thread:gt", "Only alert when latency is > 500 ms"),
      finding("thread:lt", "Only alert when latency is < 500 ms"),
      finding("thread:zh-a", "只在延迟超过 500 毫秒时告警"),
      finding("thread:zh-b", '"只在延迟超过 500 毫秒时告警"'),
    ]);
    const repeated = merged.filter((entry) => entry.kind === "repeated_correction");
    assert.strictEqual(repeated.length, 3);
    assert.isDefined(
      repeated.find(
        (entry) =>
          entry.threadId === "thread:gt" ||
          (entry.threadIds ?? []).some((id) => id === "thread:gt"),
      ),
    );
    assert.isDefined(
      repeated.find(
        (entry) =>
          entry.threadId === "thread:lt" ||
          (entry.threadIds ?? []).some((id) => id === "thread:lt"),
      ),
    );
    const chinese = repeated.find(
      (entry) =>
        entry.threadId === "thread:zh-a" ||
        (entry.threadIds ?? []).some((id) => id === "thread:zh-a"),
    );
    assert.deepStrictEqual([...(chinese?.threadIds ?? [chinese?.threadId])].toSorted(), [
      "thread:zh-a",
      "thread:zh-b",
    ]);
  });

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

  it.effect("starts a queued primary call before retrying a failed chunk", () =>
    Effect.gen(function* () {
      const local = machine({ threads: [thread({ threadId: "primary-first" })] });
      const remote = machine({
        machine: "remote",
        threads: [thread({ threadId: "primary-queued", machine: "remote" })],
      });
      const machines = [local, remote];
      const attempts: Array<[number, boolean]> = [];
      const error = new TextGenerationError({
        operation: "generateDayReview",
        detail: "Model timeout.",
      });
      yield* runDayReviewModelPass({
        plan: planDayReviewChunks(machines, {
          maxChunks: 2,
          chunkChars: 8_000,
          standingRules: "",
          windowStart: SINCE,
          windowEnd: UNTIL,
        }),
        machines,
        standingRules: "",
        windowStart: SINCE,
        windowEnd: UNTIL,
        primary: ember,
        fallback: flash,
        concurrency: 1,
        generate: ({ modelSelection, prompt }) =>
          modelSelection === flash || prompt.includes("primary-queued")
            ? Effect.succeed({ findings: [] })
            : Effect.yieldNow.pipe(Effect.andThen(Effect.fail(error))),
        onCall: (call) => void attempts.push([call.chunk, call.fallback]),
      });
      assert.deepStrictEqual(attempts, [
        [0, false],
        [1, false],
        [0, true],
      ]);
    }),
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
        machine: "laptop",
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
        () => Effect.succeed(true),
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

const peerThread: OrchestratorMcpThreadListItem = {
  threadId: ThreadId.make("thread:remote"),
  projectId: ProjectId.make("project:remote"),
  title: "Remote work",
  createdBy: "user",
  creationSource: "web",
  status: "idle",
  latestRunId: null,
  providerInstanceId: ember.instanceId,
  model: ember.model,
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  parentThreadId: null,
  relationshipToParent: null,
  itemCount: 1,
  createdAt: IN_WINDOW,
  updatedAt: IN_WINDOW,
};

const peerItem = (id: string, text: string, textTruncated = false) => ({
  position: 0,
  visibility: "local" as const,
  sourceThreadId: peerThread.threadId,
  itemId: TurnItemId.make(id),
  runId: null,
  messageId: null,
  createdBy: "agent" as const,
  creationSource: "server" as const,
  type: "assistant_message" as const,
  status: "completed" as const,
  title: null,
  text,
  textTruncated,
  updatedAt: IN_WINDOW,
});

const peerPage = (
  items: OrchestratorMcpThreadReadResult["items"],
  earlierPosition: number | null = null,
) => ({
  thread: {
    ...peerThread,
    activeRunId: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    runCount: 0,
    pendingRequestCount: 0,
    archived: false,
  },
  recentRuns: [],
  items,
  nextPosition: null,
  hasMore: false,
  earlierPosition,
});

const linkedTo = (readThread: LinkedReader["readThread"], label = "Peer"): LinkedReader => ({
  links: Effect.succeed([{ environmentId: "peer", label, status: "reachable" }]),
  listThreads: (_environmentId, _cursor, archived) =>
    Effect.succeed({
      currentThreadId: null,
      projectId: null,
      threads: archived ? [] : [peerThread],
      nextCursor: null,
      total: archived ? 0 : 1,
    }),
  readThread,
  readChat: () => Effect.die("no Bot chat here"),
});

const layerServerTextGeneration = (instance: ProviderInstance) =>
  TextGeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...empty,
              listInstances: Effect.succeed([instance]),
              getInstance: (id) =>
                Effect.succeed(id === instance.instanceId ? instance : undefined),
            }),
          ),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        TextGenerators.layer,
        Layer.succeed(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          {} as SourceControlProviderRegistry.SourceControlProviderRegistry["Service"],
        ),
        ProviderInstallationGate.layer,
      ),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected http request")),
      ),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeCryptoLayer.layer),
  );

describe("day review stage", () => {
  it.effect("runs a real nightly step through the server's text generation to a saved review", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const requests: Array<string> = [];
      const runner: TextGenerationOperations.Runner = (request) => {
        requests.push(request.operation);
        request.onUsage?.({ inputTokens: 1_200, outputTokens: 80 });
        return TextGenerationOperations.decodeJsonReply(request, "Test", '{"findings":[]}');
      };
      const textGeneration = yield* makeLazyProviderTextGeneration({
        driver: ProviderDriverKind.make("opencode"),
        nukoIsolation: "isolatedJson",
        load: Effect.sync(() =>
          TextGenerationOperations.fromRunner("Test", runner, { isolatedJson: true }),
        ),
      });
      const instance = {
        instanceId: ember.instanceId,
        enabled: true,
        textGeneration,
      } as ProviderInstance;
      const runReview = yield* makeDayReviewRunner.pipe(
        Effect.provide(layerServerTextGeneration(instance)),
      );
      const section = yield* runReview({
        sql,
        botThreadId: ThreadId.make("thread:bot"),
        botProviderInstanceId: ember.instanceId,
        taskId: "task:dream",
        occurrenceId: "occ:1",
        startedAt: UNTIL,
        primary: ember,
        fallback: null,
        isClaude: () => Effect.succeed(false),
        managedHooks: () => Effect.succeed(false),
      });
      assert.notInclude(section, "unavailable");
      const saved = yield* findDayReview(sql, "occ:1");
      assert.deepStrictEqual(
        saved?.calls.map(({ error, inputTokens }) => [error, inputTokens]),
        requests.map(() => [null, 1_200]),
      );
      assert.include(requests, "generateDayReview");
    }).pipe(Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer))),
  );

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
      const section = yield* capDayReviewStage(() => Effect.never, baseInput(sql), 300, 100);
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

  it.effect("saves completed work when setup consumes the compute budget", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const input = baseInput(sql, { generate: () => Effect.never });
      const fiber = yield* capDayReviewStage(
        (startedMs) =>
          Effect.sleep("40 seconds").pipe(
            Effect.andThen(runDayReviewStage({ ...input, computeDeadlineMs: startedMs + 270_000 })),
          ),
        input,
        300_000,
        5_000,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(fiber);
      const saved = yield* findDayReview(sql, "occ:1");
      assert.strictEqual(saved?.status, "timed_out");
      assert.strictEqual(saved?.machines[0]?.threads, 1);
      assert.isTrue(saved!.findings.some((finding) => finding.kind === "pr_open_unwatched"));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("keeps completed peer reads and shows the gap when a detail read stalls", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const report = "The peer report arrived before the deadline.";
      const peerLabel = `Peer ${"x".repeat(74)}`;
      const prompts: string[] = [];
      const input = baseInput(sql, {
        generate: ({ prompt }) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return { findings: [] };
          }),
        linked: linkedTo(
          (_environmentId, _threadId, from) =>
            from === "start"
              ? Effect.never
              : Effect.succeed(peerPage([peerItem("item:peer-report", report)])),
          peerLabel,
        ),
      });
      const fiber = yield* computeDayReview(input, null).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 minutes");
      const record = yield* Fiber.join(fiber);
      assert.strictEqual(record.machines.find((entry) => entry.machine === peerLabel)?.threads, 1);
      assert.isTrue(prompts.some((prompt) => prompt.includes(report)));
      assert.include(
        dayReviewSection(record),
        "1 of the thread reads hit the linked collection cap",
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each([
    { gap: "messages between its two pages", start: ["item:1", false], end: ["item:90", 40] },
    { gap: "the end of a long message", start: ["item:1", true], end: ["item:1", null] },
  ] as const)("sends no model a linked thread that was read without $gap", ({ start, end }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      const prompts: Array<string> = [];
      const record = yield* computeDayReview(
        baseInput(sql, {
          generate: ({ prompt }) =>
            Effect.sync(() => {
              prompts.push(prompt);
              return { findings: [] };
            }),
          linked: linkedTo((_environmentId, _threadId, from) =>
            Effect.succeed(
              from === "start"
                ? peerPage([peerItem(start[0], "The zebrafish brief.", start[1])])
                : peerPage([peerItem(end[0], "The zebrafish report.")], end[1]),
            ),
          ),
        }),
        null,
      );
      assert.strictEqual(record.machines.find(({ machine }) => machine === "Peer")?.threads, 1);
      assert.isNotEmpty(prompts);
      for (const text of ["zebrafish", peerThread.title])
        assert.notInclude(prompts.join("\n"), text);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  const promptsWith = (linked: LinkedReader) =>
    Effect.gen(function* () {
      yield* seedDay(yield* SqlClient.SqlClient);
      const prompts: Array<string> = [];
      yield* computeDayReview(
        baseInput(yield* SqlClient.SqlClient, {
          generate: ({ prompt }) =>
            Effect.sync(() => {
              prompts.push(prompt);
              return { findings: [] };
            }),
          linked,
        }),
        null,
      );
      assert.isNotEmpty(prompts);
      return prompts.join("\n");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));

  it.effect("hides a thread an older machine read only forward, and shows an empty one", () =>
    Effect.gen(function* () {
      const { earlierPosition: _, ...firstPage } = peerPage([
        peerItem("item:1", "The zebrafish brief."),
      ]);
      const partly = yield* promptsWith(
        linkedTo(() => Effect.succeed({ ...firstPage, hasMore: true })),
      );
      assert.notInclude(partly, "zebrafish");
      assert.notInclude(partly, peerThread.title);

      const empty = yield* promptsWith(linkedTo(() => Effect.succeed({ ...firstPage, items: [] })));
      assert.include(empty, peerThread.title);
    }),
  );

  const botChat = ThreadId.make("thread:linked-bot");
  const ownerSaid = (text: string, updatedAt = IN_WINDOW) => ({
    ...peerItem("item:owner", text),
    updatedAt,
    type: "user_message" as const,
    createdBy: "user" as const,
    creationSource: "web" as const,
  });
  const briefed = peerPage([
    {
      ...peerItem("item:brief", "Book the zebrafish tank for Mira on Friday."),
      type: "user_message" as const,
    },
    peerItem("item:report", "The tank is booked."),
  ]);
  const linkedBot = (
    readChat: LinkedReader["readChat"],
    where: "active" | "archived" | "archive unread" = "active",
  ): LinkedReader => ({
    ...linkedTo(() => Effect.succeed(briefed)),
    listThreads: (_environmentId, cursor, archived = false) => {
      const bot = { ...peerThread, threadId: botChat, title: "Scout", nukoBot: true };
      const page = (threads: ReadonlyArray<OrchestratorMcpThreadListItem>, next: number | null) =>
        Effect.succeed({
          currentThreadId: null,
          projectId: null,
          threads,
          nextCursor: next,
          total: threads.length,
        });
      if (!archived) return page(where === "active" ? [peerThread, bot] : [peerThread], null);
      if (where === "active") return page([], null);
      if (cursor === 0) return page([{ ...peerThread, updatedAt: UNTIL }], 1);
      return where === "archived"
        ? page([bot], null)
        : Effect.fail({ message: "the peer went away" });
    },
    readChat,
  });

  it.effect.each([
    { chat: "holds the private words on an older page", shown: false },
    { chat: "holds a private turn that the brief rewords", shown: false },
    { chat: "holds a private turn from days ago, still running", shown: false },
    { chat: "holds a private turn from days ago, resumed twice, still running", shown: false },
    { chat: "holds a private turn that ended days ago", shown: true },
    { chat: "is on the second page of the archive", shown: false },
    { chat: "may be in an archive that cannot be read", shown: false },
    { chat: "cannot be read", shown: false },
    { chat: "stops before its older page", shown: false },
    { chat: "holds the private words from three weeks ago", shown: true },
    { chat: "holds nothing private", shown: true },
  ] as const)(
    "a linked worker's thread, when its Bot's chat $chat: shown $shown",
    ({ chat, shown }) =>
      Effect.gen(function* () {
        const prompts = yield* promptsWith(
          linkedBot(
            (_environmentId, threadId, before) => {
              assert.strictEqual(threadId, botChat);
              if (
                chat === "cannot be read" ||
                (chat === "stops before its older page" && before === 40)
              )
                return Effect.fail({ message: "the peer went away" });
              if (chat.startsWith("holds a private turn ") && !chat.endsWith("rewords")) {
                const runId = RunId.make("run:private");
                const said = ownerSaid(
                  "Keep this private: Mira needs the aquarium.",
                  "2026-12-07T09:00:00.000Z",
                );
                const running = chat.endsWith("running");
                const resumed = chat.includes("resumed");
                const runs = resumed
                  ? ["run:private", "run:resumed", "run:again"]
                  : ["run:private"];
                return Effect.succeed({
                  ...peerPage([{ ...said, runId }]),
                  recentRuns: runs.map((id, index) => {
                    const open = running && index === runs.length - 1;
                    return {
                      runId: RunId.make(id),
                      ...(index === 0 ? {} : { nukoContinuesRunId: RunId.make(runs[index - 1]!) }),
                      ordinal: index + 1,
                      status: open ? ("running" as const) : ("completed" as const),
                      providerInstanceId: ember.instanceId,
                      model: ember.model,
                      requestedAt: said.updatedAt,
                      startedAt: said.updatedAt,
                      completedAt: open ? null : "2026-12-07T09:05:00.000Z",
                    };
                  }),
                });
              }
              if (before === undefined) return Effect.succeed(peerPage([ownerSaid("Thanks!")], 40));
              return Effect.succeed(
                peerPage([
                  chat === "holds nothing private"
                    ? ownerSaid("What is on for today?")
                    : chat === "holds a private turn that the brief rewords"
                      ? ownerSaid("Keep this private: Mira needs the aquarium.")
                      : ownerSaid(
                          "Keep this private: book the zebrafish tank for Mira on Friday.",
                          chat === "holds the private words from three weeks ago"
                            ? "2026-11-18T12:00:00.000Z"
                            : "2026-12-06T12:00:00.000Z",
                        ),
                ]),
              );
            },
            chat === "is on the second page of the archive"
              ? "archived"
              : chat === "may be in an archive that cannot be read"
                ? "archive unread"
                : "active",
          ),
        );
        assert.strictEqual(prompts.includes("zebrafish"), shown);
        assert.notInclude(prompts, "Keep this private");
      }),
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
          SELECT frequency FROM nuko_rsi_weaknesses WHERE fingerprint = 'day_review:pr_open_unwatched:acme-app'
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
      yield* capDayReviewStage(
        () => Effect.never,
        baseInput(sql, { windowStart: undefined }),
        300,
        100,
      );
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
        WHERE fingerprint = 'day_review:pr_open_unwatched:acme-app'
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
        WHERE fingerprint = 'day_review:pr_open_unwatched:acme-app'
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

  it.effect(
    "runs one review per machine per night and each Bot's dream reuses it and gets its own RSI",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDay(sql);
        let calls = 0;
        const generate: DayReviewGenerate = () =>
          Effect.sync(() => {
            calls += 1;
            return { findings: [] };
          });
        const firstInput = baseInput(sql, {
          occurrenceId: "occ:bot-a",
          taskId: "task:bot-a",
          botThreadId: "thread:bot-a",
          generate,
        });
        const secondInput = baseInput(sql, {
          occurrenceId: "occ:bot-b",
          taskId: "task:bot-b",
          botThreadId: "thread:bot-b",
          generate,
        });
        const firstSection = yield* runDayReviewStage(firstInput);
        const callsAfterFirst = calls;
        assert.isAbove(callsAfterFirst, 0);
        const secondSection = yield* runDayReviewStage(secondInput);
        assert.strictEqual(calls, callsAfterFirst);
        assert.strictEqual(secondSection, firstSection);
        const rows = yield* sql<{ readonly bot_thread_id: string; readonly frequency: number }>`
          SELECT bot_thread_id, frequency FROM nuko_rsi_weaknesses
          WHERE fingerprint = 'day_review:pr_open_unwatched:acme-app'
          ORDER BY bot_thread_id ASC
        `;
        assert.deepStrictEqual(
          rows.map((row) => ({ ...row })),
          [
            { bot_thread_id: "thread:bot-a", frequency: 1 },
            { bot_thread_id: "thread:bot-b", frequency: 1 },
          ],
        );
        yield* insertThread(sql, {
          id: "thread:next-night",
          title: "Next night work",
          updatedAt: "2026-12-11T07:00:00.000Z",
          payload: { createdBy: "user", creationSource: "web" },
        });
        yield* insertRun(sql, {
          id: "run:next-night",
          threadId: "thread:next-night",
          status: "completed",
          at: "2026-12-11T07:00:00.000Z",
        });
        const nextNight = yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:bot-a-next",
            taskId: "task:bot-a",
            botThreadId: "thread:bot-a",
            startedAt: "2026-12-11T08:00:00.000Z",
            windowStart: undefined,
            generate,
          }),
        );
        assert.notStrictEqual(nextNight, firstSection);
        assert.strictEqual(calls, callsAfterFirst + 1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live(
    "recomputes a night after a failed or timed-out review instead of reusing it all night",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDay(sql);
        let calls = 0;
        const generate: DayReviewGenerate = () =>
          Effect.sync(() => {
            calls += 1;
            return { findings: [] };
          });
        const failed = yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:failed-a",
            taskId: "task:failed-a",
            botThreadId: "thread:failed-a",
            generate: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateDayReview",
                  detail: "provider timed out",
                }),
              ),
          }),
        );
        assert.include(failed, "Day review unavailable:");
        const recomputed = yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:failed-b",
            taskId: "task:failed-b",
            botThreadId: "thread:failed-b",
            generate,
          }),
        );
        assert.strictEqual(calls, 1);
        assert.notInclude(recomputed, "Day review unavailable:");
        assert.strictEqual((yield* findDayReview(sql, "occ:failed-b"))?.status, "completed");

        const secondNight = "2026-12-11T08:00:00.000Z";
        yield* insertThread(sql, {
          id: "thread:second-night",
          title: "Second night work",
          updatedAt: "2026-12-11T07:00:00.000Z",
          payload: { createdBy: "user", creationSource: "web" },
        });
        yield* insertRun(sql, {
          id: "run:second-night",
          threadId: "thread:second-night",
          status: "completed",
          at: "2026-12-11T07:00:00.000Z",
        });
        const timedOut = yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:timed-a",
            taskId: "task:timed-a",
            botThreadId: "thread:timed-a",
            startedAt: secondNight,
            windowStart: UNTIL,
            generate: () => Effect.never,
            timeCapMs: 100,
          }),
        );
        assert.include(timedOut, "Day review unavailable:");
        assert.strictEqual((yield* findDayReview(sql, "occ:timed-a"))?.status, "timed_out");
        const recomputedTimedOut = yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:timed-b",
            taskId: "task:timed-b",
            botThreadId: "thread:timed-b",
            startedAt: secondNight,
            windowStart: UNTIL,
            generate,
          }),
        );
        assert.strictEqual(calls, 2);
        assert.notInclude(recomputedTimedOut, "Day review unavailable:");
        assert.strictEqual((yield* findDayReview(sql, "occ:timed-b"))?.status, "completed");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "judges each Bot's preferences only in its own call on its own threads and keeps those findings with that Bot",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDay(sql);
        yield* insertThread(sql, {
          id: "thread:bot-a",
          title: "Alpha",
          updatedAt: "2026-12-01T00:00:00.000Z",
          payload: { botConfig: {}, lineage: { parentThreadId: null } },
        });
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.groupedUnderThreadId', 'thread:bot-a')
          WHERE thread_id = 'thread:worker'
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = ${JSON.stringify({
            modelSelection: {
              instanceId: "claude",
              model: "claude-opus-5-5",
              options: [{ id: "effort", value: "max" }],
            },
          })}
          WHERE run_id = 'run:worker'
        `;
        yield* insertThread(sql, {
          id: "thread:person",
          title: "Owner's own thread",
          updatedAt: IN_WINDOW,
          payload: { createdBy: "user", creationSource: "web" },
        });
        yield* insertRun(sql, {
          id: "run:person",
          threadId: "thread:person",
          status: "completed",
          at: IN_WINDOW,
        });
        const sharedRules = "Shared owner rule: keep staging deploys at noon.";
        const preferenceA = "Alpha preference: never use max effort; suites run only on instabox.";
        const preferenceB = "Beta preference: write every report in Spanish.";
        const privateQuote = "Again: run the suite on instabox, not here.";
        const sharedQuote = "Done at 2026-12-09T20:10:00Z, PR open.";
        const prompts: Array<string> = [];
        const generate: DayReviewGenerate = ({ prompt }) =>
          Effect.sync(() => {
            prompts.push(prompt);
            const own = prompt.includes(preferenceA);
            return {
              findings: [
                {
                  kind: own ? "standing_rule_broken" : "other",
                  severity: own ? 3 : 2,
                  machine: "laptop",
                  threadId: "thread:worker",
                  evidence: own ? privateQuote : sharedQuote,
                  suggestedAction: own ? "Run suites on instabox." : "Check the report.",
                },
              ],
            };
          });
        const runBot = (bot: "a" | "b", preferences: string) =>
          runDayReviewStage(
            baseInput(sql, {
              occurrenceId: `occ:private-${bot}`,
              taskId: `task:private-${bot}`,
              botThreadId: `thread:bot-${bot}`,
              standingRules: sharedRules,
              botStandingRules: preferences,
              generate,
            }),
          );
        const sectionB = yield* runBot("b", preferenceB);
        const sharedPrompts = [...prompts];
        assert.isAbove(sharedPrompts.length, 0);
        for (const prompt of sharedPrompts) {
          assert.include(prompt, sharedRules);
          assert.include(prompt, "thread:person");
          assert.notInclude(prompt, preferenceA);
          assert.notInclude(prompt, preferenceB);
        }
        const sectionA = yield* runBot("a", preferenceA);
        const ownPrompts = prompts.slice(sharedPrompts.length);
        assert.strictEqual(ownPrompts.length, 1);
        assert.include(ownPrompts[0]!, preferenceA);
        assert.include(ownPrompts[0]!, '"threadId":"thread:worker"');
        assert.notInclude(ownPrompts[0]!, "thread:person");
        assert.notInclude(ownPrompts[0]!, sharedRules);
        assert.notInclude(ownPrompts[0]!, preferenceB);
        const recordA = yield* findDayReview(sql, "occ:private-a");
        const recordB = yield* findDayReview(sql, "occ:private-b");
        const shared = yield* findDayReview(sql, `day-review-night:${ownerDayKey(UNTIL)}`);
        const privateKinds = new Set(["standing_rule_broken", "wrong_model_or_effort"]);
        for (const record of [recordB!, shared!]) {
          assert.isFalse(record.findings.some((finding) => privateKinds.has(finding.kind)));
          assert.isFalse(record.findings.some((finding) => finding.evidence === privateQuote));
          assert.isTrue(record.findings.some((finding) => finding.evidence === sharedQuote));
        }
        assert.notInclude(sectionB, privateQuote);
        assert.notInclude(sectionB, "model or effort against the rules");
        assert.include(sectionB, sharedQuote);
        assert.include(sectionA, privateQuote);
        assert.include(sectionA, "model or effort against the rules");
        assert.include(sectionA, sharedQuote);
        const kindsA = new Set(recordA!.findings.map((finding) => finding.kind));
        for (const kind of ["other", "standing_rule_broken", "wrong_model_or_effort"]) {
          assert.isTrue(kindsA.has(kind), kind);
        }
        const rows = yield* sql<{
          readonly bot_thread_id: string;
          readonly title: string;
          readonly evidence: string;
        }>`
          SELECT bot_thread_id, title, evidence FROM nuko_rsi_weaknesses
        `;
        const rowsFor = (bot: string) => rows.filter((row) => row.bot_thread_id === bot);
        assert.isFalse(
          rowsFor("thread:bot-b").some(
            (row) =>
              row.evidence.includes(privateQuote) ||
              row.title.includes("standing rule broken") ||
              row.title.includes("model or effort"),
          ),
        );
        assert.isTrue(rowsFor("thread:bot-b").some((row) => row.evidence.includes(sharedQuote)));
        assert.isTrue(rowsFor("thread:bot-a").some((row) => row.evidence.includes(privateQuote)));
        assert.isTrue(rowsFor("thread:bot-a").some((row) => row.evidence.includes(sharedQuote)));
        assert.isFalse(rows.some((row) => row.bot_thread_id === ""));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "reviews a Bot's preferences from its own last review when it reuses the shared night",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureDayReviewTable(sql);
        yield* insertThread(sql, {
          id: "thread:bot-a",
          title: "Alpha",
          updatedAt: "2026-12-01T00:00:00.000Z",
          payload: { botConfig: {}, lineage: { parentThreadId: null } },
        });
        yield* seedBotThreads(sql, "thread:bot-a", [
          { id: "thread:missed-night", title: "Missed night worker", text: "ran on max effort" },
        ]);
        const empty = {
          error: null,
          findings: [],
          calls: [],
          machines: [],
          notChecked: [],
        } as const;
        yield* saveDayReview(sql, {
          ...empty,
          occurrenceId: "occ:own-window-previous",
          taskId: "task:own-window",
          botThreadId: "thread:bot-a",
          windowStart: "2026-12-08T08:00:00.000Z",
          windowEnd: SINCE,
          startedAt: SINCE,
          finishedAt: SINCE,
          status: "completed",
        });
        yield* saveDayReview(sql, {
          ...empty,
          occurrenceId: `day-review-night:${ownerDayKey(UNTIL)}`,
          taskId: "",
          botThreadId: "",
          windowStart: "2026-12-09T23:00:00.000Z",
          windowEnd: UNTIL,
          startedAt: UNTIL,
          finishedAt: UNTIL,
          status: "completed",
        });
        const preference = "Alpha preference: never use max effort.";
        const prompts: Array<string> = [];
        yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:own-window",
            taskId: "task:own-window",
            botThreadId: "thread:bot-a",
            windowStart: undefined,
            botStandingRules: preference,
            generate: ({ prompt }) =>
              Effect.sync(() => {
                prompts.push(prompt);
                return { findings: [] };
              }),
          }),
        );
        assert.strictEqual(prompts.length, 1);
        assert.include(prompts[0]!, preference);
        assert.include(prompts[0]!, "thread:missed-night");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "keeps shared and private findings of the same kind on the same thread in the record and RSI",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDay(sql);
        yield* insertThread(sql, {
          id: "thread:bot-a",
          title: "Alpha",
          updatedAt: "2026-12-01T00:00:00.000Z",
          payload: { botConfig: {}, lineage: { parentThreadId: null } },
        });
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.groupedUnderThreadId', 'thread:bot-a')
          WHERE thread_id = 'thread:worker'
        `;
        const sharedRules = "Shared owner rule: keep staging deploys at noon.";
        const preference = "Alpha preference: never use max effort; suites run only on instabox.";
        const sharedQuote = "Done at 2026-12-09T20:10:00Z, PR open.";
        const privateQuote = "Again: run the suite on instabox, not here.";
        const finding = (evidence: string, severity: 2 | 3) => ({
          kind: "standing_rule_broken",
          severity,
          machine: "laptop",
          threadId: "thread:worker",
          evidence,
          suggestedAction: "Follow the rule.",
        });
        const generate: DayReviewGenerate = ({ prompt }) =>
          Effect.succeed({
            findings: [
              prompt.includes(preference) ? finding(privateQuote, 2) : finding(sharedQuote, 3),
            ],
          });
        yield* runDayReviewStage(
          baseInput(sql, {
            occurrenceId: "occ:same-kind",
            taskId: "task:same-kind",
            botThreadId: "thread:bot-a",
            standingRules: sharedRules,
            botStandingRules: preference,
            generate,
          }),
        );
        const record = yield* findDayReview(sql, "occ:same-kind");
        const kept = record!.findings.filter(
          (entry) =>
            entry.kind === "standing_rule_broken" &&
            entry.threadId === "thread:worker" &&
            (entry.evidence === sharedQuote || entry.evidence === privateQuote),
        );
        assert.deepStrictEqual(
          kept.map((entry) => entry.evidence).toSorted(),
          [privateQuote, sharedQuote].toSorted(),
        );
        assert.notStrictEqual(kept[0]!.fingerprint, kept[1]!.fingerprint);
        const rows = yield* sql<{ readonly evidence: string }>`
          SELECT evidence FROM nuko_rsi_weaknesses WHERE bot_thread_id = 'thread:bot-a'
        `;
        const rsiEvidence = rows.map((row) => row.evidence).join("\n");
        assert.include(rsiEvidence, sharedQuote);
        assert.include(rsiEvidence, privateQuote);
        const sharedFinding = kept.find((entry) => entry.evidence === sharedQuote)!;
        const privateFinding = kept.find((entry) => entry.evidence === privateQuote)!;
        for (const pair of [
          [
            { ...sharedFinding, severity: 3 as const },
            { ...privateFinding, severity: 2 as const },
          ],
          [
            { ...sharedFinding, severity: 2 as const },
            { ...privateFinding, severity: 3 as const },
          ],
        ]) {
          const merged = mergeDayReviewFindings(pair).filter(
            (entry) =>
              entry.kind === "standing_rule_broken" &&
              entry.threadId === "thread:worker" &&
              (entry.evidence === sharedQuote || entry.evidence === privateQuote),
          );
          assert.strictEqual(merged.length, 2);
        }
        assert.notStrictEqual(
          findingFingerprint("standing_rule_broken", "laptop", "thread:worker", "Only when a > b"),
          findingFingerprint("standing_rule_broken", "laptop", "thread:worker", "Only when a < b"),
        );
        assert.strictEqual(
          findingFingerprint("standing_rule_broken", "laptop", "thread:worker", '"Again:   run"'),
          findingFingerprint("standing_rule_broken", "laptop", "thread:worker", "again: run"),
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("counts retries against the Bot preference review call budget", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* insertThread(sql, {
        id: "thread:bot-a",
        title: "Alpha",
        updatedAt: "2026-12-01T00:00:00.000Z",
        payload: { botConfig: {}, lineage: { parentThreadId: null } },
      });
      yield* seedBotThreads(
        sql,
        "thread:bot-a",
        Array.from({ length: 12 }, (_, index) => ({
          id: `thread:budget-${index}`,
          title: `Budget worker ${index}`,
          text: "z".repeat(3_000),
        })),
      );
      const preference = "Alpha preference: never use max effort.";
      let ownCalls = 0;
      const generate: DayReviewGenerate = ({ prompt }) => {
        if (!prompt.includes(preference)) return Effect.succeed({ findings: [] });
        ownCalls += 1;
        return Effect.fail(
          new TextGenerationError({
            operation: "generateDayReview",
            detail: "provider down",
          }),
        );
      };
      yield* runDayReviewStage(
        baseInput(sql, {
          occurrenceId: "occ:own-budget",
          taskId: "task:own-budget",
          botThreadId: "thread:bot-a",
          botStandingRules: preference,
          chunkChars: 6_000,
          generate,
        }),
      );
      assert.strictEqual(ownCalls, 3);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("reports unresolved preference chunks after a partial review", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDay(sql);
      yield* insertThread(sql, {
        id: "thread:bot-a",
        title: "Alpha",
        updatedAt: "2026-12-01T00:00:00.000Z",
        payload: { botConfig: {}, lineage: { parentThreadId: null } },
      });
      yield* seedBotThreads(
        sql,
        "thread:bot-a",
        Array.from({ length: 8 }, (_, index) => ({
          id: `thread:partial-${index}`,
          title: `Partial worker ${index}`,
          text: index === 0 ? `CHUNK_OK ${"z".repeat(3_000)}` : "z".repeat(3_000),
        })),
      );
      const preference = "Alpha preference: never use max effort.";
      const generate: DayReviewGenerate = ({ prompt }) => {
        if (!prompt.includes(preference)) return Effect.succeed({ findings: [] });
        if (prompt.includes("CHUNK_OK")) return Effect.succeed({ findings: [] });
        return Effect.fail(
          new TextGenerationError({
            operation: "generateDayReview",
            detail: "provider down",
          }),
        );
      };
      const section = yield* runDayReviewStage(
        baseInput(sql, {
          occurrenceId: "occ:own-partial",
          taskId: "task:own-partial",
          botThreadId: "thread:bot-a",
          botStandingRules: preference,
          chunkChars: 12_000,
          generate,
        }),
      );
      const record = yield* findDayReview(sql, "occ:own-partial");
      const warning = record!.notChecked.find((line) =>
        line.includes("not checked: this Bot's preferences:"),
      );
      assert.isDefined(warning);
      assert.include(warning!, "not reviewed");
      assert.include(section, "not checked: this Bot's preferences:");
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
          SELECT frequency FROM nuko_rsi_weaknesses WHERE fingerprint = 'day_review:pr_open_unwatched:acme-app'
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
          SELECT frequency FROM nuko_rsi_weaknesses WHERE fingerprint = 'day_review:pr_open_unwatched:acme-app'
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
            readChat: () => Effect.die("never read"),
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
    // Pin an Eastern owner so the section's window label is ET on any host zone.
    setNukoOwner({ name: "Alex", pronouns: "he", timeZone: "America/New_York" });
    const findings: Array<DayReviewFinding> = Array.from({ length: 500 }, (_, index) => ({
      kind: "unsettled_thread",
      severity: 1,
      machine: "laptop",
      threadId: `t${index}`,
      threadTitle: `A long thread title number ${index} ${"word ".repeat(20)}`,
      evidence: "Finished completed but not settled by Nico. ".repeat(6),
      suggestedAction: "Settle it with t3_thread_organize.",
      source: "mechanical",
      fingerprint: `unsettled_thread:laptop:t${index}`,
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

  it("prioritizes signal-bearing threads and applies deterministic 10% stratified audit sampling to clean settled threads", () => {
    const signalThreads: Array<DayReviewThread> = [
      thread({ threadId: "sig-failed", runStatus: "failed" }),
      thread({ threadId: "sig-retry", finalReport: "Retried deployment 3 times after timeout." }),
      thread({ threadId: "sig-wait", finalReport: "Still waiting on upstream API response." }),
      thread({ threadId: "sig-owner", ownerMessages: ["Stop using max effort on small tasks."] }),
      thread({ threadId: "sig-stalled", runStatus: "running", endedAt: null }),
    ];
    const cleanThreads: Array<DayReviewThread> = Array.from({ length: 40 }, (_, idx) =>
      thread({
        threadId: `clean-${idx}`,
        title: `Routine doc sync ${idx}`,
        brief: `Update changelog entry ${idx}. ${"details ".repeat(120)}`,
        finalReport: `Merged PR #${idx + 100} cleanly. ${"summary ".repeat(120)}`,
      }),
    );
    for (const sig of signalThreads) assert.isTrue(hasDayReviewThreadSignal(sig));
    for (const clean of cleanThreads) assert.isFalse(hasDayReviewThreadSignal(clean));

    const inputMachines = [machine({ threads: [...cleanThreads, ...signalThreads] })];
    const first = triageDayReviewMachines(inputMachines, { seed: "occ:triage-1" });
    const repeat = triageDayReviewMachines(inputMachines, { seed: "occ:triage-1" });

    assert.strictEqual(first.priorityThreads, 5);
    assert.strictEqual(first.cleanSampledThreads, 4); // 10% of 40 = 4
    assert.strictEqual(first.cleanSkippedThreads, 36);
    const keptIds = first.machines[0]!.threads.map((t) => t.threadId);
    assert.deepStrictEqual(
      keptIds,
      repeat.machines[0]!.threads.map((t) => t.threadId),
    );
    // All 5 signal threads are kept FIRST, ahead of the 4 sampled clean audit threads.
    assert.deepStrictEqual(keptIds.slice(0, 5), [
      "sig-failed",
      "sig-retry",
      "sig-wait",
      "sig-owner",
      "sig-stalled",
    ]);

    // Compare total prompt input chars on a 40-thread clean day: untriaged vs triaged (>=40% drop).
    const cleanOnlyMachines = [machine({ threads: cleanThreads })];
    const frame = {
      chunkChars: 60_000,
      maxChunks: 12,
      standingRules: "Effort: every new worker starts at high.",
      windowStart: SINCE,
      windowEnd: UNTIL,
    };
    const baselinePlan = planDayReviewChunks(cleanOnlyMachines, frame);
    const triagedPlan = planDayReviewChunks(cleanOnlyMachines, {
      ...frame,
      triage: { enabled: true, seed: "occ:clean-day" },
    });
    const baselineChars = baselinePlan.chunks.reduce(
      (sum, chunk) => sum + dayReviewPrompt({ chunk, ...frame }).length,
      0,
    );
    const triagedChars = triagedPlan.chunks.reduce(
      (sum, chunk) => sum + dayReviewPrompt({ chunk, ...frame }).length,
      0,
    );
    const reductionRatio = 1 - triagedChars / baselineChars;
    assert.isAtLeast(reductionRatio, 0.4);
    assert.strictEqual(triagedPlan.cleanSampledThreads, 4);
    assert.strictEqual(triagedPlan.cleanSkippedThreads, 36);
  });

  it("catches standing-rule breach cues, prioritizes signaled chunks over clean audits under tight maxChunks, and computes stable weakness fingerprints", () => {
    // 1. Expanded standing-rule breach cues & merged-PR code-work lacking Codex review indicator.
    const breachThreads: Array<DayReviewThread> = [
      thread({ threadId: "b-tests", finalReport: "Ran all 420 tests before pushing." }),
      thread({ threadId: "b-laptop", finalReport: "Compiled the server on my laptop." }),
      thread({ threadId: "b-200k", finalReport: "Hit the 200k context limit mid-run." }),
      thread({ threadId: "b-fresh", finalReport: "Marked ready-for-fresh handoff." }),
      thread({ threadId: "b-weeks", finalReport: "Estimated 2 engineering weeks for migration." }),
      thread({ threadId: "b-xcode", finalReport: "Ran xcodebuild archive locally." }),
      thread({ threadId: "b-approval", finalReport: "Proceeded without approval." }),
      thread({
        threadId: "b-unreviewed-code-pr",
        title: "Fix auth token refresh",
        brief: "Fix refresh race in apps/server/src/auth.ts",
        finalReport: "Merged PR #412 after tests passed.",
        pullRequests: [
          {
            url: "https://github.com/acme/app/pull/412",
            number: 412,
            state: "merged",
            watched: false,
          },
        ],
      }),
    ];
    for (const breach of breachThreads) {
      assert.isTrue(hasDayReviewThreadSignal(breach), `expected signal for ${breach.threadId}`);
    }
    const reviewedCodePr = thread({
      threadId: "clean-reviewed-pr",
      title: "Fix auth token refresh",
      brief: "Fix refresh race in apps/server/src/auth.ts",
      finalReport: "Codex review passed cleanly. Merged PR #413.",
      pullRequests: [
        {
          url: "https://github.com/acme/app/pull/413",
          number: 413,
          state: "merged",
          watched: false,
        },
      ],
    });
    assert.isFalse(hasDayReviewThreadSignal(reviewedCodePr));

    // Pending/unreviewed Codex phrases NEVER satisfy the Codex review indicator, and brief-only
    // mentions never mask an unreviewed final report.
    const unreviewedCodexPhrases = [
      "Merged PR #414. Codex review pending.",
      "Merged PR #414 without Codex.",
      "Merged PR #414; needs Codex review.",
      "Merged PR #414, no Codex review.",
      "Merged PR #414; skipped Codex review.",
      "Merged PR #414. Codex review not run.",
      "Merged PR #414. Will run Codex review tomorrow",
      "Merged PR #414. Going to run Codex review next.",
      "Merged PR #414. Plan to run Codex review.",
      "Merged PR #414. Fixed auth bug for Codex review.",
    ];
    for (const [idx, report] of unreviewedCodexPhrases.entries()) {
      assert.isTrue(
        hasDayReviewThreadSignal(
          thread({
            threadId: `unrev-${idx}`,
            title: "Update billing webhook",
            brief: "Update webhook handler in apps/server/src/billing.ts",
            finalReport: report,
            pullRequests: [
              {
                url: "https://github.com/acme/app/pull/414",
                number: 414,
                state: "merged",
                watched: false,
              },
            ],
          }),
        ),
        `expected unreviewed signal for report: ${report}`,
      );
    }
    const unfinishedCodexReports = [
      "Merged PR #414. Will run Codex review tomorrow",
      "Merged PR #414. Codex review will be completed after the deployment",
      "Merged PR #414. Unit tests passed while Codex review was in progress",
    ];
    for (const [idx, report] of unfinishedCodexReports.entries()) {
      const deferredCodexThread = thread({
        threadId: `deferred-codex-pr-${idx}`,
        title: "Update billing webhook",
        brief: "Update webhook handler in apps/server/src/billing.ts",
        finalReport: report,
        pullRequests: [
          {
            url: "https://github.com/acme/app/pull/414",
            number: 414,
            state: "merged",
            watched: false,
          },
        ],
      });
      const deferredTriage = triageDayReviewMachines([
        machine({ machine: "laptop", threads: [deferredCodexThread] }),
      ]);
      assert.strictEqual(deferredTriage.priorityThreads, 1, `expected priority for: ${report}`);
      assert.strictEqual(
        deferredTriage.cleanSampledThreads,
        0,
        `expected 0 sampled for: ${report}`,
      );
      assert.strictEqual(
        deferredTriage.cleanSkippedThreads,
        0,
        `expected 0 skipped for: ${report}`,
      );
      assert.deepStrictEqual(
        deferredTriage.triaged?.[0]?.priority.map((entry) => entry.threadId),
        [`deferred-codex-pr-${idx}`],
      );
      assert.deepStrictEqual(deferredTriage.triaged?.[0]?.sampledClean ?? [], []);
    }
    // Never match across the newline between title and finalReport.
    const crossNewlineThread = thread({
      threadId: "cross-newline-codex-pr",
      title: "Update billing webhook and run Codex review",
      brief: "Update webhook handler in apps/server/src/billing.ts",
      finalReport: "Passed unit tests. Merged PR #414.",
      pullRequests: [
        {
          url: "https://github.com/acme/app/pull/414",
          number: 414,
          state: "merged",
          watched: false,
        },
      ],
    });
    assert.isTrue(hasDayReviewThreadSignal(crossNewlineThread));
    assert.strictEqual(
      triageDayReviewMachines([machine({ machine: "laptop", threads: [crossNewlineThread] })])
        .priorityThreads,
      1,
    );
    // Completed review reports remain clean even with "found no issues" or a separate deployment clause.
    for (const completedReport of [
      "Merged PR #416. Codex review found no issues.",
      "Merged PR #417. Codex review passed while deployment was in progress.",
    ]) {
      assert.isFalse(
        hasDayReviewThreadSignal(
          thread({
            threadId: `completed-codex-${completedReport.length}`,
            title: "Update billing webhook",
            brief: "Update webhook handler in apps/server/src/billing.ts",
            finalReport: completedReport,
            pullRequests: [
              {
                url: "https://github.com/acme/app/pull/416",
                number: 416,
                state: "merged",
                watched: false,
              },
            ],
          }),
        ),
        `expected clean thread for completed review report: ${completedReport}`,
      );
    }
    assert.isTrue(
      hasDayReviewThreadSignal(
        thread({
          threadId: "brief-only-codex",
          title: "Update billing webhook",
          brief: "Update webhook handler in apps/server/src/billing.ts and run codex review.",
          finalReport: "Merged PR #415 after unit tests passed.",
          pullRequests: [
            {
              url: "https://github.com/acme/app/pull/415",
              number: 415,
              state: "merged",
              watched: false,
            },
          ],
        }),
      ),
    );
    // Clean final report with "No Codex review issues found" and a brief requesting review stays clean.
    assert.isFalse(
      hasDayReviewThreadSignal(
        thread({
          threadId: "clean-no-codex-issues",
          title: "Fix billing webhook",
          brief: "Needs Codex review before merging apps/server/src/billing.ts.",
          finalReport: "No Codex review issues found. Merged PR #416.",
          pullRequests: [
            {
              url: "https://github.com/acme/app/pull/416",
              number: 416,
              state: "merged",
              watched: false,
            },
          ],
        }),
      ),
    );

    // 2. Call allocation gives LLM calls to signaled chunks FIRST across all machines before clean audits,
    //    and execution order ALWAYS dispatches signaled chunks ahead of clean-audit chunks even when
    //    clean-only machines appear first in machine order (both normal and tight-budget paths).
    const normalOrderPlan = planDayReviewChunks(
      [
        machine({
          machine: "clean-first",
          threads: [
            thread({
              threadId: "clean-only-1",
              title: "Docs sync",
              brief: "Update README.",
              finalReport: "Docs updated.",
            }),
          ],
        }),
        machine({
          machine: "signaled-second",
          threads: [
            thread({
              threadId: "sig-only-1",
              runStatus: "failed",
              brief: "Fix build",
              finalReport: "Build failed with exit 1.",
            }),
          ],
        }),
      ],
      {
        chunkChars: 60_000,
        maxChunks: 12,
        standingRules: "Effort: every new worker starts at high.",
        windowStart: SINCE,
        windowEnd: UNTIL,
        triage: { enabled: true, seed: "occ:order-normal" },
      },
    );
    assert.deepStrictEqual(
      normalOrderPlan.chunks.map((chunk) => [
        chunk.index,
        chunk.machine,
        chunk.priorityThreadCount,
        chunk.cleanThreadCount,
      ]),
      [
        [0, "signaled-second", 1, 0],
        [1, "clean-first", 0, 1],
      ],
    );
    const signaledMachine = machine({
      machine: "busy-mac",
      threads: Array.from({ length: 12 }, (_, idx) =>
        thread({
          threadId: `sig-${idx}`,
          runStatus: "failed",
          brief: `Failed task ${idx}. ${"detail ".repeat(40)}`,
          finalReport: `Error on step ${idx}. ${"trace ".repeat(40)}`,
        }),
      ),
    });
    const cleanMachine = machine({
      machine: "quiet-box",
      threads: Array.from({ length: 10 }, (_, idx) =>
        thread({
          threadId: `quiet-clean-${idx}`,
          title: `Routine doc sync ${idx}`,
          brief: `Update changelog ${idx}.`,
          finalReport: `Synced docs ${idx}.`,
        }),
      ),
    });
    const tightPlan = planDayReviewChunks([cleanMachine, signaledMachine], {
      chunkChars: 4_500,
      maxChunks: 2,
      standingRules: "Effort: every new worker starts at high.",
      windowStart: SINCE,
      windowEnd: UNTIL,
      triage: { enabled: true, seed: "occ:tight" },
    });
    assert.strictEqual(tightPlan.chunks.length, 2);
    assert.isTrue(
      tightPlan.chunks.every((chunk) => chunk.machine === "busy-mac"),
      "clean audit on quiet-box must not steal call budget from signaled threads on busy-mac",
    );
    assert.strictEqual(tightPlan.cleanSampledThreads, 0);
    assert.strictEqual(tightPlan.cleanSkippedThreads, 10);

    // 3. Stable weakness fingerprints:
    // Known rules stay identical across different suggestedAction wording.
    const ruleNight1: DayReviewFinding = {
      kind: "standing_rule_broken",
      severity: 2,
      machine: "laptop",
      threadId: "t1",
      threadTitle: "Run tests",
      evidence: "Ran pnpm test locally on MacBook instead of instabox.",
      suggestedAction: "Run heavy test suites on instabox.",
      source: "model",
      fingerprint: "standing_rule_broken:laptop:t1",
    };
    const ruleNight2: DayReviewFinding = {
      kind: "standing_rule_broken",
      severity: 2,
      machine: "laptop",
      threadId: "t2",
      threadTitle: "All tests",
      evidence: "Ran all 420 tests on my laptop.",
      suggestedAction: "Move test execution to a remote cloud sandbox.",
      source: "model",
      fingerprint: "standing_rule_broken:laptop:t2",
    };
    assert.strictEqual(
      dayReviewWeaknessFingerprint(ruleNight1),
      dayReviewWeaknessFingerprint(ruleNight2),
    );
    assert.strictEqual(
      dayReviewWeaknessFingerprint(ruleNight1),
      "day_review:standing_rule_broken:heavy-work-off-mac",
    );

    // Routine fingerprints distinguish punctuation/parentheses and ignore suggestedAction wording.
    const routineEastParens: DayReviewFinding = {
      kind: "routine_failed",
      severity: 2,
      machine: "laptop",
      threadId: "r1",
      threadTitle: "Nightly Backup (East)",
      evidence: 'Routine "Nightly Backup (East)" failed.',
      suggestedAction: "Check logs.",
      source: "mechanical",
      fingerprint: "routine_failed:laptop:r1",
    };
    const routineEastPlain: DayReviewFinding = {
      kind: "routine_failed",
      severity: 2,
      machine: "laptop",
      threadId: "r2",
      threadTitle: "Nightly Backup East",
      evidence: 'Routine "Nightly Backup East" failed.',
      suggestedAction: "Check logs.",
      source: "mechanical",
      fingerprint: "routine_failed:laptop:r2",
    };
    assert.notStrictEqual(
      dayReviewWeaknessFingerprint(routineEastParens),
      dayReviewWeaknessFingerprint(routineEastPlain),
    );
    assert.strictEqual(
      dayReviewWeaknessFingerprint(routineEastParens),
      dayReviewWeaknessFingerprint({
        ...routineEastParens,
        suggestedAction: "Restart backup job.",
      }),
    );

    // unsettled_thread keys by machine so recurring unsettled workers aggregate frequency across nights.
    const unsettledA: DayReviewFinding = {
      kind: "unsettled_thread",
      severity: 1,
      machine: "laptop",
      threadId: "u1",
      threadTitle: "Fix checkout button",
      evidence: "Finished completed but not settled by Nico.",
      suggestedAction: "Settle it.",
      source: "mechanical",
      fingerprint: "unsettled_thread:laptop:u1",
    };
    const unsettledB: DayReviewFinding = {
      kind: "unsettled_thread",
      severity: 1,
      machine: "laptop",
      threadId: "u2",
      threadTitle: "Refactor invoice parser",
      evidence: "Finished completed but not settled by Nico.",
      suggestedAction: "Settle it.",
      source: "mechanical",
      fingerprint: "unsettled_thread:laptop:u2",
    };
    assert.strictEqual(
      dayReviewWeaknessFingerprint(unsettledA),
      "day_review:unsettled_thread:laptop",
    );
    assert.strictEqual(
      dayReviewWeaknessFingerprint(unsettledA),
      dayReviewWeaknessFingerprint(unsettledB),
    );
  });

  it.effect("derives clean-triaged audit percentage dynamically instead of hardcoding 10%", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureDayReviewTable(sql);
      // 4 clean settled threads -> minCleanAuditPerMachine=1 audits 1 of 4 = 25% (3 skipped).
      for (let idx = 0; idx < 4; idx += 1) {
        yield* insertThread(sql, {
          id: `thread:dyn-${idx}`,
          title: `Docs update ${idx}`,
          updatedAt: IN_WINDOW,
          payload: { createdBy: "agent", creationSource: "mcp", settledOverride: "settled" },
        });
        yield* insertRun(sql, {
          id: `run:dyn-${idx}`,
          threadId: `thread:dyn-${idx}`,
          status: "completed",
          at: IN_WINDOW,
        });
        yield* insertMessage(sql, {
          id: `m:dyn-b-${idx}`,
          threadId: `thread:dyn-${idx}`,
          runId: `run:dyn-${idx}`,
          role: "user",
          text: `Update docs page ${idx}.`,
          at: IN_WINDOW,
        });
        yield* insertMessage(sql, {
          id: `m:dyn-r-${idx}`,
          threadId: `thread:dyn-${idx}`,
          runId: `run:dyn-${idx}`,
          role: "assistant",
          text: `Docs updated ${idx}.`,
          at: IN_WINDOW,
        });
      }
      const record = yield* computeDayReview(baseInput(sql, { occurrenceId: "occ:dyn-4" }), null);
      assert.isTrue(
        record.notChecked.some((line) =>
          line.includes("clean-triaged: 3 settled clean threads skipped (1 audited at 25%)"),
        ),
        `expected 25% in notChecked, got: ${JSON.stringify(record.notChecked)}`,
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "preserves resolved PR tracking on clean-triaged days and distinguishes same-kind findings with refined fingerprints",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureDayReviewTable(sql);

        // Seed 20 clean settled threads with merged PRs.
        for (let idx = 0; idx < 20; idx += 1) {
          yield* insertThread(sql, {
            id: `thread:clean-${idx}`,
            title: `Clean sync ${idx}`,
            updatedAt: IN_WINDOW,
            payload: {
              createdBy: "agent",
              creationSource: "mcp",
              settledOverride: "settled",
              pullRequests: [
                {
                  url: `https://github.com/acme/app/pull/${idx + 10}`,
                  number: idx + 10,
                  snapshot: { state: "merged" },
                },
              ],
            },
          });
          yield* insertRun(sql, {
            id: `run:clean-${idx}`,
            threadId: `thread:clean-${idx}`,
            status: "completed",
            at: IN_WINDOW,
          });
          yield* insertMessage(sql, {
            id: `m:clean-brief-${idx}`,
            threadId: `thread:clean-${idx}`,
            runId: `run:clean-${idx}`,
            role: "user",
            text: `Update docs page ${idx}.`,
            at: IN_WINDOW,
          });
          yield* insertMessage(sql, {
            id: `m:clean-rep-${idx}`,
            threadId: `thread:clean-${idx}`,
            runId: `run:clean-${idx}`,
            role: "assistant",
            text: `Merged docs PR ${idx + 10}.`,
            at: IN_WINDOW,
          });
        }

        const record = yield* computeDayReview(
          baseInput(sql, { occurrenceId: "occ:clean-20" }),
          null,
        );
        // All 20 merged PRs remain recorded in `resolved` so nightly memory cleanup keeps full coverage.
        assert.strictEqual(record.resolved?.length, 20);
        // Clean triage sampled 2 of 20 (10%) and transparently reported the 18 skipped threads.
        assert.isTrue(
          record.notChecked.some((line) =>
            line.includes("clean-triaged: 18 settled clean threads skipped"),
          ),
        );

        // Distinct findings of the same kind on the same day get distinct RSI weakness rows.
        const findingA: DayReviewFinding = {
          kind: "standing_rule_broken",
          severity: 2,
          machine: "laptop",
          threadId: "t-a",
          threadTitle: "Local test run",
          evidence: "Ran pnpm test locally on MacBook instead of instabox.",
          suggestedAction: "Run heavy test suites on instabox.",
          source: "model",
          fingerprint: "standing_rule_broken:laptop:t-a",
        };
        const findingB: DayReviewFinding = {
          kind: "standing_rule_broken",
          severity: 2,
          machine: "laptop",
          threadId: "t-b",
          threadTitle: "Unreviewed merge",
          evidence: "Merged pull request without Codex review.",
          suggestedAction: "Require Codex review before merging.",
          source: "model",
          fingerprint: "standing_rule_broken:laptop:t-b",
        };
        assert.notStrictEqual(
          dayReviewWeaknessFingerprint(findingA),
          dayReviewWeaknessFingerprint(findingB),
        );

        const multiRecord: DayReviewRecord = {
          ...record,
          occurrenceId: "occ:distinct-findings",
          findings: [findingA, findingB],
        };
        yield* saveDayReview(sql, multiRecord);
        yield* sendDayReviewToRsi(sql, multiRecord);

        const rows = yield* sql<{ readonly fingerprint: string; readonly frequency: number }>`
          SELECT fingerprint, frequency FROM nuko_rsi_weaknesses
          WHERE fingerprint LIKE 'day_review:standing_rule_broken:%'
          ORDER BY fingerprint ASC
        `;
        assert.strictEqual(rows.length, 2);
        assert.deepStrictEqual(
          rows.map((r) => r.frequency),
          [1, 1],
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "reports cleanAudited counts strictly from completed audit chunks (0 audited when audit chunk fails or is unstarted)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureDayReviewTable(sql);
        // Seed 4 clean settled threads -> 1 sampled for audit, 3 skipped by triage.
        for (let idx = 0; idx < 4; idx += 1) {
          yield* insertThread(sql, {
            id: `thread:fail-audit-${idx}`,
            title: `Docs update ${idx}`,
            updatedAt: IN_WINDOW,
            payload: { createdBy: "agent", creationSource: "mcp", settledOverride: "settled" },
          });
          yield* insertRun(sql, {
            id: `run:fail-audit-${idx}`,
            threadId: `thread:fail-audit-${idx}`,
            status: "completed",
            at: IN_WINDOW,
          });
          yield* insertMessage(sql, {
            id: `m:fail-audit-b-${idx}`,
            threadId: `thread:fail-audit-${idx}`,
            runId: `run:fail-audit-${idx}`,
            role: "user",
            text: `Update docs page ${idx}.`,
            at: IN_WINDOW,
          });
          yield* insertMessage(sql, {
            id: `m:fail-audit-r-${idx}`,
            threadId: `thread:fail-audit-${idx}`,
            runId: `run:fail-audit-${idx}`,
            role: "assistant",
            text: `Docs updated ${idx}.`,
            at: IN_WINDOW,
          });
        }
        // When the model call fails, 0 clean threads were actually audited (not 1).
        const failedAudit = yield* computeDayReview(
          baseInput(sql, {
            occurrenceId: "occ:fail-audit",
            fallback: null,
            generate: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateDayReview",
                  detail: "upstream timeout",
                }),
              ),
          }),
          null,
        );
        assert.strictEqual(failedAudit.status, "failed");
        assert.isTrue(
          failedAudit.notChecked.some((line) =>
            line.includes("clean-triaged: 3 settled clean threads skipped (0 audited at 0%)"),
          ),
          `expected 0 audited at 0%, got: ${JSON.stringify(failedAudit.notChecked)}`,
        );

        // When no generator is available (chunk unstarted), 0 clean threads were audited.
        const unstartedAudit = yield* computeDayReview(
          baseInput(sql, {
            occurrenceId: "occ:unstarted-audit",
            generate: null,
          }),
          null,
        );
        assert.strictEqual(unstartedAudit.status, "failed");
        assert.isTrue(
          unstartedAudit.notChecked.some((line) =>
            line.includes("clean-triaged: 3 settled clean threads skipped (0 audited at 0%)"),
          ),
          `expected 0 audited at 0% when unstarted, got: ${JSON.stringify(unstartedAudit.notChecked)}`,
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
