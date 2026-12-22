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

const forgetRule = (claim: string) =>
  addMemoryControlRule({ botThreadId: ThreadId.make("bot-search"), mode: "forget", claim });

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

  it.effect.each([
    ["The Acme launch budget is $900.", "Acme launch budget: 900 (confirmed), review in 2 weeks."],
    ["Salary: $150,000", "Salary is 150k since March 2024."],
    ["PIN: 2025", "Locker 3 has PIN #2025."],
    ["caf\u00e9 budget: USD 1,200", "The cafe\u0301 budget is $1200.00."],
    ["Client-123 owes Acme money", "Client 123 owes Acme money since 2024."],
    ["Surgery for Alice is on Mar-15", "Alice has the surgery on 03/15/2026."],
    ["Acme-2.0 launch budget is $900", "Launch budget for Acme 2.0 is $900, review in 2 weeks."],
    ["Alice phone number is 305-555-0101 as of March 3", "Alice phone number is (305) 555-0101."],
    ["Meeting with Alice is on March 15, 2026 at 10:30", "Meeting with Alice is on March 15."],
    ["API retry limit is 500 for 4 users", "API retry limit is 500, checked in 2 weeks."],
    ["Appointment: March 15, 2026", "Appointment on 3/15/26, room 2."],
    ["Alice meeting is at 9:00 AM", "Alice meeting is at 09:00, room 3."],
    ["Alice runs service v1.2 on March 15", "Alice runs service v1.2, daily."],
    ["Surgery for Alice is on March 15, 2026", "Alice has surgery at Mercy Hospital on March 15."],
    ["Budget: $2,000.50", "Budget: USD2,000.5, 3 people."],
  ] as const)("hides a forgotten fact however its value is written: %s | %s", ([claim, text]) =>
    withTestDb(() =>
      Effect.gen(function* () {
        expect(isHiddenFromSearch([yield* forgetRule(claim)], text, undefined)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    ["Acme launch budget: $900", "Acme launch budget for March USD 2,000."],
    ["Acme launch budget: $900", "Acme launch budget: $9,000"],
    ["Rent: $2,000", "Rent: $2000.50"],
    ["My appointment is on March 1", "My appointment is on 2026-03-15"],
    ["Surgery for Alice is on March 15, 2026", "Alice has the surgery on March 15, 2027."],
    ["La cirug\u00eda de Ana es el 2026-03-15", "La cirug\u00eda de Ana es el 20 de marzo de 2026"],
    ["Alpha workers use relay/alpha-1.1-free.", "Alpha workers use gateway/alpha-1.1-free."],
    ["Alpha uses relay/alpha-1.1 at $900.", "Alpha uses gateway/alpha-1.1 at $900, 2 seats."],
    ["Alice phone number is 305-555-0101", "Alice phone number is 305-555-0199"],
    [
      "Meeting with Alice is on March 15, 2026 at 10:30",
      "Meeting with Alice is on March 20, 2026 at 10:30",
    ],
    ["Vacation in Miami is March 10-15, 2026", "Vacation in Miami is March 20-25, 2026"],
    ["API retry limit is 500 for 4 users", "API retry limit is 600 for 4 users"],
    ["Alice appointment March 15", "Alice appointment on 3/20."],
    ["Surgery for Alice is on March 15, 2026", "Surgery for Alice is in 2027."],
    ["Surgery for Alice is on March 15, 2026", "Surgery for Alice is at Mercy Hospital."],
    ["Dilution ratio is 1:10", "Dilution ratio is 13:10"],
    ["Alice meeting is in 2026 at 9am", "Alice meeting is in 2027 at 9am, room 2."],
    ["Alice runs service v1.2 on March 15", "Alice runs service v2.0 on March 15, daily."],
    ["Alice takes 2 pills in 2026", "Alice takes 2 pills in 2027."],
    ["Alice rated the demo 9/10", "Alice rated the demo 20/20"],
    ["Alice meeting March 15 at 9 AM", "Alice meeting March 15 at 11am"],
  ] as const)("shows a line that doesn't repeat the value: %s | %s", ([claim, text]) =>
    withTestDb(() =>
      Effect.gen(function* () {
        expect(isHiddenFromSearch([yield* forgetRule(claim)], text, undefined)).toBe(false);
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
