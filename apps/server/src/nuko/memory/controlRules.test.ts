import { beforeEach, describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { nukoBotCompactionInstructions } from "../botCompaction.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import { recordKnowledge, searchKnowledge } from "../rsi/knowledge.ts";
import {
  addMemoryControlRule,
  attachMemoryControlStore,
  clearExpiredControlRules,
  clearForgetTombstonesForClaim,
  detectIncognitoDirective,
  formatForgetTombstonesForCompaction,
  isClaimSuppressedByControlRules,
  isIncognitoActiveForTurn,
  isMessageSuppressedByControlRules,
  listActiveControlRules,
  loadActiveControlRulesReadOnly,
  recordForgetTombstone,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";
import { swapBotDecidesOffTheRecord } from "./offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const withTestDb = <A, E>(run: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* attachMemoryControlStore(sql);
    return yield* run(sql);
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Effect.scoped,
  );

describe("Unified Memory Control Rules (MemCtrl + Faithful Forget Tombstones)", () => {
  it.effect(
    "records forget tombstones, cascades retraction to nuko_rsi_knowledge, and clears only on explicit re-save",
    () =>
      withTestDb((sql) =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-memctrl-1");
          yield* recordKnowledge(sql, {
            botThreadId: botId,
            scope: "private",
            topic: "deployment host",
            claim: "Production API deploys to legacy-vps-01 on port 8443.",
            evidence: ["owner message #1"],
            sourceType: "owner",
            confidence: 0.9,
          });

          const before = yield* searchKnowledge(sql, {
            botThreadId: botId,
            allowedProjectIds: [],
            query: "legacy-vps-01",
          });
          expect(before.length).toBe(1);

          const tombstone = yield* recordForgetTombstone(
            {
              botThreadId: botId,
              claim: "Production API deploys to legacy-vps-01 on port 8443.",
              reason: "Retired old server",
            },
            sql,
          );
          expect(tombstone.knowledgeRetracted).toBe(1);

          const after = yield* searchKnowledge(sql, {
            botThreadId: botId,
            allowedProjectIds: [],
            query: "legacy-vps-01",
          });
          expect(after.length).toBe(0);

          const rules = yield* loadActiveControlRulesReadOnly(sql, botId, { modes: ["forget"] });
          expect(rules.length).toBe(1);
          expect(
            isClaimSuppressedByControlRules(
              rules,
              "Production API deploys to legacy-vps-01 on port 8443.",
            ),
          ).toBe(true);
          // A longer line that states the claim is also blocked, and a message that mentions it.
          expect(
            isClaimSuppressedByControlRules(
              rules,
              "Production API deploys to `legacy-vps-01` on port 8443. Caddy fronts it.",
            ),
          ).toBe(true);
          expect(
            isMessageSuppressedByControlRules(
              rules,
              undefined,
              "So production API deploys to legacy-vps-01 on port 8443, can you check it?",
            ),
          ).toBe(true);
          expect(
            isClaimSuppressedByControlRules(
              rules,
              "- Production API deploys to legacy-vps-01\n  on port 8443\n- Staging runs on Railway",
            ),
          ).toBe(true);
          const portRule = yield* addMemoryControlRule({
            botThreadId: ThreadId.make("bot-port"),
            mode: "forget",
            claim: "port 3000",
          });
          expect(
            ["The development API listens on port 3000.", "It listens on port 4000."].map((line) =>
              isClaimSuppressedByControlRules([portRule], line),
            ),
          ).toEqual([true, false]);
          // The same topic with another value is a different, current fact.
          const limitRule = yield* addMemoryControlRule({
            botThreadId: ThreadId.make("bot-retry-limit"),
            mode: "forget",
            claim: "Production API retry limit is 500.",
          });
          expect(
            isClaimSuppressedByControlRules([limitRule], "Production API retry limit is 600."),
          ).toBe(false);
          expect(
            isClaimSuppressedByControlRules([limitRule], "The production API retry limit is 500"),
          ).toBe(true);
          // Unrelated claim is untouched.
          expect(
            isClaimSuppressedByControlRules(
              rules,
              "Use pnpm test for running frontend vitest suites.",
            ),
          ).toBe(false);

          // Compaction instructions carry the tombstone cue.
          const compactText = nukoBotCompactionInstructions(botId);
          expect(compactText).toContain("Forgotten memory tombstones");
          expect(compactText).toContain("legacy-vps-01");

          for (const other of [
            "Production API deploys to legacy-vps-01 on port 8443 --canary.",
            "Production API deploys to legacy-vps-01 on port 8443, 8444.",
            "Production API deploys to legacy-vps-01 on port 8443\nWest.",
            "Until May production API deploys to legacy-vps-01 on port 8443.",
          ]) {
            expect(isClaimSuppressedByControlRules(rules, other)).toBe(false);
            expect(yield* clearForgetTombstonesForClaim(botId, other, undefined, sql)).toBe(0);
          }
          // Explicit re-save clears the tombstone.
          const cleared = yield* clearForgetTombstonesForClaim(
            botId,
            "Production API deploys to legacy-vps-01 on port 8443.",
            undefined,
            sql,
          );
          expect(cleared).toBe(1);
          expect(listActiveControlRules(botId, { modes: ["forget"] }).length).toBe(0);
        }),
      ),
  );

  it.effect("respects scope boundaries on forget tombstones so other scopes stay intact", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        const botId = ThreadId.make("bot-memctrl-scope");
        yield* recordForgetTombstone(
          {
            botThreadId: botId,
            claim: "[Scope: service=Clerk; account=ops@] Use ops@ for SMS verification.",
            reason: "Switched Clerk account",
          },
          sql,
        );
        const rules = listActiveControlRules(botId, { modes: ["forget"] });
        expect(
          isClaimSuppressedByControlRules(
            rules,
            "[Scope: service=Clerk; account=ops@] Use ops@ for SMS verification.",
          ),
        ).toBe(true);
        expect(
          isClaimSuppressedByControlRules(
            rules,
            "[Scope: service=Stripe; account=billing@] Use billing@ for SMS verification.",
          ),
        ).toBe(false);
      }),
    ),
  );

  it.effect("enforces incognito directives and time-bounded withhold rules", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        const botId = ThreadId.make("bot-memctrl-modes");
        expect(
          detectIncognitoDirective("Off the record: I'm thinking about switching doctors."),
        ).toBe(true);
        expect(detectIncognitoDirective("No guardes esto en memoria por favor.")).toBe(true);
        expect(detectIncognitoDirective("Please deploy the staging build.")).toBe(false);

        const nowMs = 1_700_000_000_000;
        yield* addMemoryControlRule(
          {
            botThreadId: botId,
            mode: "withhold",
            claim: "Project Apollo stealth acquisition",
            expiresAtMs: nowMs + 60_000,
            createdAtMs: nowMs,
            reason: "External call in progress",
          },
          sql,
        );
        yield* addMemoryControlRule(
          {
            botThreadId: botId,
            mode: "incognito",
            excludedMessageIds: ["msg-secret-1"],
            createdAtMs: nowMs,
            reason: "Session incognito",
          },
          sql,
        );

        expect(isIncognitoActiveForTurn(botId, "regular question", nowMs)).toBe(true);
        const rules = listActiveControlRules(botId, { nowMs });
        expect(
          isClaimSuppressedByControlRules(
            rules,
            "Project Apollo stealth acquisition term sheet is signed.",
            undefined,
            nowMs,
          ),
        ).toBe(true);
        expect(
          isMessageSuppressedByControlRules(
            rules,
            "msg-secret-1",
            "arbitrary text inside excluded message",
            undefined,
            nowMs,
          ),
        ).toBe(true);

        // After expiration, withhold rule no longer suppresses.
        const expired = yield* clearExpiredControlRules(nowMs + 120_000, sql);
        expect(expired).toBe(1);
        expect(
          isClaimSuppressedByControlRules(
            listActiveControlRules(botId, { nowMs: nowMs + 120_000 }),
            "Project Apollo stealth acquisition term sheet is signed.",
            undefined,
            nowMs + 120_000,
          ),
        ).toBe(false);
        expect(formatForgetTombstonesForCompaction([])).toBeNull();
      }),
    ),
  );

  it.effect(
    "retracts only the exact forgotten claim, and an own-only forget leaves shared knowledge",
    () =>
      withTestDb((sql) =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-memctrl-cascade");
          const otherBot = ThreadId.make("bot-memctrl-other");
          yield* recordKnowledge(sql, {
            botThreadId: botId,
            scope: "private",
            topic: "api retry limit",
            claim: "Production API retry limit is 500.",
            evidence: ["owner message #1"],
            sourceType: "owner",
            confidence: 0.9,
          });
          yield* recordKnowledge(sql, {
            botThreadId: botId,
            scope: "private",
            topic: "api retry limit staging",
            claim: "Production API retry limit is 600.",
            evidence: ["owner message #2"],
            sourceType: "owner",
            confidence: 0.9,
          });
          yield* recordKnowledge(sql, {
            botThreadId: otherBot,
            scope: "shared",
            topic: "deploy approval",
            claim: "Production deploys need release-owner approval.",
            evidence: ["owner message #3"],
            sourceType: "owner",
            confidence: 0.9,
          });

          const exact = yield* recordForgetTombstone(
            { botThreadId: botId, claim: "Production API retry limit is 500.", reason: "Changed" },
            sql,
          );
          expect(exact.knowledgeRetracted).toBe(1);
          const remaining = yield* searchKnowledge(sql, {
            botThreadId: botId,
            allowedProjectIds: [],
            query: "retry limit",
          });
          expect(remaining.map((entry) => entry.claim)).toEqual([
            "Production API retry limit is 600.",
          ]);

          const ownOnly = yield* recordForgetTombstone(
            {
              botThreadId: botId,
              claim: "Production deploys need release-owner approval.",
              reason: "Dream wake forget",
              ownOnly: true,
            },
            sql,
          );
          expect(ownOnly.knowledgeRetracted).toBe(0);
          const shared = yield* searchKnowledge(sql, {
            botThreadId: otherBot,
            allowedProjectIds: [],
            query: "release-owner approval",
          });
          expect(shared.length).toBe(1);
        }),
      ),
  );
});
