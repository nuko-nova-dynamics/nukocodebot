import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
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
  isHiddenFromSearch,
  isIncognitoActiveForTurn,
  isMessageSuppressedByControlRules,
  listActiveControlRules,
  loadActiveControlRulesReadOnly,
  recordForgetTombstone,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";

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
          // Paraphrase / partial restatement is also blocked.
          expect(
            isClaimSuppressedByControlRules(
              rules,
              "Our production API still deploys to legacy-vps-01 port 8443",
            ),
          ).toBe(true);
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

  it.effect("hides a forgotten value beside unrelated numbers, and shows another value", () =>
    withTestDb(() =>
      Effect.gen(function* () {
        const forget = (claim: string) =>
          addMemoryControlRule({ botThreadId: ThreadId.make("bot-search"), mode: "forget", claim });
        const budget = yield* forget("The Acme launch budget is $900.");
        const salary = yield* forget("Salary: $90,000");
        const model = yield* forget("Alpha workers use the free model relay/alpha-ember-1.1-free.");
        const hidden = (rule: typeof budget, text: string) =>
          isHiddenFromSearch([rule], text, undefined, Date.parse("2026-12-22T12:00:00Z"));

        expect(hidden(budget, "Acme launch budget: $900, next review in 2 weeks.")).toBe(true);
        expect(hidden(budget, "On 2026-12-01 the Acme launch budget was agreed.")).toBe(true);
        expect(hidden(budget, "The Acme launch budget is $2000.")).toBe(false);
        expect(hidden(salary, "Salary is 90000 since March 2024.")).toBe(true);
        expect(hidden(salary, "Salary is 95000 since March 2024.")).toBe(false);
        expect(
          hidden(model, "Alpha workers use the free model gateway/alpha-ember-1.1-free, not 2.0."),
        ).toBe(false);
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
