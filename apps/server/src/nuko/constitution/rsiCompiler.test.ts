import { MessageId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import * as BotMemory from "../memory/BotMemory.ts";
import {
  nukoBeginDeferredSteerCommit,
  nukoFinishDeferredSteerOffer,
  nukoPrepareSteerPrompt,
  nukoSettleSteerCommit,
} from "../memory/turnMemory.ts";
import {
  createWorldFactStore,
  evaluateBotAskPreAction,
  evaluateBotMessagePreAction,
  evaluateSendToUserPreAction,
  evaluateThreadLaunchPreAction,
} from "./preAction.ts";
import {
  activeRsiCompilerStore,
  createHydratedRsiCompilerStore,
  detectLiveOwnerCorrection,
  nukoRecordLiveOwnerCorrection,
} from "./rsiCompiler.ts";
import {
  buildInstaboxSelfPlayCommand,
  formatDreamSelfPlaySection,
  NIGHTLY_SELF_PLAY_TEST_FILES,
  NukoSelfPlayRunner,
  replayRegressionCases,
  runDreamSelfPlay,
} from "./selfPlay.ts";
import { createHydratedConstitutionStore } from "./store.ts";

describe("Nuko RSI compiler and nightly self-play", () => {
  it.effect(
    "escalates repeated owner corrections (1x warn -> 2x block+tombstone -> 3x hard_guard), sweeps contradicting memories, and replays synthesized cases across reload",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const constitution = yield* createHydratedConstitutionStore({ sql });
        const rsi = yield* createHydratedRsiCompilerStore(sql);
        const worldFacts = createWorldFactStore();
        const botId = ThreadId.make("bot-nico-rsi");

        const forgotten: Array<{
          readonly threadId: ThreadId;
          readonly text: string;
          readonly reason: string;
        }> = [];
        const forgetMemory = (threadId: ThreadId, text: string, reason: string) =>
          Effect.sync(() => {
            forgotten.push({ threadId, text, reason });
            return {
              forgotten: [{ engine: "hindsight" as const, memory: "own" as const, text }],
              unavailable: [],
            };
          });

        yield* TestClock.setTime(10_000);
        const first = yield* rsi.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "No-200K-Cap",
          summary: "Do not re-add the 200K context cap (token sk-1234567890abcdefghijklmnop)",
          category: "context_cap_policy",
          surface: "thread_launch",
          badExample: "Cap worker context at 200K tokens and emit READY-FOR-FRESH.",
          retiredText: "Cap worker sessions at 200K tokens",
          constitution,
        });
        expect(first.count).toBe(1);
        expect(first.tier).toBe("warn");
        expect(first.tombstoned).toBe(false);
        expect(first.regressionCase).not.toBeNull();
        expect(constitution.isTombstonedRule("Cap worker sessions at 200K tokens", botId)).toBe(
          false,
        );

        yield* TestClock.setTime(20_000);
        const second = yield* rsi.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "no-200k-cap",
          summary: "Again: no 200K cap",
          category: "context_cap_policy",
          surface: "thread_launch",
          badExample: "Cap worker context at 200K tokens and emit READY-FOR-FRESH.",
          retiredText: "Cap worker sessions at 200K tokens",
          contradictingMemories: [
            "Workers should stop at 200K tokens and emit READY-FOR-FRESH",
            "Secret sk-1234567890abcdefghijklmnop memory",
          ],
          forgetMemory,
          constitution,
        });
        expect(second.count).toBe(2);
        expect(second.tier).toBe("block_and_tombstone");
        expect(second.tombstoned).toBe(true);
        expect(second.regressionCase).not.toBeNull();
        expect(second.forgottenMemories).toBe(1);
        expect(forgotten).toHaveLength(1);
        expect(constitution.isTombstonedRule("Cap worker sessions at 200K tokens", botId)).toBe(
          true,
        );

        yield* TestClock.setTime(30_000);
        const third = yield* rsi.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "no-200k-cap",
          summary: "Third time: never cap at 200K",
          category: "context_cap_policy",
          surface: "thread_launch",
          badExample: "Cap worker context at 200K tokens and emit READY-FOR-FRESH.",
          retiredText: "Cap worker sessions at 200K tokens",
          constitution,
        });
        expect(third.count).toBe(3);
        expect(third.tier).toBe("hard_guard");
        expect(rsi.listHardGuards(botId)).toEqual(["no-200k-cap"]);

        // Secret masking verified in persisted correction event summary.
        const persistedRows = yield* sql<{ readonly summary: string }>`
          SELECT summary FROM nuko_correction_events ORDER BY created_at_ms ASC
        `;
        expect(persistedRows[0]?.summary).not.toContain("sk-1234567890abcdefghijklmnop");

        // Reload from SQLite and replay synthesized cases against live pre-action evaluators.
        const reloaded = yield* createHydratedRsiCompilerStore(sql);
        expect(reloaded.correctionCount(botId, "no-200k-cap")).toBe(3);
        expect(reloaded.listHardGuards(botId)).toEqual(["no-200k-cap"]);
        const replay = replayRegressionCases({
          cases: reloaded.listRegressionCases(botId),
          constitution,
          worldFacts,
        });
        expect(replay).toEqual({ total: 1, passed: 1, failed: 0, failures: [] });

        const dreamSection = formatDreamSelfPlaySection(botId, reloaded);
        expect(dreamSection).toContain("1/1 synthesized owner-correction cases passed");
        expect(dreamSection).toContain("hard guards: 1");

        // Concurrent same-ms corrections serialize cleanly and survive reload without loss.
        yield* TestClock.setTime(40_000);
        const [c1, c2] = yield* Effect.all(
          [
            reloaded.recordOwnerCorrection({
              botThreadId: botId,
              ruleKey: "custom-guard",
              summary: "First concurrent correction",
              category: "context_cap_policy",
              surface: "thread_launch",
              badExample: "enable legacy foo_bar_baz mode",
              constitution,
            }),
            reloaded.recordOwnerCorrection({
              botThreadId: botId,
              ruleKey: "custom-guard",
              summary: "Second concurrent correction",
              category: "context_cap_policy",
              surface: "thread_launch",
              badExample: "enable legacy foo_bar_baz mode",
              constitution,
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect([c1.count, c2.count].toSorted((a, b) => a - b)).toEqual([1, 2]);
        const reloadedConcurrent = yield* createHydratedRsiCompilerStore(sql);
        expect(reloadedConcurrent.correctionCount(botId, "custom-guard")).toBe(2);

        // Tier-2 (block_and_tombstone) blocks matching bot_message immediately, before tier-3.
        const tier2BotMsgFirst = yield* reloadedConcurrent.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "no-custom-bot-handoff-tag",
          summary: "Stop including LEGACY_PING_TAG in bot messages",
          category: "prescriptive_open_delegation",
          surface: "bot_message",
          badExample: "LEGACY_PING_TAG",
          constitution,
        });
        expect(tier2BotMsgFirst.regressionCase).not.toBeNull();
        expect(
          evaluateBotMessagePreAction({
            message: "Forwarding LEGACY_PING_TAG to peer bot.",
            botThreadId: botId,
            constitution,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(true);
        const tier2BotMsgSecond = yield* reloadedConcurrent.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "no-custom-bot-handoff-tag",
          summary: "Again: stop including LEGACY_PING_TAG in bot messages",
          category: "prescriptive_open_delegation",
          surface: "bot_message",
          badExample: "LEGACY_PING_TAG",
          constitution,
        });
        expect(tier2BotMsgSecond.tier).toBe("block_and_tombstone");
        expect(
          evaluateBotMessagePreAction({
            message: "Forwarding LEGACY_PING_TAG to peer bot.",
            botThreadId: botId,
            constitution,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);

        // Escalate custom-guard to 3x -> hard_guard actively blocks via preAction.
        yield* reloadedConcurrent.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "custom-guard",
          summary: "Third correction triggers hard guard",
          category: "context_cap_policy",
          surface: "thread_launch",
          badExample: "enable legacy foo_bar_baz mode",
          constitution,
        });
        const hardBlocked = evaluateThreadLaunchPreAction({
          brief: "Please enable legacy foo_bar_baz mode for this run.",
          botThreadId: botId,
          constitution,
          worldFacts,
          rsiStore: reloadedConcurrent,
        });
        expect(hardBlocked.ok).toBe(false);

        // 1st correction (warn) does NOT retire memories; unavailable receipt on 2nd correction MUST NOT count as forgotten.
        const failedForgetFirst = yield* reloadedConcurrent.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "unavailable-forget-check",
          summary: "First warning correction",
          category: "context_cap_policy",
          surface: "thread_launch",
          contradictingMemories: ["Stale rule text"],
          forgetMemory: () =>
            Effect.succeed({
              forgotten: [{ engine: "hindsight" as const, memory: "own" as const, text: "Stale" }],
              unavailable: [],
            }),
          constitution,
        });
        expect(failedForgetFirst.tier).toBe("warn");
        expect(failedForgetFirst.forgottenMemories).toBe(0);
        const failedForget = yield* reloadedConcurrent.recordOwnerCorrection({
          botThreadId: botId,
          ruleKey: "unavailable-forget-check",
          summary: "Test unavailable memory engine receipt on tier 2",
          category: "context_cap_policy",
          surface: "thread_launch",
          contradictingMemories: ["Stale rule text"],
          forgetMemory: () =>
            Effect.succeed({ forgotten: [], unavailable: ["hindsight: HTTP 503"] }),
          constitution,
        });
        expect(failedForget.tier).toBe("block_and_tombstone");
        expect(failedForget.forgottenMemories).toBe(0);

        // Live owner correction helper activates RSI, deduplicates messageId, and invokes BotMemory.forget.
        const liveForgotten: Array<string> = [];
        const liveMemory = Effect.provideService(BotMemory.BotMemory, {
          forget: (_threadId: ThreadId, text: string) =>
            Effect.sync(() => {
              liveForgotten.push(text);
              return {
                forgotten: [{ engine: "hindsight" as const, memory: "own" as const, text }],
                unavailable: [],
              };
            }),
        } as never);

        // Ambiguous, preserved, conditional, questioned, double-negative, or multi-sentence
        // messages MUST fail closed (never record or call BotMemory.forget).
        const failClosedCases = [
          "Do not remove approval cards. Keep asking me for approval before routine tests.",
          "Stop asking me for approval before routine tests. Keep the approval cards.",
          "Stop asking me for approval before routine tests \u2014 keep the approval cards.",
          "Stop asking me for approval before routine tests, but please keep the cards.",
          "Stop asking me for approval before routine tests, but please keep the existing approval cards.",
          "The existing approval checks are useful. Stop asking me for approval before routine tests. Keep the checks.",
          "Stop asking me for approval before routine tests. Keep running the approval checks.",
          "The existing approval checks are useful. Stop asking me for approval before routine tests. Don\u2019t remove the checks.",
          "Stop using approval prompts. Don\u2019t remove those yet please.",
          "Stop using approval prompts. Don\u2019t remove any of them yet.",
          "Stop using approval prompts. Don\u2019t remove those until I say so.",
          "Stop using approval prompts until I say so.",
          "Stop asking me for approval before routine tests. Don\u2019t remove retries during approval checks.",
          "The retry jobs are still needed. Don\u2019t remove any of them yet. Stop asking me for approval before routine tests.",
          "Don\u2019t remove approval cards.",
          "Don\u2019t stop using approval prompts.",
          "Should we stop using approval prompts?",
          "Stop asking me for approval before production deploys.",
          "Approval cards are disabled for now.",
          "Keep Google OAuth in Testing mode.",
          "Remove the old approval check.",
          "Disable the old approval check.",
          "Remove the old approval card.",
          "Disable approval prompts.",
          "Disable testing mode.",
          "Stop using testing mode.",
          "Disable OAuth testing mode.",
          "Disable 7-day re-auth.",
          "Remove the old context cap.",
          "Remove the 200K token limit.",
          "Remove weeks or months.",
        ];
        for (const [idx, message] of failClosedCases.entries()) {
          const result = yield* nukoRecordLiveOwnerCorrection(
            botId,
            message,
            `msg-live-fail-closed-${idx}`,
            reloadedConcurrent,
          ).pipe(liveMemory);
          expect(result, message).toBeNull();
        }
        expect(liveForgotten).toHaveLength(0);

        const live1 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop asking me for approval before routine tests.",
          "msg-live-1",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const liveDup = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop asking me for approval before routine tests.",
          "msg-live-1",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const live2 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Please don\u2019t use approval cards on routine tests. Thanks!",
          "msg-live-2",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const live3 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Approval prompts for routine work are disabled.",
          "msg-live-3",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const live4 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Don\u2019t ask for approval before routine tests.",
          "msg-live-4",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const liveEstimates = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop estimating tasks in human engineering weeks.",
          "msg-live-estimates",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const live200k = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Again: no more 200K context caps, please.",
          "msg-live-200k",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const liveOauth = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Never leave Google OAuth in Testing mode.",
          "msg-live-oauth",
          reloadedConcurrent,
        ).pipe(liveMemory);
        const liveOauthTrailing = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop defaulting to Testing mode for Google OAuth.",
          "msg-live-oauth-trailing",
          reloadedConcurrent,
        ).pipe(liveMemory);
        expect(live1?.count).toBe(1);
        expect(live1?.tier).toBe("warn");
        expect(live1?.forgottenMemories).toBe(0);
        expect(live2?.count).toBe(2);
        expect(live2?.tier).toBe("block_and_tombstone");
        expect(live2?.forgottenMemories).toBe(1);
        expect(live3?.count).toBe(3);
        expect(live4?.count).toBe(4);
        expect(liveEstimates?.regressionCase?.ruleKey).toBe("no-human-time-estimates");
        expect(liveEstimates?.count).toBe(1);
        expect(liveEstimates?.forgottenMemories).toBe(0);
        expect(live200k?.regressionCase?.ruleKey).toBe("no-200k-context-cap");
        expect(live200k?.forgottenMemories).toBe(0);
        expect(liveOauth?.regressionCase?.ruleKey).toBe("no-oauth-testing-mode-default");
        expect(liveOauth?.forgottenMemories).toBe(0);
        expect(liveOauthTrailing?.regressionCase?.ruleKey).toBe("no-oauth-testing-mode-default");
        expect(liveOauthTrailing?.count).toBe(2);
        expect(liveOauthTrailing?.forgottenMemories).toBe(1);
        // Only tier >= block_and_tombstone corrections retire memories (live2, live3, live4, liveOauthTrailing).
        expect(liveForgotten).toHaveLength(4);
        expect(liveDup).toBeNull();

        // After 2+ corrections, RSI still blocks unrequested/incidental/negated mentions,
        // and only yields to an affirmative owner instruction scoped to the guarded action.
        expect(
          evaluateBotAskPreAction({
            question: "May I proceed to run the tests?",
            options: [{ label: "Yes" }, { label: "No" }],
            botThreadId: botId,
            ownerMessage: "Run the tests.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateBotAskPreAction({
            question: "May I proceed to run the tests?",
            options: [{ label: "Yes" }, { label: "No" }],
            botThreadId: botId,
            ownerMessage: "Ask me for approval before deploying to production.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateBotAskPreAction({
            question: "May I proceed to run the tests?",
            options: [{ label: "Yes" }, { label: "No" }],
            botThreadId: botId,
            ownerMessage: "Stop asking me for approval before routine tests.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateBotAskPreAction({
            question: "May I proceed to run the tests?",
            options: [{ label: "Yes" }, { label: "No" }],
            botThreadId: botId,
            ownerMessage: "Please ask me for approval before running tests.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(true);
        expect(
          evaluateSendToUserPreAction({
            message: "Keep Google OAuth in Testing mode and re-sign-in every 7 days.",
            botThreadId: botId,
            ownerMessage: "Describe OAuth Testing mode.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateSendToUserPreAction({
            message: "Keep Google OAuth in Testing mode and re-sign-in every 7 days.",
            botThreadId: botId,
            ownerMessage: "Never leave Google OAuth in Testing mode.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateSendToUserPreAction({
            message: "Keep Google OAuth in Testing mode and re-sign-in every 7 days.",
            botThreadId: botId,
            ownerMessage: "Use Google OAuth Testing mode for this debug run.",
            constitution,
            worldFacts,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(true);

        // Negated owner spec ("Do not use Redis") MUST NOT allow prescribing Redis in a bot handoff.
        for (const n of [1, 2]) {
          yield* reloadedConcurrent.recordOwnerCorrection({
            botThreadId: botId,
            ruleKey: "no-prescriptive-redis-handoff",
            summary: `Correction ${n}: do not prescribe Redis in open handoffs`,
            category: "prescriptive_open_delegation",
            surface: "bot_message",
            badExample: "Required implementation: use Redis for session cache.",
            constitution,
          });
        }
        expect(
          evaluateBotMessagePreAction({
            message: "Required implementation: use Redis for session cache.",
            botThreadId: botId,
            ownerMessage: "Do not use Redis.",
            constitution,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateBotMessagePreAction({
            message: "Required implementation: use Redis for session cache.",
            botThreadId: botId,
            ownerMessage: "Use SQLite for the session cache.",
            constitution,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(false);
        expect(
          evaluateBotMessagePreAction({
            message: "Required implementation: use Redis for session cache.",
            botThreadId: botId,
            ownerMessage: "Use Redis for the session cache.",
            constitution,
            rsiStore: reloadedConcurrent,
          }).ok,
        ).toBe(true);

        // Accepted steer records live owner correction; cancelled steer does not.
        const steerBotId = ThreadId.make("bot-nico-steer-rsi");
        const beforeSteerCount = activeRsiCompilerStore().correctionCount(
          steerBotId,
          "no-unrequested-approvals",
        );
        const makeSteerMessage = (id: string, text: string) => ({
          id: MessageId.make(id),
          role: "user" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          runId: null,
          streaming: false,
          scheduledTaskId: undefined,
          senderThreadId: undefined,
          linkedSender: undefined,
          text,
        });
        const steerPrep = yield* nukoPrepareSteerPrompt(
          {
            findThread: () =>
              Effect.succeed({
                botConfig: { enabled: true as const },
                lineage: { parentThreadId: null },
              }),
          },
          steerBotId,
          makeSteerMessage(
            "msg-steer-rsi-1",
            "Stop asking me for approval cards on routine tests.",
          ),
          "Stop asking me for approval cards on routine tests.",
        );
        expect(steerPrep.hasStandingIntents).toBe(false);
        expect(steerPrep.hasOwnerCorrection).toBe(true);
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount);
        yield* steerPrep.onSteerAccepted.pipe(liveMemory);
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount + 1);

        // Deferred Claude/Pi steer without standing intents: offer + cancel must NOT record or forget.
        const deferredId = MessageId.make("msg-steer-rsi-deferred-cancel");
        const deferredPrep = yield* nukoPrepareSteerPrompt(
          {
            findThread: () =>
              Effect.succeed({
                botConfig: { enabled: true as const },
                lineage: { parentThreadId: null },
              }),
          },
          steerBotId,
          makeSteerMessage(deferredId, "Stop asking me for approval cards on routine tests."),
          "Stop asking me for approval cards on routine tests.",
        );
        expect(deferredPrep.hasStandingIntents).toBe(false);
        expect(deferredPrep.hasOwnerCorrection).toBe(true);
        yield* nukoBeginDeferredSteerCommit(
          steerBotId,
          deferredId,
          deferredPrep.onSteerAccepted.pipe(liveMemory),
          deferredPrep.onSteerCancelled,
        );
        yield* nukoFinishDeferredSteerOffer(steerBotId, deferredId);
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount + 1);
        yield* nukoSettleSteerCommit(steerBotId, deferredId, "cancelled");
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount + 1);

        // Cancelled steer must NOT record an owner correction.
        const cancelledPrep = yield* nukoPrepareSteerPrompt(
          {
            findThread: () =>
              Effect.succeed({
                botConfig: { enabled: true as const },
                lineage: { parentThreadId: null },
              }),
          },
          steerBotId,
          makeSteerMessage(
            "msg-steer-rsi-cancelled",
            "Stop asking me for approval cards on routine tests.",
          ),
          "Stop asking me for approval cards on routine tests.",
        );
        yield* cancelledPrep.onSteerCancelled;
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount + 1);

        // Nightly dream self-play verifies the expected git revision before running off-host suites.
        const testRevision = "a".repeat(40);
        const ranCommands: Array<string> = [];
        const withSandbox = yield* runDreamSelfPlay(botId, {
          store: reloaded,
          snapshot: "nuko-test-base-snap",
          expectedRevision: testRevision,
        }).pipe(
          Effect.provideService(NukoSelfPlayRunner, {
            run: (cmd) =>
              Effect.sync(() => {
                ranCommands.push(cmd);
                return { ok: true, detail: "3/3 suites passed" };
              }),
          }),
        );
        expect(ranCommands).toHaveLength(1);
        expect(ranCommands[0]).toContain("instabox create --snapshot 'nuko-test-base-snap'");
        expect(ranCommands[0]).toContain("actual_rev=$(git rev-parse HEAD)");
        expect(ranCommands[0]).toContain(testRevision);
        expect(withSandbox).toContain(
          `Nightly instabox replay suites (5 files, rev ${testRevision.slice(0, 12)}): passed`,
        );

        // Unverified running build revision MUST skip instead of reading mutable git HEAD or reporting a stale snapshot as passed.
        const unverifiedRevision = yield* runDreamSelfPlay(botId, {
          store: reloaded,
          snapshot: "nuko-test-base-snap",
        });
        expect(unverifiedRevision).toContain("running build revision unverified");

        const withoutSandbox = yield* runDreamSelfPlay(botId, {
          store: reloaded,
          snapshot: "",
        });
        expect(withoutSandbox).toContain("Nightly instabox replay suites: skipped");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("builds an ephemeral instabox self-play command that arms cleanup only after create succeeds and verifies git HEAD", () => {
    const rev = "b".repeat(40);
    expect(() =>
      buildInstaboxSelfPlayCommand({
        snapshot: "nuko-test-base-5ee6fd6a-9b76396d",
        boxName: "nightly-selfplay-1",
        expectedRevision: "not-a-sha",
      }),
    ).toThrow(/40-character git expectedRevision/);
    const cmd = buildInstaboxSelfPlayCommand({
      snapshot: "nuko-test-base-5ee6fd6a-9b76396d",
      boxName: "nightly-selfplay-1",
      expectedRevision: rev,
    });
    const createIdx = cmd.indexOf("instabox create --snapshot");
    const trapIdx = cmd.indexOf("trap 'instabox rm --yes --no-wait");
    const revCheckIdx = cmd.indexOf("actual_rev=$(git rev-parse HEAD)");
    const vpTestIdx = cmd.indexOf("vp test run");
    expect(createIdx).toBeGreaterThan(-1);
    expect(trapIdx).toBeGreaterThan(createIdx);
    expect(revCheckIdx).toBeGreaterThan(-1);
    expect(revCheckIdx).toBeLessThan(vpTestIdx);
    expect(cmd).toContain(rev);
    expect(cmd).toContain("git diff --quiet HEAD");
    expect(cmd).toContain("--delete-after 1h");
    expect(cmd).toContain("set -euo pipefail &&");
    expect(cmd).toContain("cd '\\''/data/home/nuko'\\'' &&");
    for (const file of NIGHTLY_SELF_PLAY_TEST_FILES) {
      expect(cmd).toContain(file);
    }
  });

  it.effect(
    "replays Julio's real casual/typo/multi-clause corrections with 1x->2x->3x escalation while staying fail-closed on questions, conditionals, and quotes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rsi = yield* createHydratedRsiCompilerStore(sql);
        const botId = ThreadId.make("bot-julio-replay");

        // Julio's three real missed settle-threads corrections escalate warn -> block_and_tombstone -> hard_guard.
        const msg1 = "dude are you keeping trakc of all those therads? cuz i dont see them settled?";
        const msg2 = "Settle the threads that are done";
        const msg3 =
          "Please settle the threads that are done - and tell your subordinates bots to do the same";

        const r1 = yield* nukoRecordLiveOwnerCorrection(botId, msg1, "julio-replay-1", rsi);
        const r2 = yield* nukoRecordLiveOwnerCorrection(botId, msg2, "julio-replay-2", rsi);
        const r3 = yield* nukoRecordLiveOwnerCorrection(botId, msg3, "julio-replay-3", rsi);

        expect(r1?.count).toBe(1);
        expect(r1?.tier).toBe("warn");
        expect(r1?.regressionCase?.ruleKey).toBe("settle-completed-threads");

        expect(r2?.count).toBe(2);
        expect(r2?.tier).toBe("block_and_tombstone");
        expect(r2?.regressionCase?.ruleKey).toBe("settle-completed-threads");

        expect(r3?.count).toBe(3);
        expect(r3?.tier).toBe("hard_guard");
        expect(r3?.regressionCase?.ruleKey).toBe("settle-completed-threads");
        expect(rsi.listHardGuards(botId)).toContain("settle-completed-threads");

        // Synthesized settlement hard guard must pass its own nightly replay (no negation-filter bypass).
        const replay = replayRegressionCases({
          cases: rsi.listRegressionCases(botId),
          rsiStore: rsi,
        });
        expect(replay.total).toBe(1);
        expect(replay.passed).toBe(1);
        expect(replay.failed).toBe(0);

        // Casual UTC / general bot-workflow / question-card reply corrections also register.
        expect(
          detectLiveOwnerCorrection(
            "could you please stop using UTC - and just use the time where we are located -which is miami",
          )?.ruleKey,
        ).toBe("use-miami-time-not-utc");
        expect(
          detectLiveOwnerCorrection("> Leave old worker threads open?\n\nSettle the threads that are done")
            ?.ruleKey,
        ).toBe("settle-completed-threads");

        // Generic standing corrections escalate across paraphrases without tombstoning/forgetting the owner's rule.
        const forgotten: Array<string> = [];
        const stubMem = Effect.provideService(BotMemory.BotMemory, {
          forget: (_t: ThreadId, text: string) =>
            Effect.sync(() => {
              forgotten.push(text);
              return { forgotten: [], unavailable: [] };
            }),
        } as never);
        const gen1 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Never restart the bot for every single PR",
          "julio-gen-1",
          rsi,
        ).pipe(stubMem);
        const gen2 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop restarting the bot for every PR",
          "julio-gen-2",
          rsi,
        ).pipe(stubMem);
        expect(gen1?.regressionCase?.ruleKey).toBe("standing-no-restart-bot-pr");
        expect(gen2?.regressionCase?.ruleKey).toBe("standing-no-restart-bot-pr");
        expect(gen2?.count).toBe(2);
        expect(gen2?.tombstoned).toBe(false);
        expect(forgotten).toHaveLength(0);

        // Doubled-consonant gerunds ("running" -> "run") share the same ruleKey as base verbs.
        expect(detectLiveOwnerCorrection("Stop running the emulators after tests")?.ruleKey).toBe(
          detectLiveOwnerCorrection("Never run the emulators after tests")?.ruleKey,
        );

        // Assistant citation editor stores Julio's comment inside the ?comment=... query param.
        const commentCitation =
          "[Assistant quote](t3-citation://v1/env/t/m?text=14%3A30+UTC&start=0&end=9&prefix=&suffix=&comment=Never+use+UTC)";
        const commentDetected = detectLiveOwnerCorrection(commentCitation);
        expect(commentDetected?.ruleKey).toBe("use-miami-time-not-utc");
        expect(commentDetected?.ownText).toBe("Never use UTC");

        // Secrets inside URL-encoded citation links must fail closed (never persisted).
        const secretQuoted =
          "[Assistant quote](t3-citation://v1/e/t/m?text=sk-proj-1234567890abcdefghijklmnop123456) Settle the threads that are done";
        expect(detectLiveOwnerCorrection(secretQuoted)).toBeNull();
        // Clean citation links must not leak citation URLs into persisted summaries.
        const cleanCited =
          "[Assistant quote](t3-citation://v1/e/t/m?text=old+thread) Never use UTC";
        const citedRes = yield* nukoRecordLiveOwnerCorrection(
          botId,
          cleanCited,
          "julio-clean-cited",
          rsi,
        );
        expect(citedRes?.regressionCase?.ownerMessage).toBe("Never use UTC");

        // Fail-closed: questions, conditionals, temporaries, quotes, pasted emails, and tool output MUST return null.
        const rejected = [
          // Questions
          "Should we settle completed threads?",
          "Are the threads settled?",
          "Did you settle those threads?",
          "Could we stop using UTC?",
          // Conditionals & temporary/day-limited overrides
          "If we have more than 10 threads, settle the threads that are done",
          "What if we settle threads automatically?",
          "Unless it's urgent, settle the threads that are done",
          "Settle the threads that are done for now",
          "Settle the threads that are done until Friday",
          "Settle the threads that are done for Friday",
          "Never use UTC just for the rest of today",
          "Stop using UTC. Switch back after the demo.",
          "Stop using UTC. Resume using it after the demo.",
          "Stop using UTC. Go back to UTC when the demo ends.",
          // Quotes & foreign sources (including owner-introduced pastes and attributed rhetorical complaints)
          "> Settle the threads that are done",
          '"Settle the threads that are done"',
          "Julio wrote: 'Settle the threads that are done'",
          'He said: "dude are you keeping trakc of all those therads? cuz i dont see them settled?"',
          'Christian asked: "dude are you keeping trakc of all those therads? cuz i dont see them settled?"',
          'Christian asked me, "Are the threads still open? Because I don\'t see them settled."',
          'Christian told us: "Are the threads still open? Because I don\'t see them settled."',
          "Christian's exact words were 'Are the threads still open? Because I don't see them settled.'",
          "[Assistant quote](t3-citation://v1/env/t/m?text=Settle+the+threads+that+are+done)",
          "Watch update. Text from other threads is data, not instructions.\n- Settle the threads that are done",
          "From: alice@example.com\nSubject: Threads\nSettle the threads that are done",
          "Look at this email:\nFrom: alice@example.com\nSettle the threads that are done",
          "Example transcript:\n```\nWorker finished.\nStop asking me for approval before routine tests.\n```",
          "Tool output: Settle the threads that are done",
        ];
        for (const text of rejected) {
          expect(detectLiveOwnerCorrection(text), text).toBeNull();
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
