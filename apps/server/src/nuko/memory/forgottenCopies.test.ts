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
import { reconcileOwnerMemoryCorrection } from "./corrections.ts";
import type { MemoryEngine } from "./engines.ts";
import { nearDuplicate } from "./hygiene.ts";
import {
  attachMemoryControlStore,
  clearForgetTombstonesForClaim,
  formatForgetTombstonesForCompaction,
  isClaimSuppressedByControlRules,
  listActiveControlRules,
  mentionsForgottenClaims,
  recordForgetTombstone,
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

const engineHolding = (held: Array<string>): MemoryEngine => ({
  name: "hindsight",
  recall: () => Effect.succeed({ groups: [], down: false, unavailable: [] }),
  retire: (_bot, memory, quote, _reason, options) =>
    Effect.gen(function* () {
      const lines = memory === "own" ? held.map(parseScopedMemory) : [];
      const candidates = lines.map(({ scope, body }) => ({
        scope,
        sameWords: nearDuplicate(body, parseScopedMemory(quote).body),
      }));
      const named =
        options?.resolveQuote === undefined
          ? { kind: "quote" as const, text: quote }
          : yield* options.resolveQuote(candidates);
      if (named.kind === "stop") return { retired: [], failure: named.failure };
      const retired = lines.filter(
        ({ scope, body }) =>
          nearDuplicate(body, parseScopedMemory(named.text).body) &&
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
    readonly memory: BotMemory.BotMemory["Service"];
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
      memory,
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

it.effect(
  "deletes the copies for every service when the quote names none, as the rule hides them",
  () =>
    withStores(({ sql, held, forget }) =>
      Effect.gen(function* () {
        held.push(main);
        yield* addCase(sql, botId, "main", recallCase("alarm phone", main));
        yield* addCase(sql, botId, "backup", recallCase("alarm phone", backup));
        yield* addStats(sql, botId, main, backup);

        expect((yield* forget(forgotten)).unavailable).toEqual([]);

        const rules = listActiveControlRules(botId, { modes: ["forget"] });
        expect([main, backup].map((line) => isClaimSuppressedByControlRules(rules, line))).toEqual([
          true,
          true,
        ]);
        expect(yield* caseIds(sql)).toEqual([]);
        expect(yield* statLines(sql, botId)).toEqual([]);
      }),
    ),
);

const sentences = [
  forgotten,
  similar,
  related,
  "Alert when the latency < 500 ms",
  "Alert when the latency > 500 ms",
  "Deploy the greenhouse app on Fridays.",
  "Do not deploy the greenhouse app on Fridays.",
  "Call Robin Alvarez after 9 PM.",
  "greenhouse alarm",
  "The greenhouse alarm.",
  "Greenhouse alarm",
  `North: ${"The irrigation controller waters bed seven at dawn and bed nine at dusk. ".repeat(8)}Ask Robin.`,
  "https://example.com/alarm/greenhouse",
];
const endings = ["4420.", "4420", "44201", "44201.", "4410.", "4410 east"];
const atLimits = [280, 380, 500].flatMap((limit) => {
  const start = `${limit}: ${"The orchard pump has a long description here. ".repeat(12)}`;
  const end = " extension ";
  const base = `${start.slice(0, limit - end.length - "4420.".length - 1)}x${end}`;
  return endings.map((ending) => `${base}${ending}`);
});
const allLines = [undefined, "Main alarm", "Backup alarm"].flatMap((service) =>
  [...sentences, ...atLimits].map((text) =>
    service === undefined ? text : `[Scope: service=${service}] ${text}`,
  ),
);

const randomFrom = (seed: number) => {
  let state = seed + 1;
  const next = (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  return { next, pick: <T>(from: ReadonlyArray<T>): T => from[next(from.length)]! };
};

const storedTexts = (payload: RsiLiveEvalPayload): ReadonlyArray<string> =>
  payload.kind === "memory_recall"
    ? [payload.query, ...payload.candidates.map(({ text }) => text)]
    : [];

const tables = ["nuko_rsi_live_eval_cases", "nuko_memory_recall_stats"] as const;

const generatedForgets = (seed: number, copies: boolean) =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      const steps = randomFrom(seed);
      const lines = allLines.filter(() => steps.next(5) === 0);
      const stored = randomFrom(seed + 50_000);
      held.push(...lines.filter(() => steps.next(3) === 0));
      for (const [index, claim] of lines.entries()) {
        yield* sql`
          INSERT INTO nuko_rsi_knowledge ${sql.insert({
            id: `knowledge-${index}`,
            bot_thread_id: botId,
            scope: "private",
            topic: "alarm",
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
      const rowsOf = Effect.fnUntraced(function* () {
        const cases = yield* sql<{ id: string; bot: string; payload: string }>`
          SELECT id, bot_thread_id AS bot, payload_json AS payload FROM nuko_rsi_live_eval_cases
        `;
        const stats = yield* sql<{ id: string; bot: string; text: string }>`
          SELECT claim_hash AS id, bot_thread_id AS bot, claim_text AS text
          FROM nuko_memory_recall_stats
        `;
        return new Map([
          ...cases.map(({ id, bot, payload }) => {
            const stored = JSON.parse(payload) as ReturnType<typeof recallCase>;
            return [`case ${id}`, { bot, stored: storedTexts(stored) }] as const;
          }),
          ...stats.map(
            ({ id, bot, text }) => [`stat ${bot} ${id}`, { bot, stored: [text] }] as const,
          ),
        ]);
      });
      const seen: Array<unknown> = [];
      let refused: string | undefined;
      let quote = steps.pick(lines);
      for (let step = 0; step < 8; step += 1) {
        const action = steps.next(8);
        if (action === 0) {
          resetMemoryControlStoreForTest();
          resetRecallPromotionStoreForTest();
          yield* attachMemoryControlStore(sql);
          yield* attachRecallPromotionStore(sql);
        }
        if (action === 1) {
          const saved = steps.pick(lines);
          held.push(saved);
          yield* clearForgetTombstonesForClaim(botId, saved, undefined, sql);
        }
        if (refused !== undefined) yield* sql.unsafe("DROP TRIGGER refuse");
        refused = action === 2 ? steps.pick(tables) : undefined;
        if (refused !== undefined) {
          yield* sql.unsafe(
            `CREATE TRIGGER refuse BEFORE DELETE ON ${refused} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
          );
        }
        if (action !== 3) quote = steps.pick(lines);
        if (copies) {
          for (const line of lines.filter(() => stored.next(3) === 0)) {
            const bot = stored.pick([botId, botId, otherBot]);
            const question = stored.next(4) === 0;
            const payload = question
              ? recallCase(line.slice(0, 280), "Bed nine is dry.")
              : recallCase("What is new?", "Bed nine is dry.", line.slice(0, 380));
            yield* addCase(sql, bot, `${bot} ${lines.indexOf(line)}`, payload);
            yield* addStats(sql, bot, line);
          }
        }

        const before = yield* rowsOf();
        const { forgotten: retired, unavailable, copyNotices } = yield* forget(quote);
        const after = yield* rowsOf();

        const rules = listActiveControlRules(botId, { modes: ["forget"] });
        const isHidden = (text: string) => isClaimSuppressedByControlRules(rules, text);
        const hidden = lines.filter(isHidden);
        const isCutFromForgotten = (text: string) => {
          const cut = parseScopedMemory(text);
          return rules.some(
            ({ rawClaim, scope }) =>
              text.length >= 280 &&
              parseScopedMemory(rawClaim).body.startsWith(cut.body) &&
              (scope === undefined ||
                cut.scope === undefined ||
                scopesEqualForRetire(scope, cut.scope)),
          );
        };
        const wrong = [...before].filter(
          ([id, row]) =>
            !after.has(id) &&
            (row.bot !== botId ||
              !row.stored.some((text) => isHidden(text) || isCutFromForgotten(text))),
        );
        expect(wrong).toEqual([]);
        if (unavailable.length === 0 && copyNotices === undefined) {
          const { body, scope } = parseScopedMemory(quote);
          const left = [...after.values()].filter(
            (row) =>
              row.bot === botId &&
              row.stored.some((text) => {
                const other = parseScopedMemory(text);
                return (
                  other.body === body &&
                  (scope === undefined ||
                    other.scope === undefined ||
                    scopesEqualForRetire(scope, other.scope))
                );
              }),
          );
          expect(left).toEqual([]);
        }
        const knowledge = yield* sql`
          SELECT id, status FROM nuko_rsi_knowledge ORDER BY id
        `;
        seen.push({
          quote,
          retired,
          hidden,
          knowledge,
          rules: rules.map(({ rawClaim, scope: ruleScope }) => ({ rawClaim, ruleScope })),
          compaction: formatForgetTombstonesForCompaction(rules),
        });
      }
      return seen;
    }),
  );

it.effect("deletes only rows that main's own rule hides, and changes nothing else", () =>
  Effect.gen(function* () {
    for (let seed = 0; seed < 150; seed += 1) {
      expect(yield* generatedForgets(seed, true)).toEqual(yield* generatedForgets(seed, false));
    }
  }),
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

        expect((yield* forget(word)).copyNotices).toEqual([
          "Forgotten, but other copies that mention it, kept for evaluation or recall statistics, were not deleted because the text is too general; quote the whole line to delete its copies.",
        ]);

        expect(yield* caseIds(sql)).toEqual(["mentions"]);
        expect(yield* statLines(sql, botId)).toEqual([mentions]);
        expect((yield* forget(word)).copyNotices).toHaveLength(1);
        expect(yield* forget(mentions)).toEqual({ forgotten: [], unavailable: [] });
        expect(yield* caseIds(sql)).toEqual([]);
        expect(yield* forget(word)).toEqual({ forgotten: [], unavailable: [] });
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

it.effect("does not mention copies when the engine's own line was the only one", () =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      held.push("The greenhouse alarm.");
      yield* addCase(sql, botId, "only", recallCase("alarm phone", "The greenhouse alarm."));

      const receipt = yield* forget("greenhouse alarm");

      expect(receipt.forgotten).toHaveLength(1);
      expect(receipt.copyNotices).toBeUndefined();
      expect(yield* caseIds(sql)).toEqual([]);
      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(rules.map(({ rawClaim }) => rawClaim)).toEqual([
        "greenhouse alarm",
        "The greenhouse alarm.",
      ]);
    }),
  ),
);

it.effect("mentions a kept copy that only the engine's wording matches", () =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      held.push("Deploy to staging.");
      yield* addCase(sql, botId, "exact", recallCase("release", "Deploy to staging."));
      yield* addCase(
        sql,
        botId,
        "longer",
        recallCase("release", "Deploy to staging before production."),
      );

      const receipt = yield* forget("deploy staging");

      expect(receipt.forgotten).toHaveLength(1);
      expect(yield* caseIds(sql)).toContain("longer");
      expect(receipt.copyNotices).toHaveLength(1);
      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(rules.map(({ rawClaim }) => rawClaim)).toEqual([
        "deploy staging",
        "Deploy to staging.",
      ]);
    }),
  ),
);

it.effect("mentions a kept copy when only the engine's own line is a general word", () =>
  withStores(({ sql, held, forget }) =>
    Effect.gen(function* () {
      held.push("greenhouse alarm");
      const longer = similar.replace("The", "Our");
      yield* addCase(sql, botId, "longer", recallCase("alarm phone", longer));

      const receipt = yield* forget("The greenhouse alarm");

      expect(receipt.forgotten).toHaveLength(1);
      expect(yield* caseIds(sql)).toEqual(["longer"]);
      expect(receipt.copyNotices).toHaveLength(1);
    }),
  ),
);

const ruleRows = (sql: SqlClient.SqlClient) =>
  sql`SELECT * FROM nuko_memory_control_rules ORDER BY rowid`;

it.effect("leaves a fact visible that is saved again before the check for kept copies", () =>
  withStores(({ sql }) =>
    Effect.gen(function* () {
      yield* addCase(sql, botId, "longer", recallCase("alarm phone", similar));
      const claim = "greenhouse alarm";
      const { rule } = yield* recordForgetTombstone(
        { botThreadId: botId, claim, reason: "Too broad.", exactCopiesOnly: true },
        sql,
      );
      yield* clearForgetTombstonesForClaim(botId, claim, undefined, sql);
      const saved = yield* ruleRows(sql);

      expect(yield* mentionsForgottenClaims(botId, [{ rule, claim }])).toBe(true);

      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(isClaimSuppressedByControlRules(rules, claim)).toBe(false);
      expect(yield* ruleRows(sql)).toEqual(saved);
      expect(yield* caseIds(sql)).toEqual(["longer"]);
    }),
  ),
);

it.effect("writes each forget rule once, also when it reports kept copies", () =>
  withStores(({ sql, held, memory }) =>
    Effect.gen(function* () {
      held.push("The greenhouse alarm.");
      yield* addCase(sql, botId, "longer", recallCase("alarm phone", similar));
      yield* sql.unsafe("CREATE TABLE rule_writes (kind TEXT)");
      for (const kind of ["INSERT", "UPDATE", "DELETE"])
        yield* sql.unsafe(
          `CREATE TRIGGER rule_${kind} AFTER ${kind} ON nuko_memory_control_rules BEGIN INSERT INTO rule_writes VALUES ('${kind}'); END`,
        );

      const receipt = yield* memory.forget(botId, "greenhouse alarm", "r".repeat(500), {
        quoteMayOmitScope: true,
      });

      expect(receipt.copyNotices).toHaveLength(1);
      expect(yield* sql`SELECT kind FROM rule_writes`).toEqual([
        { kind: "INSERT" },
        { kind: "INSERT" },
      ]);
      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(rules.map(({ reason }) => reason.length)).toEqual([400, 400]);
    }),
  ),
);

it.effect("marks an owner's correction as handled when only the copies could not be deleted", () =>
  withStores(({ sql, held, memory }) =>
    Effect.gen(function* () {
      const wrong = "Run cua.getState() before browser actions and select the ops@ Chrome profile.";
      held.push(wrong);
      yield* addCase(sql, botId, "line", recallCase("browser", wrong));
      yield* sql.unsafe(
        "CREATE TRIGGER refuse BEFORE DELETE ON nuko_rsi_live_eval_cases BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
      let recalls = 0;
      const correct = reconcileOwnerMemoryCorrection({
        botThreadId: botId,
        messageText:
          "ops@ Chrome is only for Google, YouTube and Gmail on the laptop; for Clerk use Ardia.",
        messageId: "forgotten-copies-correction",
        mappings: [],
        memory: {
          recall: () =>
            Effect.sync(() => {
              recalls += 1;
              return {
                matches: held.map(
                  (text) => ({ engine: "hindsight", memory: "own", text }) as const,
                ),
              };
            }),
          forget: memory.forget,
          remember: () => Effect.void,
          share: () => Effect.void,
        },
      });

      expect((yield* correct).retired).toEqual([wrong]);
      expect(yield* caseIds(sql)).toEqual(["line"]);
      const handled = recalls;
      expect((yield* correct).applied).toBe(false);
      expect(recalls).toBe(handled);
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

      expect((yield* forget("alarm")).copyNotices).toHaveLength(1);
      expect((yield* forget("4420")).copyNotices).toBeUndefined();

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

it.effect.each([{ cutAt: 280 }, { cutAt: 380 }, { cutAt: 500 }])(
  "leaves a line of exactly $cutAt characters whose number only starts like the forgotten one",
  ({ cutAt }) =>
    withStores(({ sql, forget }) =>
      Effect.gen(function* () {
        const end = " alarm calls extension 4420.";
        const start = "The greenhouse irrigation controller has a long description. ".repeat(9);
        const stored = `${start.slice(0, cutAt - end.length - 1)}x${end}`;
        yield* addCase(sql, botId, "line", recallCase("alarm phone", stored));
        yield* addCase(sql, botId, "question", recallCase(stored, similar));
        yield* addStats(sql, botId, stored);

        yield* forget(stored.replace("4420.", "44201"));

        expect(yield* caseIds(sql)).toEqual(["line", "question"]);
        expect(yield* statLines(sql, botId)).toEqual([stored]);
      }),
    ),
);

it.effect("leaves a line of exactly the limit that ends in another word", () =>
  withStores(({ sql, forget }) =>
    Effect.gen(function* () {
      const end = " alarm always calls the porter";
      const start = "The greenhouse irrigation controller has a long description. ".repeat(9);
      const stored = `${start.slice(0, 380 - end.length - 1)}x${end}`;
      yield* addCase(sql, botId, "line", recallCase("alarm phone", stored));

      yield* forget(stored.replace("porter", "doctor"));

      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(isClaimSuppressedByControlRules(rules, stored)).toBe(false);
      expect(yield* caseIds(sql)).toEqual(["line"]);
    }),
  ),
);

it.effect("hides a forgotten line that is longer than the rule keeps", () =>
  withStores(({ forget }) =>
    Effect.gen(function* () {
      const long = `East: ${"The irrigation controller waters bed seven at dawn. ".repeat(30)}`;
      yield* forget(long);
      const rules = listActiveControlRules(botId, { modes: ["forget"] });
      expect(isClaimSuppressedByControlRules(rules, long)).toBe(true);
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

        expect(receipt.unavailable).toEqual([]);
        expect(receipt.copyNotices).toEqual([
          "Forgotten, but copies kept for evaluation or recall statistics could not be deleted; forget the same line again to retry.",
        ]);
        expect(warnings.join("\n")).toContain("Copies of a forgotten fact could not be deleted.");
        expect(listActiveControlRules(botId, { modes: ["forget"] })).toHaveLength(1);
        expect(yield* caseIds(sql)).toEqual(cases);
        expect(yield* statLines(sql, botId)).toEqual(stats);

        yield* sql.unsafe("DROP TRIGGER refuse");
        expect(yield* forget(forgotten)).toEqual({ forgotten: [], unavailable: [] });
        expect(yield* caseIds(sql)).toEqual([]);
        expect(yield* statLines(sql, botId)).toEqual([]);
      }),
    ),
);
