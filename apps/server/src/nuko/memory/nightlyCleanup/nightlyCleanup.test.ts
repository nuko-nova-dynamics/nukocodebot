import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import type { DayReviewResolved } from "../../dayReview/types.ts";
import * as BotMemory from "../BotMemory.ts";
import { recordForgetTombstone, resetMemoryControlStoreForTest } from "../controlRules.ts";
import type { EngineName, MemoryEngine, StoredFact } from "../engines.ts";
import { isoDayEndMs, nearDuplicate, untilDayFromText } from "../hygiene.ts";
import {
  type CleanupLine,
  detectCleanup,
  endDay,
  findSemanticNearDuplicateClusters,
} from "./detect.ts";
import { botCleanupSkipReason, configuredSkipTerms } from "./exclusions.ts";
import {
  allowUnclassifiedProjects,
  cleanupBots,
  makeProjectTitleResolver,
  partitionCleanupBots,
} from "./routine.ts";
import { memoryRemovals } from "./removals.ts";
import { GRAPHITI_NOT_CLEANED, runNightlyCleanup, undoCleanupRemoval } from "./stage.ts";
import {
  acquireCleanupLease,
  CLEANUP_LEASE_MS,
  listCleanupEntries,
  listRecentCleanupEntries,
  reserveCleanupEntry,
} from "./store.ts";

// 3:00 AM ET on Dec 10, 2026.
const NOW = Date.parse("2026-12-10T08:00:00.000Z");
const DAY = 86_400_000;
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const NOW_ISO = isoAt(NOW);
const nico = { id: ThreadId.make("bot:nico"), name: "Nico" };
const NICO_KEY = "memory-cleanup:2026-12-10:bot:nico";

interface Stored {
  readonly id: string;
  readonly bot: ThreadId;
  readonly memory: "own" | "shared";
  text: string;
  readonly savedAt?: number;
  readonly ingestedAt?: number;
  readonly source?: string;
  /** The engine's expiry: known permanent unless an expiry is given. */
  readonly expiresAtMs?: number;
  state?: "valid" | "invalidated";
}

interface FakeOptions {
  readonly endless?: boolean;
  /** A change lands but its answer is lost, and the read-back after it is not answered. */
  readonly lostAnswers?: boolean;
  /** Search returns every line in the memory, whatever the query. */
  readonly searchAll?: boolean;
  /** Ids a read by id finds gone. */
  readonly missing?: ReadonlySet<string>;
  /** Text a read by id returns instead of the listed text: the line was edited since. */
  readonly edited?: ReadonlyMap<string, string>;
  /** The bank this engine says the memory lives in. */
  readonly bank?: string;
  /** Every search fails, as a Hindsight recall 503 does. */
  readonly searchFails?: boolean;
  /** Searches for these exact queries fail. */
  readonly searchFailsFor?: ReadonlySet<string>;
}

/**
 * A stored line as the adapter lists it. As `t3_bot_remember` saves a temporary fact, its
 * `(until …)` day is also in the fact's `nuko_until` metadata, which the adapter reads as its
 * expiry; a line with neither is known permanent.
 */
const listed = ({ id, text, savedAt, ingestedAt, source, expiresAtMs }: Stored) => {
  const until = untilDayFromText(text);
  const expiry = expiresAtMs ?? (until === undefined ? undefined : isoDayEndMs(until));
  return {
    id,
    text,
    ...(savedAt === undefined ? {} : { savedAt }),
    ...(ingestedAt === undefined ? {} : { ingestedAt }),
    ...(source === undefined ? {} : { source }),
    ...(expiry === undefined ? { permanent: true as const } : { expiresAtMs: expiry }),
  };
};

/** An engine over an array: list, search (top `limit`), read and curate by id. */
const fakeEngine = (name: EngineName, stored: Array<Stored>, options: FakeOptions = {}) => {
  let minted = 0;
  const curations: Array<{ id: string; state: "valid" | "invalidated" }> = [];
  const searches: Array<number> = [];
  const inMemory = (bot: ThreadId, memory: "own" | "shared") => (line: Stored) =>
    line.memory === memory && (memory === "shared" || line.bot === bot);
  const valid = (line: Stored) => line.state !== "invalidated";
  let answersLost = false;
  const engine: MemoryEngine = {
    name,
    recall: () => Effect.succeed({ groups: [], unavailable: [], down: false }),
    curate: (bot, memory, id, state) =>
      Effect.sync(() => {
        const line = stored.find((item) => inMemory(bot, memory)(item) && item.id === id);
        if (line === undefined) return "gone" as const;
        line.state = state;
        curations.push({ id, state });
        if (options.lostAnswers === true) {
          answersLost = true;
          return "unanswered" as const;
        }
        return "accepted" as const;
      }),
    read: (bot, memory, ids) =>
      Effect.sync(() => {
        if (answersLost) return { facts: new Map(), unavailable: `${name} did not answer` };
        return {
          facts: new Map(
            ids.map((id): [string, StoredFact | "gone"] => {
              const line = stored.find((item) => inMemory(bot, memory)(item) && item.id === id);
              if (line === undefined || options.missing?.has(id) === true) return [id, "gone"];
              return [
                id,
                {
                  ...listed(line),
                  text: options.edited?.get(id) ?? line.text,
                  state: line.state ?? "valid",
                },
              ];
            }),
          ),
        };
      }),
    search: (bot, memory, query, limit) =>
      Effect.sync(() => {
        searches.push(limit);
        if (options.searchFails === true || options.searchFailsFor?.has(query) === true) {
          return { lines: [], unavailable: `${name}: the bank did not answer (503)` };
        }
        if (options.endless === true) {
          for (let index = 0; index < limit; index += 1) {
            minted += 1;
            stored.push({ id: `${name}-minted-${minted}`, bot, memory, text: query, savedAt: 1 });
          }
        }
        const hits = stored
          .filter(
            (line) =>
              inMemory(bot, memory)(line) &&
              valid(line) &&
              (options.searchAll === true || nearDuplicate(line.text, query)),
          )
          .slice(0, limit);
        return { lines: hits.map(listed) };
      }),
    list: (bot, memory, limit) =>
      Effect.sync(() => {
        const lines = stored
          .filter((line) => inMemory(bot, memory)(line) && valid(line))
          .toSorted((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
        return {
          lines: lines.slice(0, limit).map(listed),
          ...(lines.length > limit ? { truncated: true } : {}),
        };
      }),
    locate: (bot, memory) => ({
      destination: `https://${name}.invalid/`,
      bank: options.bank ?? (memory === "shared" ? "team" : `bank-${bot}`),
    }),
  };
  return {
    engine,
    curations,
    searches,
    /** The ids this engine invalidated, in order. */
    get retires() {
      return curations.filter((item) => item.state === "invalidated").map((item) => item.id);
    },
  };
};

const makeWorld = (
  hindsight: Array<Stored>,
  graphiti: Array<Stored> = [],
  options: FakeOptions = {},
) => {
  const h = fakeEngine("hindsight", hindsight, options);
  const g = fakeEngine("graphiti", graphiti);
  const memory = BotMemory.make(
    {},
    (threadId) => Effect.succeed(threadId === nico.id ? ({} as ThreadBotConfig) : undefined),
    { engines: [h.engine, g.engine] },
  );
  return { memory, h, g };
};

const own = (id: string, text: string, savedAt?: number, source?: string): Stored => ({
  id,
  bot: nico.id,
  memory: "own",
  text,
  ...(savedAt === undefined ? {} : { savedAt }),
  ...(source === undefined ? {} : { source }),
});

const run = (
  memory: BotMemory.BotMemory["Service"],
  overrides: Partial<Parameters<typeof runNightlyCleanup>[0]> = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* runNightlyCleanup({
      sql,
      memory,
      occurrenceId: "occ-1",
      startedAt: NOW_ISO,
      bots: [nico],
      sharedAs: null,
      mode: "apply",
      resolved: [],
      ...overrides,
    });
  });

const line = (text: string, savedAt?: number, extra: Partial<CleanupLine> = {}): CleanupLine => ({
  engine: "hindsight",
  memory: "own",
  id: text,
  text,
  permanent: true,
  ...(savedAt === undefined ? {} : { savedAt }),
  ...extra,
});

const detect = (
  lines: ReadonlyArray<CleanupLine>,
  options: { readonly today?: string; readonly resolved?: ReadonlyArray<DayReviewResolved> } = {},
) =>
  detectCleanup({
    lines,
    today: options.today ?? "2026-12-10",
    resolved: options.resolved ?? [],
    restored: () => false,
  }).candidates.map((candidate) => [candidate.line.id, candidate.reason]);

const MERGED_AT = "2026-12-08T15:00:00.000Z";
const merged578: DayReviewResolved = {
  kind: "pr_merged",
  machine: "laptop",
  threadId: "thread:578",
  title: "Nightly day review",
  number: 578,
  repo: "nuko-nova-dynamics/nukocodebot",
  url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/578",
  resolvedAt: MERGED_AT,
};

describe("nightly memory cleanup", () => {
  // The server's skip terms name the organization whose data the cleanup never touches.
  beforeEach(() => vi.stubEnv("NUKO_MEMORY_CLEANUP_SKIP_TERMS", "Example Health"));
  afterEach(() => vi.unstubAllEnvs());

  it("matches a skip term in any script, or ending in punctuation, only as a whole word", () => {
    const terms = configuredSkipTerms({
      NUKO_MEMORY_CLEANUP_SKIP_TERMS: "Équipe Santé, 健康基金会, Acme Inc.",
    });
    const skipped = (text: string) => terms.some((pattern) => pattern.test(text));
    assert.isTrue(skipped("Call équipe santé about the grant"));
    assert.isTrue(skipped("健康基金会 的报告"));
    assert.isTrue(skipped("Invoice Acme Inc. today"));
    assert.isFalse(skipped("Équipe Santéville is unrelated"));
    assert.isFalse(skipped("Acme Incorporated"));
  });

  it("compares stored text whole: a `| Where: …` in the stored fact is part of it", () => {
    const staging = "Vercel deploy freeze | Where: staging";
    const production = "Vercel deploy freeze | Where: production";
    assert.deepStrictEqual(
      detect([
        line(staging, NOW - 2 * DAY, { id: "staging" }),
        line(production, NOW - DAY, { id: "production" }),
      ]),
      [],
    );
    // Whitespace aside, the same stored text twice is still a copy.
    assert.deepStrictEqual(
      detect([
        line(staging, NOW - 2 * DAY, { id: "old" }),
        line(`${staging} `, NOW - DAY, { id: "new" }),
      ]),
      [["old", "duplicate"]],
    );
  });

  it("never removes a standing rule, even an exact copy of one", () => {
    const rule = "Riley wants every finished thread settled right away, without being asked.";
    assert.deepStrictEqual(
      detect([line(rule, NOW - 9 * DAY, { id: "a" }), line(rule, NOW - DAY, { id: "b" })]),
      [],
    );
  });

  it("never treats a line as expired without a proved expiry: its text's until is no proof", () => {
    // No `nuko_until` metadata and no expiry-store row for its document id: unknown, kept.
    const yesterday = "The Vercel release freeze is on (until 2026-12-09)";
    assert.deepStrictEqual(detect([line(yesterday, NOW - DAY, { permanent: undefined })]), []);
  });

  it("reads the end date from the engine's expiry when the text has no until marker", () => {
    // Hindsight keeps the end date in the fact's metadata and drops `(until …)` from the text.
    const ends = (id: string, day: string) =>
      line(`The Vercel ${id} freeze is on`, NOW - 9 * DAY, {
        id,
        permanent: undefined,
        expiresAtMs: isoDayEndMs(day)!,
      });
    assert.deepStrictEqual(
      detect([
        ends("yesterday", "2026-12-09"),
        ends("today", "2026-12-10"),
        ends("tomorrow", "2026-12-11"),
      ]),
      [["yesterday", "until-passed"]],
    );
    // 10:00 PM ET on Dec 9 is already Dec 10 in UTC: the Dec 9 line still holds.
    assert.deepStrictEqual(detect([ends("yesterday", "2026-12-09")], { today: "2026-12-09" }), []);
  });

  it("removes a PR status only when the whole claim is that one canonical PR is pending", () => {
    const before = Date.parse(MERGED_AT) - DAY;
    const after = Date.parse(MERGED_AT) + 60_000;
    // Only the engine's ingest time counts; a line with none is never removed by this rule.
    const pr = (text: string, id: string, ingestedAt: number | null = before) =>
      line(text, before, { id, ...(ingestedAt === null ? {} : { ingestedAt }) });
    const lines = [
      pr("nuko-nova-dynamics/nukocodebot#578 is open", "open"),
      pr("PR nuko-nova-dynamics/nukocodebot#578 is waiting for review.", "pr"),
      pr(
        "https://github.com/nuko-nova-dynamics/nukocodebot/pull/578 is still awaiting merge",
        "url",
      ),
      pr("PR #578 is open", "bare"),
      pr("nuko-nova-dynamics/nukocodebot#578 is open", "ingested-after", after),
      pr("nuko-nova-dynamics/nukocodebot#578 is open", "no-ingest-time", null),
      pr(
        "The production rollout for nuko-nova-dynamics/nukocodebot#578 is waiting on approval.",
        "rollout",
      ),
      pr("nuko-nova-dynamics/nukocodebot#578 is waiting on the Codex review.", "more"),
      // No `created_at`, but the engine's ingest-time filter proved it came in before the merge.
      line("nuko-nova-dynamics/nukocodebot#578 is open", before, {
        id: "proved",
        ingestedBeforeMs: Date.parse(MERGED_AT),
      }),
    ];
    // Each line alone, so no two of them weigh against each other as contradictions.
    assert.deepStrictEqual(
      lines.flatMap((one) => detect([one], { resolved: [merged578] })),
      [
        ["open", "day-review"],
        ["pr", "day-review"],
        ["url", "day-review"],
        ["proved", "day-review"],
      ],
    );
    // A closed (not merged) PR can reopen, and "is unmerged" stays true: no removal.
    const closed578: DayReviewResolved = { ...merged578, kind: "pr_closed" };
    assert.deepStrictEqual(
      lines.flatMap((one) => detect([one], { resolved: [closed578] })),
      [],
    );
  });

  it("proposes an expired line that other lines differ from only in numbers", () => {
    const expired = line(
      "Riley put the assistant in charge of Codex reviews for PRs #262 and #264 on December 7, 2026",
      Date.parse("2026-12-07T03:00:00.000Z"),
      { id: "expired", permanent: undefined, expiresAtMs: isoDayEndMs("2026-12-07")! },
    );
    const other = line(
      "Riley put the assistant in charge of Codex reviews for PRs #301 and #305 on December 9, 2026",
      Date.parse("2026-12-09T03:00:00.000Z"),
      { id: "other" },
    );
    assert.deepStrictEqual(detect([expired, other]), [["expired", "until-passed"]]);
  });

  it("keeps copies whose stored date qualifiers differ", () => {
    const freeze = "Vercel deploys are frozen for the `land` skill";
    const found = detectCleanup({
      lines: [
        line(`${freeze} (true from 2026-12-01)`, Date.parse("2026-12-01T10:00:00.000Z"), {
          id: "now",
        }),
        line(`${freeze} (true from 2026-12-20)`, Date.parse("2026-12-09T10:00:00.000Z"), {
          id: "later",
        }),
      ],
      today: "2026-12-10",
      resolved: [],
      restored: () => false,
    });
    assert.deepStrictEqual(found.candidates, []);
  });

  it("removes an exact copy only: whitespace aside, same text, expiry and scope", () => {
    const base = "Deploys to Vercel go through the `land` skill.";
    const found = detectCleanup({
      lines: [
        line(base, NOW - 9 * DAY, { id: "old" }),
        line(`  Deploys to Vercel  go through\nthe \`land\` skill. `, NOW - DAY, { id: "spaced" }),
        // Case and punctuation are part of the text.
        line("deploys to vercel go through the `land` skill.", NOW - 2 * DAY, { id: "lower" }),
        line("Deploys to Vercel go through the `land` skill", NOW - 3 * DAY, { id: "no-period" }),
        line(`${base} (until 2026-12-30)`, NOW - 8 * DAY, {
          id: "expiring",
          permanent: undefined,
          expiresAtMs: Date.parse("2026-12-31T12:00:00Z"),
        }),
        line(base, NOW - 5 * DAY, { id: "shared", memory: "shared" }),
        line(`[Scope: service=vercel; account=acme] ${base}`, NOW - 4 * DAY, { id: "scoped" }),
      ],
      today: "2026-12-10",
      resolved: [],
      restored: () => false,
    }).candidates;
    assert.deepStrictEqual(
      found.map((candidate) => [candidate.line.id, candidate.reason, candidate.kept?.id]),
      [["old", "duplicate", "spaced"]],
    );
  });

  it("weighs the engine's expiry: copies with a different or unknown expiry are not duplicates", () => {
    const text = "Deploys to Vercel go through the land skill.";
    const ends = (id: string, expiresAtMs: number) =>
      line(text, NOW - DAY, { id, permanent: undefined, expiresAtMs });
    const found = detect([
      line(text, NOW - 9 * DAY, { id: "permanent-old" }),
      line(text, NOW - 8 * DAY, { id: "permanent-new" }),
      line(text, NOW - 7 * DAY, { id: "unknown-a", permanent: undefined }),
      line(text, NOW - 6 * DAY, { id: "unknown-b", permanent: undefined }),
      ends("ends-jan", Date.parse("2027-01-02T12:00:00Z")),
      ends("ends-feb", Date.parse("2027-02-02T12:00:00Z")),
    ]);
    assert.deepStrictEqual(found, [["permanent-old", "duplicate"]]);
  });

  it.effect("keeps the sourced copy, else the newest, and never removes the kept copy", () => {
    const text = "Deploys to Vercel go through the `land` skill.";
    const world = makeWorld([
      own("h-sourced", `[Source: Riley, Dec 1] ${text}`, NOW - 9 * DAY, "Riley, Dec 1"),
      own("h-new", text, NOW - DAY),
      own("h-mid", text, NOW - 3 * DAY),
    ]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* run(world.memory);
      assert.deepStrictEqual(world.h.retires.toSorted(), ["h-mid", "h-new"]);
      const sql = yield* SqlClient.SqlClient;
      const entries = yield* listCleanupEntries(sql, NICO_KEY);
      assert.isTrue(entries.every((entry) => entry.keptRef === "h-sourced"));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("judges every line a search round finds on its own, up to the round limit", () => {
    const claim = "Deploys to Vercel go through the `land` skill.";
    const world = makeWorld([
      ...Array.from({ length: 6 }, (_, index) => own(`h${index}`, claim, NOW - (index + 1) * DAY)),
      // Near copies a search shows too: a different expiry and a different path stay.
      own("h-expiring", `${claim} (until 2026-12-30)`, NOW - 20 * DAY),
      own("h-path", "Deploys to Vercel go through the `Land` skill.", NOW - 21 * DAY),
    ]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      // The listing shows the two newest copies; the rest sit behind a search's top 3.
      const report = yield* run(world.memory, { linesPerMemory: 2, searchLimit: 3 });
      assert.deepStrictEqual(world.h.retires.toSorted(), ["h1", "h2", "h3", "h4", "h5"]);
      assert.strictEqual(report.removed, 5);
      assert.isAtMost(report.memories[0]!.rounds, 5);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("stops at the round limit when a search keeps finding copies, and says so", () => {
    const claim = "Deploys to Vercel go through the `land` skill.";
    const world = makeWorld(
      [own("h-new", claim, NOW - DAY), own("h-old", claim, NOW - 2 * DAY)],
      [],
      {
        endless: true,
      },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const report = yield* run(world.memory, { perBotCap: 100, globalCap: 100, searchLimit: 3 });
      assert.strictEqual(report.memories[0]!.rounds, 5);
      assert.notInclude(world.h.retires, "h-new");
      assert.match(report.memories[0]!.notChecked.join("\n"), /round limit/u);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect(
    "skips a Bot by its name, title, project or an unclassified project, or the skip list",
    () =>
      Effect.gen(function* () {
        const thread = (id: string, title: string, config: Record<string, unknown> = {}) => ({
          id: ThreadId.make(id),
          title,
          archivedAt: null,
          deletedAt: null,
          lineage: { parentThreadId: null },
          botConfig: { enabled: true, muteChildren: false, ...config },
        });
        const project = (projectId: string) => ({ environmentId: "env:home", projectId });
        const threads = [
          thread("bot:sh-health", "SH Example Health"),
          thread("bot:intake", "Intake", { title: "Example Health intake assistant" }),
          thread("bot:cases", "Cases", { projects: [project("project:cases")] }),
          thread("bot:listed", "Listed"),
          // A project on a machine whose title cannot be read here: not classified, so skipped.
          thread("bot:linked", "Linked", {
            projects: [{ environmentId: "env:far", projectId: "project:far" }],
          }),
          // Open work that mentions Example Health does not make Nico a restricted Bot.
          thread("bot:nico", "Nico", {
            projects: [project("project:nuko")],
            goals: [{ text: "Hand the Example Health intake follow-up to SH" }],
          }),
        ];
        const result = yield* cleanupBots(
          {
            listBots: () => Effect.succeed(threads.map(({ id }) => ({ threadId: id }))),
            findThread: (id: ThreadId) =>
              Effect.succeed(threads.find((item) => item.id === id) ?? null),
          } as never,
          makeProjectTitleResolver({
            localEnvironmentId: "env:home",
            localTitles: new Map([
              ["project:cases", "Example Health cases"],
              ["project:nuko", "Nuko"],
            ]),
          }),
          new Set(["bot:listed"]),
        );
        assert.deepStrictEqual(
          result.bots.map((bot) => bot.name),
          ["Nico"],
        );
        assert.deepStrictEqual(result.skipped, [
          { name: "SH Example Health", reason: "restricted Bot" },
          { name: "Intake", reason: "restricted Bot" },
          { name: "Cases", reason: "restricted Bot" },
          { name: "Listed", reason: "skip list" },
          { name: "Linked", reason: "project not classified" },
        ]);
        assert.isNull(botCleanupSkipReason({ id: "bot:x", name: "Example Healthcare" }, new Set()));
        // With no skip terms set, no name restricts a Bot.
        assert.isNull(
          botCleanupSkipReason(
            { id: "bot:sh-health", name: "SH Example Health" },
            new Set(),
            configuredSkipTerms({}),
          ),
        );
      }),
  );

  it.effect("skips a line that names no work subject, and never counts or logs it", () => {
    const world = makeWorld([
      own("h-rule", "Riley prefers short answers (until 2026-12-01)", NOW - 20 * DAY),
      own(
        "h-health",
        "The Example Health Vercel intake board is frozen (until 2026-12-01)",
        NOW - 20 * DAY,
      ),
      // A backticked phrase alone names no tool.
      own("h-tick", "Answers use `the long form` here (until 2026-12-01)", NOW - 20 * DAY),
      own("h-work", "The Vercel release freeze is on (until 2026-12-01)", NOW - 20 * DAY),
    ]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      const report = yield* run(world.memory);
      assert.deepStrictEqual(world.h.retires, ["h-work"]);
      assert.strictEqual(report.memories[0]!.eligible, 1);
      assert.strictEqual(
        report.memories[0]!.charsRead,
        "The Vercel release freeze is on (until 2026-12-01)".length,
      );
      const logged = yield* sql<{
        readonly text: string;
      }>`SELECT text FROM nuko_memory_cleanup_entries`;
      assert.deepStrictEqual(
        logged.map((row) => row.text),
        ["The Vercel release freeze is on (until 2026-12-01)"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect(
    "logs a removal before the engine call and reconciles one whose answer was lost",
    () => {
      const text = "The Vercel release freeze is on (until 2026-12-01)";
      const stored = [own("h1", text, NOW - 20 * DAY)];
      const timedOut = makeWorld(stored, [], { lostAnswers: true });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const sql = yield* SqlClient.SqlClient;
        yield* run(timedOut.memory);
        // The engine invalidated the line, then its answers were lost: the entry waits as pending.
        const pending = (yield* listCleanupEntries(sql, NICO_KEY))[0]!;
        assert.strictEqual(pending.status, "pending");
        assert.strictEqual(pending.text, text);
        assert.strictEqual(pending.engineRef, "h1");
        assert.strictEqual(pending.untilDay, "2026-12-01");
        assert.strictEqual(pending.savedAtMs, NOW - 20 * DAY);
        // The next night reads the fact back by id: invalidated, so it was removed.
        yield* TestClock.setTime(NOW + DAY);
        const next = yield* run(makeWorld(stored).memory, { startedAt: isoAt(NOW + DAY) });
        assert.strictEqual(next.reconciled, 1);
        assert.strictEqual((yield* listCleanupEntries(sql, NICO_KEY))[0]!.status, "removed");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    },
  );

  it.effect("undo sets the same fact valid again, confirms it by id, once, and for good", () => {
    const text = "The Vercel release freeze is on (until 2026-12-05)";
    const stored = [own("h1", text, NOW - 8 * DAY)];
    const world = makeWorld(stored);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* run(world.memory);
      const entry = (yield* listCleanupEntries(sql, NICO_KEY))[0]!;
      assert.strictEqual(entry.hindsightBank, "bank-bot:nico");
      assert.strictEqual(stored[0]!.state, "invalidated");
      const [first, concurrent] = yield* Effect.all(
        [
          undoCleanupRemoval({ sql, memory: world.memory, entryId: entry.id }),
          undoCleanupRemoval({ sql, memory: world.memory, entryId: entry.id }),
        ],
        { concurrency: "unbounded" },
      );
      assert.sameMembers([first.kind, concurrent.kind], ["restored", "already_restored"]);
      // The same stored fact by id, valid again with its text: nothing was saved anew.
      assert.deepStrictEqual(stored, [{ ...own("h1", text, NOW - 8 * DAY), state: "valid" }]);
      const [removal, ...undos] = world.h.curations.map((item) => `${item.id} ${item.state}`);
      assert.strictEqual(removal, "h1 invalidated");
      assert.isNotEmpty(undos);
      assert.isTrue(undos.every((item) => item === "h1 valid"));
      assert.deepStrictEqual(world.g.curations, []);
      const again = yield* undoCleanupRemoval({ sql, memory: world.memory, entryId: entry.id });
      assert.strictEqual(again.kind, "already_restored");
      // A later night leaves the restored line alone.
      yield* TestClock.setTime(NOW + DAY);
      const next = yield* run(world.memory, { startedAt: isoAt(NOW + DAY) });
      assert.strictEqual(next.removed, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("a Bot's recent removals span its nights, and a restored line stays back", () => {
    const first = "The Vercel release freeze is on (until 2026-12-05)";
    const second = "The Netlify preview banner is on (until 2026-12-06)";
    const stored = [own("h1", first, NOW - 8 * DAY)];
    const world = makeWorld(stored);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const recent = Effect.map(listRecentCleanupEntries(sql, nico.id), (entries) =>
        entries.map(({ text, status }) => [text, status]),
      );
      yield* TestClock.setTime(NOW);
      yield* run(world.memory);
      stored.push(own("h2", second, NOW - 8 * DAY));
      yield* TestClock.setTime(NOW + DAY);
      yield* run(world.memory, { startedAt: isoAt(NOW + DAY) });
      assert.deepStrictEqual(yield* recent, [
        [second, "removed"],
        [first, "removed"],
      ]);
      assert.deepStrictEqual(yield* listRecentCleanupEntries(sql, "bot:other"), []);

      const [entry] = yield* listRecentCleanupEntries(sql, nico.id);
      yield* undoCleanupRemoval({ sql, memory: world.memory, entryId: entry!.id });
      yield* TestClock.setTime(NOW + 2 * DAY);
      yield* run(world.memory, { startedAt: isoAt(NOW + 2 * DAY) });
      assert.deepStrictEqual(yield* recent, [
        [second, "restored"],
        [first, "removed"],
      ]);

      yield* TestClock.setTime(NOW + 20 * DAY);
      assert.deepStrictEqual(yield* recent, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("a Bot lists its removals and puts one back, but never another Bot's", () => {
    const text =
      "[Scope: service=vercel; account=acme] The Vercel release freeze is on (until 2026-12-05)";
    const claim = "The Vercel release freeze is on";
    const stored = [own("h1", text, NOW - 8 * DAY)];
    const world = makeWorld(stored);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const removals = (bot: ThreadId, undo?: string) =>
        memoryRemovals({ sql, memory: world.memory, botThreadId: bot, undo });
      yield* TestClock.setTime(NOW);
      yield* run(world.memory);
      const [line] = (yield* removals(nico.id)).lines;
      assert.deepInclude(line!, { text, reason: "until-passed", backInMemory: false });

      const other = ThreadId.make("bot:other");
      assert.deepStrictEqual((yield* removals(other)).lines, []);
      const refused = yield* removals(other, line!.id).pipe(Effect.flip);
      assert.strictEqual(refused.code, "invalid_request");
      assert.strictEqual(stored[0]!.state, "invalidated");

      const forget = (account: string) =>
        recordForgetTombstone(
          { botThreadId: nico.id, claim, scope: { account }, reason: "Wrong." },
          sql,
        );
      yield* forget("globex");
      assert.lengthOf((yield* removals(nico.id)).lines, 1);
      yield* forget("acme");
      assert.deepStrictEqual((yield* removals(nico.id)).lines, []);
      assert.strictEqual((yield* removals(nico.id, line!.id).pipe(Effect.flip)).code, refused.code);
      assert.strictEqual(stored[0]!.state, "invalidated");
      resetMemoryControlStoreForTest();

      assert.isTrue((yield* removals(nico.id, line!.id)).lines[0]!.backInMemory);
      assert.strictEqual(stored[0]!.state, "valid");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("undo says unavailable and leaves the entry when the fact is gone", () => {
    const text = "The Vercel release freeze is on (until 2026-12-05)";
    const stored = [own("h1", text, NOW - 8 * DAY)];
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* run(makeWorld(stored).memory);
      const entry = (yield* listCleanupEntries(sql, NICO_KEY))[0]!;
      const gone = makeWorld(stored, [], { missing: new Set(["h1"]) });
      const result = yield* undoCleanupRemoval({ sql, memory: gone.memory, entryId: entry.id });
      assert.deepStrictEqual(
        result.kind === "unavailable" ? result.message : result.kind,
        "unavailable: the fact is gone",
      );
      assert.strictEqual((yield* listCleanupEntries(sql, NICO_KEY))[0]!.status, "removed");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("undo writes nothing when the memory's bank changed, and says so", () => {
    const text = "The Vercel release freeze is on (until 2026-12-05)";
    const world = makeWorld([own("h1", text, NOW - 8 * DAY)]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* run(world.memory);
      const entry = (yield* listCleanupEntries(sql, NICO_KEY))[0]!;
      const moved = makeWorld([], [], { bank: "bank-renamed" });
      const result = yield* undoCleanupRemoval({ sql, memory: moved.memory, entryId: entry.id });
      assert.deepStrictEqual(
        result.kind === "unavailable" ? result.message : result.kind,
        "unavailable: bank changed",
      );
      assert.deepStrictEqual(moved.h.curations, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect(
    "cleans and restores Graphiti lines with full Undo parity, and reports GRAPHITI_NOT_CLEANED when Graphiti lacks list support",
    () => {
      const text = "The Vercel release freeze is on (until 2026-12-01)";
      const world = makeWorld([], [own("g1", text, NOW - 20 * DAY)]);
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const sql = yield* SqlClient.SqlClient;
        const report = yield* run(world.memory);
        assert.deepStrictEqual(world.g.retires, ["g1"]);
        assert.strictEqual(report.memories[0]!.eligible, 1);
        assert.strictEqual(report.removed, 1);
        assert.notInclude(report.notChecked, GRAPHITI_NOT_CLEANED);

        // Undo restores the Graphiti fact under the same write-ahead contract.
        const entry = (yield* listCleanupEntries(sql, NICO_KEY))[0]!;
        assert.strictEqual(entry.engine, "graphiti");
        const undone = yield* undoCleanupRemoval({ sql, memory: world.memory, entryId: entry.id });
        assert.strictEqual(undone.kind, "restored");

        // Legacy Graphiti engine without list/locate still surfaces GRAPHITI_NOT_CLEANED cleanly.
        const hOnly = fakeEngine("hindsight", []);
        const legacyGraphiti: MemoryEngine = {
          name: "graphiti",
          recall: () => Effect.succeed({ groups: [], unavailable: [], down: false }),
        };
        const legacyMemory = BotMemory.make(
          {},
          (threadId) => Effect.succeed(threadId === nico.id ? ({} as ThreadBotConfig) : undefined),
          { engines: [hOnly.engine, legacyGraphiti] },
        );
        const legacyReport = yield* run(legacyMemory, { night: "2026-12-10-legacy-g" });
        assert.include(legacyReport.notChecked, GRAPHITI_NOT_CLEANED);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    },
  );

  it.effect("says the day-review check did not run when there is no day review table", () => {
    const world = makeWorld([]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE IF EXISTS nuko_day_reviews`;
      const report = yield* run(world.memory, { resolved: undefined });
      assert.match(report.notChecked.join("\n"), /day-review check not run: .*nuko_day_reviews/u);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect(
    "keeps its lease while a removal's outcome is unknown, then a later run settles it",
    () => {
      const text = "The Vercel release freeze is on (until 2026-12-01)";
      const stored = [own("h1", text, NOW - 20 * DAY)];
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const sql = yield* SqlClient.SqlClient;
        // A run invalidated the line and lost every answer: it does not give its lease up.
        yield* run(makeWorld(stored, [], { lostAnswers: true }).memory);
        const blocked = yield* run(makeWorld(stored).memory, { night: "2026-12-10-manual-1" });
        assert.match(blocked.notChecked.join("\n"), /holds the lease/u);
        assert.strictEqual(blocked.reconciled, 0);
        assert.strictEqual((yield* listCleanupEntries(sql, NICO_KEY))[0]!.status, "pending");
        // Its lease lapsed: the next run reads the fact back by id and settles the entry.
        yield* TestClock.setTime(NOW + CLEANUP_LEASE_MS + 1);
        const next = yield* run(makeWorld(stored).memory, { night: "2026-12-10-manual-2" });
        assert.strictEqual(next.reconciled, 1);
        assert.strictEqual((yield* listCleanupEntries(sql, NICO_KEY))[0]!.status, "removed");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    },
  );

  it.effect("writes a log entry only while it holds the lease", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* run(makeWorld([]).memory);
      assert.isTrue((yield* acquireCleanupLease(sql, "other-run", NOW)).held);
      const reserved = yield* reserveCleanupEntry(
        sql,
        {
          id: "mc_test",
          nightKey: NICO_KEY,
          capNight: "2026-12-10",
          capOwner: nico.id,
          occurrenceId: "occ-1",
          botThreadId: nico.id,
          botName: "Nico",
          engine: "hindsight",
          memory: "own",
          engineRef: "h1",
          text: "The Vercel release freeze is on",
          source: null,
          savedAtMs: null,
          expiresAtMs: null,
          untilDay: null,
          reason: "until-passed",
          detail: "",
          keptRef: null,
          keptText: null,
          removedAt: NOW_ISO,
          ownerId: "this-run",
          engineDestination: null,
          hindsightBank: null,
        },
        { perOwner: 20, global: 60 },
        { ownerId: "this-run", nowMs: NOW },
      );
      assert.strictEqual(reserved, "lease-lost");
      assert.deepStrictEqual(yield* listCleanupEntries(sql, NICO_KEY), []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("counts a removal whose outcome is unknown against --limit", () => {
    const world = makeWorld(
      [
        own("h1", "The first Vercel freeze is on (until 2026-12-01)", NOW - 20 * DAY),
        own("h2", "The second Vercel freeze is on (until 2026-12-02)", NOW - 21 * DAY),
      ],
      [],
      { lostAnswers: true },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const report = yield* run(world.memory, { limit: 1 });
      assert.deepStrictEqual(world.h.retires, ["h1"]);
      assert.deepStrictEqual(
        report.memories[0]!.outcomes.map((outcome) => outcome.status),
        ["pending"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("chooses the kept copy again among copies a search finds, and never removes it", () => {
    const text = "Deploys to Vercel go through the land skill.";
    const world = makeWorld([
      own("h-new", text, NOW - DAY),
      own("h-mid", text, NOW - 3 * DAY),
      own("h-sourced", `[Source: Riley, Dec 1] ${text}`, NOW - 9 * DAY, "Riley, Dec 1"),
    ]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      // The listing shows the two newest; the sourced copy turns up on a search round.
      yield* run(world.memory, { linesPerMemory: 2 });
      assert.deepStrictEqual(world.h.retires, ["h-mid"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("leaves a duplicate when the copy to keep is gone right before the removal", () => {
    const text = "Deploys to Vercel go through the land skill.";
    const world = makeWorld(
      [own("h-new", text, NOW - DAY), own("h-old", text, NOW - 2 * DAY)],
      [],
      { missing: new Set(["h-new"]) },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const report = yield* run(world.memory);
      assert.deepStrictEqual(world.h.retires, []);
      assert.match(report.memories[0]!.notChecked.join("\n"), /kept copy gone/u);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("leaves a duplicate when the kept copy was edited since it was listed", () => {
    const text = "Deploys to Vercel go through the land skill.";
    const world = makeWorld(
      [own("h-new", text, NOW - DAY), own("h-old", text, NOW - 2 * DAY)],
      [],
      { edited: new Map([["h-new", "Deploys to Vercel go through the land skill, then QA."]]) },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const report = yield* run(world.memory);
      assert.deepStrictEqual(world.h.retires, []);
      assert.match(report.memories[0]!.notChecked.join("\n"), /no longer qualified/u);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("searches a partial listing for contradictions before its first removal", () => {
    const world = makeWorld(
      [
        own("h-listed", "The Vercel release freeze is on (until 2026-12-01)", NOW - DAY),
        own("h-denies", "The Vercel release freeze is not on", NOW - 3 * DAY),
      ],
      [],
      { searchAll: true },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      // Only the newest line is listed; the line that contradicts it sits past the listing.
      yield* run(world.memory, { linesPerMemory: 1 });
      assert.deepStrictEqual(world.h.retires, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("counts the caps in the database, so a retry the same night cannot pass them", () => {
    const world = makeWorld([
      own("h1", "The first Vercel freeze is on (until 2026-12-01)", NOW - 20 * DAY),
      own("h2", "The second Vercel freeze is on (until 2026-12-02)", NOW - 20 * DAY),
      own("h3", "The third Vercel freeze is on (until 2026-12-03)", NOW - 20 * DAY),
    ]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const first = yield* run(world.memory, { perBotCap: 2 });
      assert.strictEqual(first.removed, 2);
      assert.strictEqual(first.capped, 1);
      // A hand run the same night has its own key but counts on the same night's caps.
      const retry = yield* run(world.memory, { perBotCap: 2, night: "2026-12-10-manual-1" });
      assert.strictEqual(retry.removed, 0);
      assert.strictEqual(retry.capped, 1);
      assert.strictEqual(world.h.retires.length, 2);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("the dry run writes nothing and shows what later search rounds would remove", () => {
    const claim = "Deploys to Vercel go through the `land` skill.";
    const world = makeWorld(
      Array.from({ length: 6 }, (_, index) => own(`h${index}`, claim, NOW - (index + 1) * DAY)),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      const before = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master`;
      const report = yield* run(world.memory, {
        mode: "dry-run",
        linesPerMemory: 2,
        searchLimit: 2,
      });
      const after = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master`;
      assert.deepStrictEqual(after, before);
      assert.deepStrictEqual(world.h.retires, []);
      const outcomes = report.memories[0]!.outcomes;
      assert.deepStrictEqual(outcomes.map((outcome) => outcome.candidate.line.id).toSorted(), [
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
      ]);
      assert.isTrue(outcomes.some((outcome) => outcome.round >= 2));
      assert.isTrue(outcomes.every((outcome) => outcome.status === "would-remove"));
      assert.deepStrictEqual(report.memories[0]!.candidatesByReason, {
        "until-passed": 0,
        "day-review": 0,
        duplicate: 5,
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });
  it.effect(
    "leaves a candidate in place when its contradiction search fails on a partial listing",
    () => {
      const world = makeWorld(
        [
          own("h-listed", "The Vercel release freeze is on (until 2026-12-01)", NOW - DAY),
          own("h-older", "Railway deploys go through the CLI.", NOW - 3 * DAY),
        ],
        [],
        { searchFails: true },
      );
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        // The listing is truncated, and the recall that would look past it answers 503: unknown.
        const report = yield* run(world.memory, { linesPerMemory: 1 });
        assert.deepStrictEqual(world.h.retires, []);
        assert.match(report.memories[0]!.notChecked.join("\n"), /contradiction search failed/u);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    },
  );

  it.effect("a line found by a later search needs its own successful contradiction search", () => {
    const first = "The Vercel release freeze is on (until 2026-12-01)";
    const second = "The Railway release freeze is on (until 2026-12-02)";
    const world = makeWorld(
      [own("h-first", first, NOW - DAY), own("h-second", second, NOW - 2 * DAY)],
      [],
      { searchAll: true, searchFailsFor: new Set([second]) },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      // Truncated listing: only the first line is listed; its search finds the second, whose own
      // contradiction search answers 503, so it stays.
      yield* run(world.memory, { linesPerMemory: 1 });
      assert.deepStrictEqual(world.h.retires, ["h-first"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect("undo says busy and writes nothing while a live cleanup run holds the lease", () => {
    const text = "The Vercel release freeze is on (until 2026-12-05)";
    const stored = [own("h1", text, NOW - 8 * DAY)];
    const world = makeWorld(stored);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* run(world.memory);
      const entry = (yield* listCleanupEntries(sql, NICO_KEY))[0]!;
      assert.isTrue((yield* acquireCleanupLease(sql, "live-run", NOW)).held);
      const result = yield* undoCleanupRemoval({ sql, memory: world.memory, entryId: entry.id });
      assert.strictEqual(result.kind, "busy");
      assert.deepStrictEqual(
        world.h.curations.map((item) => item.state),
        ["invalidated"],
      );
      assert.strictEqual((yield* listCleanupEntries(sql, NICO_KEY))[0]!.status, "removed");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  });

  it.effect(
    "reconciles at most five pending entries a run, least recently checked first, keeping the rest charged",
    () => {
      const stored = Array.from({ length: 7 }, (_, index) => ({
        ...own(`h${index}`, `The Vercel freeze ${index} is on`, NOW - 20 * DAY),
        state: "invalidated" as const,
      }));
      // h0 is gone: its outcome stays unknown, so it stays pending and charged.
      const world = makeWorld(stored, [], { missing: new Set(["h0"]) });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const sql = yield* SqlClient.SqlClient;
        yield* run(makeWorld([]).memory);
        assert.isTrue((yield* acquireCleanupLease(sql, "old-run", NOW)).held);
        for (const [index, line] of stored.entries()) {
          yield* reserveCleanupEntry(
            sql,
            {
              id: `mc_${index}`,
              nightKey: NICO_KEY,
              capNight: "2026-12-10",
              capOwner: nico.id,
              occurrenceId: "occ-old",
              botThreadId: nico.id,
              botName: "Nico",
              engine: "hindsight",
              memory: "own",
              engineRef: line.id,
              text: line.text,
              source: null,
              savedAtMs: null,
              expiresAtMs: null,
              untilDay: null,
              reason: "until-passed",
              detail: "",
              keptRef: null,
              keptText: null,
              removedAt: isoAt(NOW + index),
              ownerId: "old-run",
              engineDestination: "https://hindsight.invalid/",
              hindsightBank: "bank-bot:nico",
            },
            { perOwner: 20, global: 60 },
            { ownerId: "old-run", nowMs: NOW },
          );
        }
        const statuses = Effect.map(listCleanupEntries(sql, NICO_KEY), (entries) =>
          entries.map((entry) => `${entry.engineRef} ${entry.status}`),
        );
        yield* TestClock.setTime(NOW + CLEANUP_LEASE_MS + 1);
        const first = yield* run(world.memory, { night: "2026-12-10-manual-1" });
        assert.strictEqual(first.reconciled, 4);
        assert.match(first.notChecked.join("\n"), /more pending entries remain/u);
        assert.deepStrictEqual(yield* statuses, [
          "h0 pending",
          "h1 removed",
          "h2 removed",
          "h3 removed",
          "h4 removed",
          "h5 pending",
          "h6 pending",
        ]);
        // The next run starts with the entries never checked, then the one checked longest ago.
        const second = yield* run(world.memory, { night: "2026-12-10-manual-2" });
        assert.strictEqual(second.reconciled, 2);
        assert.deepStrictEqual((yield* statuses).slice(5), ["h5 removed", "h6 removed"]);
        assert.strictEqual((yield* statuses)[0], "h0 pending");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    },
  );

  it("--allow-bot counts only that Bot's unreadable projects as classified, and still checks Example Health", () => {
    const described = [
      { threadId: nico.id, id: nico.id, name: "Nico", projects: [{ id: "p-linked" }] },
      { threadId: ThreadId.make("bot:ops"), id: "bot:ops", name: "Ops", projects: [{ id: "p2" }] },
      {
        threadId: ThreadId.make("bot:health"),
        id: "bot:health",
        name: "Example Health Intake",
        projects: [{ id: "p3" }],
      },
    ];
    const allowance = allowUnclassifiedProjects(described, new Set([nico.id, "bot:health"]));
    assert.deepStrictEqual(allowance.allowed, ["Nico", "Example Health Intake"]);
    assert.deepStrictEqual(partitionCleanupBots(allowance.bots, new Set()), {
      bots: [nico],
      skipped: [
        { name: "Ops", reason: "project not classified" },
        { name: "Example Health Intake", reason: "restricted Bot" },
      ],
    });
  });

  it("clusters semantic near-duplicate paraphrases without merging contradicting facts", () => {
    const baseLine = (id: string, text: string, engine: EngineName = "graphiti"): CleanupLine => ({
      engine,
      memory: "own",
      id,
      text,
      permanent: true,
      savedAt: NOW - 3_600_000,
    });
    const clusters = findSemanticNearDuplicateClusters([
      baseLine(
        "g-1",
        "[Scope: service=GitHub] Staging worker containers currently deploy to Fly.io ord region with canary readiness probes.",
      ),
      baseLine(
        "g-2",
        "[Scope: service=GitHub] Staging worker containers deploy to Fly.io ord region with canary readiness probes.",
      ),
      baseLine(
        "g-3",
        "[Scope: service=GitHub] Staging worker containers do not deploy to Fly.io ord region with canary readiness probes.",
      ),
    ]);
    assert.strictEqual(clusters.length, 1);
    assert.strictEqual(clusters[0]?.nearDuplicates.length, 1);
    assert.strictEqual(clusters[0]?.nearDuplicates[0]?.line.id, "g-2");
  });
});

it("reads a deadline's day from its day-end, and a timed expiry from its own date", () => {
  const line = (expiresAtMs: number) => ({ expiresAtMs }) as CleanupLine;
  assert.strictEqual(endDay(line(isoDayEndMs("2026-12-10")!)), "2026-12-10");
  // A transient status saved Dec 10 at 16:00 UTC expires 24 hours later, not on Dec 10.
  assert.strictEqual(endDay(line(Date.parse("2026-12-11T16:00:00.000Z"))), "2026-12-11");
});
