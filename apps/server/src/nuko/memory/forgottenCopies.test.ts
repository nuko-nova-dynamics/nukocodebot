import * as NodeSqlite from "node:sqlite";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";

import type { RsiLiveEvalPayload } from "../rsi/liveReplay.ts";
import {
  deleteForgottenRecallCases,
  encodeRsiJson,
  ensureRsiTables,
  upsertLiveEvalCase,
} from "../rsi/store.ts";
import * as BotMemory from "./BotMemory.ts";
import type { MemoryEngine } from "./engines.ts";
import {
  attachMemoryControlStore,
  formatForgetTombstonesForCompaction,
  listActiveControlRules,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";
import {
  attachRecallPromotionStore,
  listRecallPromotionCandidates,
  persistRecallPromotionStats,
  recordRecallPromotionHitsSync,
  resetRecallPromotionStoreForTest,
} from "./recallPromotion.ts";
import { parseScopedMemory, scopesEqualForRetire } from "./scope.ts";

const botId = ThreadId.make("forgotten-copies-bot");
const otherBot = ThreadId.make("forgotten-copies-other-bot");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };
const NOW = "2026-12-22T12:00:00.000Z";

const forgotten = "The greenhouse alarm calls extension 4410 after 9 PM.";
const similar = "The greenhouse alarm calls extension 4420 after 9 PM.";
const related = "The greenhouse alarm calls another extension after dark.";

const saysSame = (a: string, b: string) =>
  a.toLowerCase().replace(/\.$/u, "") === b.toLowerCase().replace(/\.$/u, "");

const engineHolding = (held: Array<string>): MemoryEngine => ({
  name: "hindsight",
  recall: () => Effect.succeed({ groups: [], down: false, unavailable: [] }),
  retire: (_bot, memory, quote, _reason, options) =>
    Effect.gen(function* () {
      const lines = memory === "own" ? held.map(parseScopedMemory) : [];
      const candidates = lines.map(({ scope, body }) => ({
        scope,
        sameWords: saysSame(body, parseScopedMemory(quote).body),
      }));
      const named =
        options?.resolveQuote === undefined
          ? { kind: "quote" as const, text: quote }
          : yield* options.resolveQuote(candidates);
      if (named.kind === "stop") return { retired: [], failure: named.failure };
      const retired = lines.filter(
        ({ scope, body }) =>
          saysSame(body, parseScopedMemory(named.text).body) &&
          scopesEqualForRetire(scope, parseScopedMemory(named.text).scope),
      );
      for (const line of retired) held.splice(lines.indexOf(line), 1);
      return { retired: retired.map(({ body }) => body) };
    }),
});

const withStores = <A, E>(
  run: (input: {
    readonly sql: SqlClient.SqlClient;
    readonly held: Array<string>;
    readonly forget: (line: string) => ReturnType<BotMemory.BotMemory["Service"]["forget"]>;
    readonly warnings: ReadonlyArray<string>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* attachMemoryControlStore(sql);
    yield* attachRecallPromotionStore(sql);
    const held: string[] = [];
    const memory = BotMemory.make({}, () => Effect.succeed(botConfig), {
      engines: [engineHolding(held)],
    });
    const warnings: string[] = [];
    const logger = Logger.make((entry) => void warnings.push(String(entry.message)));
    return yield* run({
      sql,
      held,
      forget: (line) =>
        memory.forget(botId, line, "The extension changed.", { quoteMayOmitScope: true }),
      warnings,
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        resetMemoryControlStoreForTest();
        resetRecallPromotionStoreForTest();
      }),
    ),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Effect.scoped,
  );

const addCase = (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  id: string,
  payload: RsiLiveEvalPayload,
) =>
  upsertLiveEvalCase(sql, {
    id,
    botThreadId: bot,
    domain: payload.kind === "memory_recall" ? "memory" : "behavior",
    source: payload.kind === "memory_recall" ? "recall_miss" : "owner_correction",
    fingerprint: id,
    summary: id,
    payload,
    nowIso: NOW,
  });

const recallCase = (query: string, ...lines: ReadonlyArray<string>): RsiLiveEvalPayload => ({
  kind: "memory_recall",
  query,
  candidates: lines.map((text, index) => ({
    id: `m-${index}`,
    text,
    engine: "hindsight",
    memory: "own",
  })),
  expectedIncludedIds: ["m-0"],
  expectedExcludedIds: [],
  maxAllowedChars: 1_600,
});

const addStats = (sql: SqlClient.SqlClient, bot: ThreadId, ...lines: ReadonlyArray<string>) =>
  persistRecallPromotionStats(
    recordRecallPromotionHitsSync({
      botThreadId: bot,
      query: "greenhouse alarm",
      matches: lines.map((text) => ({ text, engine: "hindsight" })),
      nowMs: Date.parse(NOW),
    }),
    sql,
  );

const caseIds = (sql: SqlClient.SqlClient) =>
  sql<{ readonly id: string }>`SELECT id FROM nuko_rsi_live_eval_cases ORDER BY id`.pipe(
    Effect.map((rows) => rows.map(({ id }) => id)),
  );

const statLines = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<{ readonly claim_text: string }>`
    SELECT claim_text FROM nuko_memory_recall_stats WHERE bot_thread_id = ${bot} ORDER BY rowid
  `.pipe(Effect.map((rows) => rows.map(({ claim_text }) => claim_text)));

const trackedLines = (bot: ThreadId) =>
  listRecallPromotionCandidates(bot, {
    minScore: 0,
    minRecalls: 1,
    limit: 20,
    nowMs: Date.parse(NOW),
  }).map(({ stat }) => stat.claimText);

it.effect("deletes only the forgetting Bot's copies of the forgotten fact", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      yield* addCase(sql, botId, "line", recallCase("alarm phone", similar, forgotten));
      yield* addCase(sql, botId, "question", recallCase(`Is it true? ${forgotten}`, similar));
      yield* addCase(sql, botId, "similar", recallCase("alarm phone", similar, related));
      yield* addCase(sql, botId, "owner-correction", {
        kind: "owner_correction",
        correctionText: `Never tell guests this: ${forgotten}`,
        topicTokens: ["greenhouse", "alarm"],
      });
      yield* addCase(sql, botId, "owner-source", recallCase("alarm phone", forgotten));
      yield* sql`
        UPDATE nuko_rsi_live_eval_cases SET source = 'owner_correction' WHERE id = 'owner-source'
      `;
      yield* addCase(sql, otherBot, "other-bot", recallCase("alarm phone", forgotten));
      const dated = `${forgotten} | When: 2026-12-10`;
      yield* addStats(sql, botId, forgotten, dated, similar, related);
      yield* addStats(sql, otherBot, forgotten);

      const receipt = yield* forget(forgotten);

      expect(receipt).toEqual({ forgotten: [], unavailable: [] });
      expect(yield* caseIds(sql)).toEqual([
        "other-bot",
        "owner-correction",
        "owner-source",
        "similar",
      ]);
      expect(yield* statLines(sql, botId)).toEqual([similar, related]);
      expect(trackedLines(botId).toSorted()).toEqual([similar, related].toSorted());
      expect(yield* statLines(sql, otherBot)).toEqual([forgotten]);
      expect(trackedLines(otherBot)).toEqual([forgotten]);
    }),
  ),
);

const main = `[Scope: service=Main alarm] ${forgotten}`;
const backup = `[Scope: service=Backup alarm] ${forgotten}`;

it.effect.each([{ table: "nuko_rsi_live_eval_cases" }, { table: "nuko_memory_recall_stats" }])(
  "keeps another service's copies when a quote without a service is retried after $table failed",
  ({ table }) =>
    withStores(({ sql, held, forget }) =>
      Effect.gen(function* () {
        held.push(main);
        yield* addCase(sql, botId, "main", recallCase("alarm phone", main));
        yield* addCase(sql, botId, "backup", recallCase("alarm phone", backup));
        yield* addStats(sql, botId, main, backup);
        for (const claim of [forgotten, main, backup]) {
          yield* sql`
            INSERT INTO nuko_rsi_knowledge ${sql.insert({
              id: claim,
              bot_thread_id: botId,
              scope: "private",
              topic: "alarm phone",
              claim,
              evidence_json: "[]",
              source_type: "owner",
              confidence: 0.9,
              verified_at: NOW,
              created_at: NOW,
              updated_at: NOW,
            })}
          `;
        }
        yield* sql.unsafe(
          `CREATE TRIGGER refuse BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
        );

        const first = yield* forget(forgotten);
        expect(first.forgotten).toEqual([{ engine: "hindsight", memory: "own", text: main }]);
        expect(first.unavailable).toHaveLength(1);
        yield* sql.unsafe("DROP TRIGGER refuse");
        resetMemoryControlStoreForTest();
        yield* attachMemoryControlStore(sql);

        expect(yield* forget(forgotten)).toEqual({ forgotten: [], unavailable: [] });

        expect(yield* caseIds(sql)).toEqual(["backup"]);
        expect(yield* statLines(sql, botId)).toEqual([backup]);
        const rules = listActiveControlRules(botId, { modes: ["forget"] });
        expect(rules.map(({ scope }) => scope)).toEqual([undefined, { service: "Main alarm" }]);
        expect(yield* sql`SELECT claim FROM nuko_rsi_knowledge WHERE status = 'active'`).toEqual([
          { claim: backup },
        ]);
      }),
    ),
);

it.effect("saves no wider rule when a line longer than a rule keeps is forgotten again", () =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      const long = `${"The irrigation controller waters bed seven at dawn. ".repeat(24)}Ask Robin.`;
      held.push(`[Scope: service=Main alarm] ${long}`);
      const other = `[Scope: service=Backup alarm] ${long}`.slice(0, 380);
      yield* addCase(sql, botId, "backup", recallCase("irrigation", other));
      yield* forget(long);
      yield* forget(long);
      expect(yield* caseIds(sql)).toEqual(["backup"]);
      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(rules.map(({ scope }) => scope)).toEqual([undefined, { service: "Main alarm" }]);
      expect(formatForgetTombstonesForCompaction(rules)?.match(/bed seven/gu)).toHaveLength(1);
    }),
  ),
);

it.effect.each([{ word: "greenhouse" }, { word: "irrigation controller" }])(
  "deletes only exact copies of the general text $word, and says so",
  ({ word }) =>
    withStores(({ sql, forget }) =>
      Effect.gen(function* () {
        const mentions = `The ${word} calls extension 4420 after 9 PM.`;
        yield* addCase(sql, botId, "exact", recallCase("alarm phone", `${word}.`));
        yield* addCase(sql, botId, "mentions", recallCase("alarm phone", mentions));
        yield* addStats(sql, botId, `${word}.`, mentions);

        expect((yield* forget(word)).unavailable).toEqual([
          "Forgotten, but other copies that mention it, kept for evaluation or recall statistics, were not deleted because the text is too general; quote the whole line to delete its copies.",
        ]);

        expect(yield* caseIds(sql)).toEqual(["mentions"]);
        expect(yield* statLines(sql, botId)).toEqual([mentions]);
        expect((yield* forget(word)).unavailable).toHaveLength(1);
        expect((yield* forget(mentions)).unavailable).toEqual([]);
        expect(yield* caseIds(sql)).toEqual([]);
        expect((yield* forget(word)).unavailable).toEqual([]);
      }),
    ),
);

it.effect("keeps longer lines when the engine writes a general word with a capital", () =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      held.push("Greenhouse");
      yield* addCase(sql, botId, "mentions", recallCase("alarm phone", forgotten));
      yield* addCase(sql, botId, "exact", recallCase("alarm phone", "Greenhouse"));

      expect((yield* forget("greenhouse")).forgotten).toHaveLength(1);

      expect(yield* caseIds(sql)).toEqual(["mentions"]);
    }),
  ),
);

it.effect("keeps another service's copies when a fact with another operator is retried", () =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      const below = "Alert when the latency < 500 ms";
      const above = "Alert when the latency > 500 ms";
      const other = `[Scope: service=Backup alarm] ${above}`;
      yield* forget(`[Scope: service=Main alarm] ${below}`);
      held.push(`[Scope: service=Main alarm] ${above}`);
      yield* addCase(sql, botId, "main", recallCase("latency", held[0]!));
      yield* addCase(sql, botId, "backup", recallCase("latency", other));
      yield* sql.unsafe(
        "CREATE TRIGGER refuse BEFORE DELETE ON nuko_rsi_live_eval_cases BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
      expect((yield* forget(above)).unavailable).toHaveLength(1);
      yield* sql.unsafe("DROP TRIGGER refuse");
      resetMemoryControlStoreForTest();
      yield* attachMemoryControlStore(sql);

      expect((yield* forget(above)).unavailable).toEqual([]);

      expect(yield* caseIds(sql)).toEqual(["backup"]);
    }),
  ),
);

it.effect("still deletes lines that hold a forgotten name or address", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      yield* addCase(sql, botId, "name", recallCase("who", "Call Robin Alvarez after 9 PM."));
      yield* addCase(sql, botId, "address", recallCase("who", "Write to desk@example.com."));

      expect((yield* forget("Robin Alvarez")).unavailable).toEqual([]);
      expect((yield* forget("desk@example.com")).unavailable).toEqual([]);

      expect(yield* caseIds(sql)).toEqual([]);
    }),
  ),
);

it.effect("tells two facts apart that differ only in an operator", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      const below = "Alert when the latency < 500 ms";
      const above = "Alert when the latency > 500 ms";
      yield* addCase(sql, botId, "above", recallCase("latency", above));
      yield* addStats(sql, botId, above);
      yield* forget(below);
      expect(yield* caseIds(sql)).toEqual(["above"]);
      expect(yield* statLines(sql, botId)).toEqual([above]);

      yield* addCase(sql, botId, "below", recallCase("latency", below));
      yield* forget(above);
      expect(yield* caseIds(sql)).toEqual(["below"]);
      expect(yield* statLines(sql, botId)).toEqual([]);
    }),
  ),
);

it.effect("deletes a line without spaces that is exactly as long as the limit", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      const link = "https://example.com/".padEnd(380, "a1");
      yield* addCase(sql, botId, "link", recallCase("link", link));

      yield* forget(link);

      expect(yield* caseIds(sql)).toEqual([]);
    }),
  ),
);

it.effect("leaves the same words said about another service", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      yield* addCase(sql, botId, "main", recallCase("alarm phone", main));
      yield* addCase(sql, botId, "backup", recallCase("alarm phone", backup));
      yield* addStats(sql, botId, main, backup);

      yield* forget(main);

      expect(yield* caseIds(sql)).toEqual(["backup"]);
      expect(yield* statLines(sql, botId)).toEqual([backup]);
    }),
  ),
);

it.effect("leaves lines that only mention a forgotten word", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      yield* addCase(sql, botId, "mentions", recallCase("alarm phone", similar));
      yield* addStats(sql, botId, similar);

      yield* forget("alarm");
      yield* forget("4420");

      expect(yield* caseIds(sql)).toEqual(["mentions"]);
      expect(yield* statLines(sql, botId)).toEqual([similar]);
    }),
  ),
);

it.effect("leaves copies of facts that were forgotten earlier", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      yield* forget(similar);
      yield* addCase(sql, botId, "earlier", recallCase("alarm phone", similar));
      yield* addStats(sql, botId, similar);

      yield* forget(forgotten);

      expect(yield* caseIds(sql)).toEqual(["earlier"]);
      expect(yield* statLines(sql, botId)).toEqual([similar]);
    }),
  ),
);

it.effect("deletes a copy that was cut in the middle of a word", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      const long = `East: ${"The irrigation controller waters bed seven at dawn and bed nine at dusk. ".repeat(8)}Ask Robin.`;
      yield* addCase(sql, botId, "cut", recallCase("irrigation", long.slice(0, 380)));
      yield* addStats(sql, botId, long);
      expect([long[379], long[380], long[499], long[500]].join("")).toMatch(/^\w{4}$/u);

      yield* forget(long);

      expect(yield* caseIds(sql)).toEqual([]);
      expect(yield* statLines(sql, botId)).toEqual([]);
    }),
  ),
);

it.effect.each([{ cutAt: 280 }, { cutAt: 380 }, { cutAt: 500 }])(
  "leaves a line of exactly $cutAt characters that ends in another number",
  ({ cutAt }) =>
    withStores(({ sql, forget }) =>
      Effect.gen(function* () {
        const ending = (extension: string) => ` alarm calls extension ${extension}`;
        const start = "The greenhouse irrigation controller has a long description here. ".repeat(
          9,
        );
        const line = (extension: string) =>
          `${start.slice(0, cutAt - ending(extension).length - 1)}x${ending(extension)}`;
        expect(line("4420")).toHaveLength(cutAt);
        yield* addCase(sql, botId, "line", recallCase("alarm phone", line("4420")));
        yield* addCase(sql, botId, "question", recallCase(line("4420"), similar));
        yield* addStats(sql, botId, line("4420"));

        yield* forget(line("4410"));

        expect(yield* caseIds(sql)).toEqual(["line", "question"]);
        expect(yield* statLines(sql, botId)).toEqual([line("4420")]);
      }),
    ),
);

it.effect("leaves a case that was replaced after it was read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = `${yield* fs.makeTempDirectoryScoped()}/cases.sqlite`;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRsiTables(sql);
      yield* addCase(sql, botId, "same-question", recallCase("alarm phone", forgotten));
      const other = new NodeSqlite.DatabaseSync(filename);
      yield* deleteForgottenRecallCases(sql, botId, (text) => {
        other
          .prepare("UPDATE nuko_rsi_live_eval_cases SET payload_json = ?")
          .run(encodeRsiJson(recallCase("alarm phone", similar)));
        return text === forgotten;
      });
      other.close();
      expect(yield* caseIds(sql)).toEqual(["same-question"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each([
  { table: "nuko_rsi_live_eval_cases", cases: ["line"], stats: [] },
  { table: "nuko_memory_recall_stats", cases: [], stats: [forgotten] },
])(
  "still forgets, and tells the Bot to retry, when $table cannot be cleaned",
  ({ table, cases, stats }) =>
    withStores(({ sql, forget, warnings }) =>
      Effect.gen(function* () {
        yield* addCase(sql, botId, "line", recallCase("alarm phone", forgotten));
        yield* addStats(sql, botId, forgotten);
        yield* sql.unsafe(
          `CREATE TRIGGER refuse BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
        );

        const receipt = yield* forget(forgotten);

        expect(receipt.unavailable).toEqual([
          "Forgotten, but copies kept for evaluation or recall statistics could not be deleted; forget the same line again to retry.",
        ]);
        expect(warnings.join("\n")).toContain("Copies of a forgotten fact could not be deleted.");
        expect(listActiveControlRules(botId, { modes: ["forget"] })).toHaveLength(1);
        expect(yield* caseIds(sql)).toEqual(cases);
        expect(yield* statLines(sql, botId)).toEqual(stats);

        yield* sql.unsafe("DROP TRIGGER refuse");
        expect((yield* forget(forgotten)).unavailable).toEqual([]);
        expect(yield* caseIds(sql)).toEqual([]);
        expect(yield* statLines(sql, botId)).toEqual([]);
      }),
    ),
);
