import { beforeEach, describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RSI_MEMORY_POLICY } from "@t3tools/contracts/nuko/rsi";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { addMemoryControlRule, resetMemoryControlStoreForTest } from "./controlRules.ts";
import type { MemoryEngine } from "./engines.ts";
import { hindsightEngine } from "./hindsight.ts";
import { makeTurnMemory } from "./turnMemory.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { recordKnowledge } from "../rsi/knowledge.ts";
import { ensureRsiTables } from "../rsi/store.ts";

beforeEach(() => {
  swapNukoOwner(TEST_OWNER);
  resetMemoryControlStoreForTest();
});

const NOW = Date.parse("2026-12-10T10:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const ABANDONED = "Offline mode was abandoned; the team dropped it from the roadmap.";
const REINTRODUCING =
  "Offline mode is being reintroduced: the owner approved a plan to rebuild it.";

const ownerMessage = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const bankHolding = (facts: ReadonlyArray<{ readonly text: string; readonly daysAgo: number }>) => {
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({
      results: facts.map((fact, index) => ({
        id: `fact-${index}`,
        text: fact.text,
        type: "world",
        mentioned_at: iso(NOW - fact.daysAgo * DAY),
      })),
    });
  return fetch;
};

const offlineQuery = "What is the status of offline mode?";
const offlineHistory = bankHolding([
  { text: ABANDONED, daysAgo: 40 },
  { text: REINTRODUCING, daysAgo: 6 },
]);

const recallFor = (
  bot: ThreadId,
  fetch: typeof globalThis.fetch,
  query: string,
  policy: typeof DEFAULT_RSI_MEMORY_POLICY | undefined,
  others: readonly MemoryEngine[] = [],
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const engine = hindsightEngine({
      url: new URL("https://memory-aged-status.invalid/"),
      key: Redacted.make("test-key"),
      bots: new Map([[bot, { own: "bank-own" }]]),
      reservedBanks: new Set(["bank-own"]),
      validBanks: true,
    });
    const turnMemory = makeTurnMemory(
      {},
      { engines: [engine, ...others], ...(policy === undefined ? {} : { policy }) },
    );
    return yield* turnMemory(bot, ownerMessage(`m-${bot}`, query), [], "Prompt").pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  });

describe("an old status line that is newer than what recall shows", () => {
  const paths = [
    { name: "with the default policy", policy: DEFAULT_RSI_MEMORY_POLICY },
    { name: "without a memory policy", policy: undefined },
  ];

  it.effect.each(paths)(
    "stays in the turn, dated, beside the older line it updates ($name)",
    ({ policy }) =>
      Effect.gen(function* () {
        const out = yield* recallFor(
          ThreadId.make("bot-aged-status"),
          offlineHistory,
          offlineQuery,
          policy,
        );
        expect(out).toContain(`${JSON.stringify(ABANDONED)} (from 2026-10-31)`);
        expect(out).toContain(
          `${JSON.stringify(REINTRODUCING)} (status from 2026-12-04; check it now)`,
        );
      }),
  );

  it.effect.each(paths)(
    "does not revive a status retired by another engine ($name)",
    ({ policy }) =>
      Effect.gen(function* () {
        const bot = ThreadId.make("bot-aged-retired");
        const retired = {
          engine: "graphiti",
          bot,
          memory: "own",
          text: REINTRODUCING,
          stale: "ended",
          endedAt: NOW - DAY,
        } as const;
        const graph: MemoryEngine = {
          name: "graphiti",
          recall: () => Effect.succeed({ groups: [[retired]], unavailable: [], down: false }),
        };
        const out = yield* recallFor(bot, offlineHistory, offlineQuery, policy, [graph]);
        expect(out).toContain(JSON.stringify(ABANDONED));
        expect(out).not.toContain("being reintroduced");
        expect(out).not.toContain("check it now");
      }),
  );

  it.effect("a Bot copying the older note does not change the order of events", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRsiTables(sql);
      const bot = ThreadId.make("bot-aged-copy");
      const save = (id: string) =>
        recordKnowledge(sql, {
          botThreadId: bot,
          scope: "private",
          topic: "offline mode",
          claim: ABANDONED,
          sourceType: "experience",
          originClass: "bot_derived",
          sourceRef: id,
          evidence: [id],
          confidence: 0.94,
          freshnessDays: 100,
        });
      yield* TestClock.setTime(NOW - 12 * DAY);
      yield* save("original");
      yield* TestClock.setTime(NOW);
      const copy = yield* save("copy");
      expect(copy.entry.verifiedAt).toBe(iso(NOW - 12 * DAY));
      const out = yield* recallFor(
        bot,
        bankHolding([{ text: REINTRODUCING, daysAgo: 6 }]),
        offlineQuery,
        DEFAULT_RSI_MEMORY_POLICY,
      );
      expect(out).toContain(JSON.stringify(ABANDONED));
      expect(out).toContain("status from 2026-12-04; check it now");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each(paths)(
    "stays out when nothing older on its subject is shown ($name)",
    ({ policy }) =>
      Effect.gen(function* () {
        const alone = yield* recallFor(
          ThreadId.make("bot-aged-alone"),
          bankHolding([
            { text: "Billing exports run nightly at 02:00 UTC.", daysAgo: 40 },
            { text: REINTRODUCING, daysAgo: 6 },
          ]),
          "What is the status of offline mode and billing exports?",
          policy,
        );
        expect(alone).toContain("Billing exports run nightly at 02:00 UTC.");
        expect(alone).not.toContain("being reintroduced");
        expect(alone).not.toContain("(from ");

        const superseded = yield* recallFor(
          ThreadId.make("bot-aged-older"),
          bankHolding([
            { text: ABANDONED, daysAgo: 6 },
            { text: REINTRODUCING, daysAgo: 40 },
          ]),
          offlineQuery,
          policy,
        );
        expect(superseded).toContain(JSON.stringify(ABANDONED));
        expect(superseded).not.toContain("being reintroduced");
        expect(superseded).not.toContain("(from ");
      }),
  );

  it.effect("leaves no trace when forgotten, and marks the older line when the cap is full", () =>
    Effect.gen(function* () {
      const forgetful = ThreadId.make("bot-aged-forget");
      yield* addMemoryControlRule({
        botThreadId: forgetful,
        mode: "forget",
        claim: REINTRODUCING,
        createdBy: "owner",
        createdAtMs: NOW - DAY,
      });
      const forgotten = yield* recallFor(
        forgetful,
        offlineHistory,
        offlineQuery,
        DEFAULT_RSI_MEMORY_POLICY,
      );
      expect(forgotten).toContain(`${JSON.stringify(ABANDONED)}\n`);
      expect(forgotten).not.toContain("being reintroduced");
      expect(forgotten).not.toContain("check it now");

      const capped = yield* recallFor(ThreadId.make("bot-aged-cap"), offlineHistory, offlineQuery, {
        ...DEFAULT_RSI_MEMORY_POLICY,
        maxLines: 1,
      });
      expect(capped).toContain(
        `${JSON.stringify(ABANDONED)} (from 2026-10-31; a newer note may change this: check it now)`,
      );
      expect(capped).not.toContain("being reintroduced");
    }),
  );
});
