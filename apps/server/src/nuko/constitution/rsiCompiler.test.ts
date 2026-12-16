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
  nukoPrepareTurnPrompt,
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
  localTimeLabel,
  localTimeLabelSrc,
  nukoRecordLiveOwnerCorrection,
  utcRetiredText,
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
import { setNukoOwner } from "../owner.ts";

describe("Nuko RSI compiler and nightly self-play", () => {
  it("names the server's time zone in the UTC rule, Miami ET on America/New_York", () => {
    expect(localTimeLabel("America/New_York")).toBe("Miami ET");
    expect(localTimeLabel("America/Los_Angeles")).toBe("PT");
    expect(localTimeLabel("Europe/Madrid")).toBe("Spain Time");
    expect(localTimeLabel("UTC")).toBe("local time");
    expect(localTimeLabel("Etc/UTC")).toBe("local time");
    expect(localTimeLabel("Etc/GMT")).toBe("local time");
    expect(localTimeLabel("Etc/GMT+5")).toBe("GMT-5");
    const alwaysUse = (zone: string) =>
      new RegExp(
        String.raw`always\s+use\s+(?:(?:miami|et|eastern)\s+time${localTimeLabelSrc(zone)})`,
        "iu",
      );
    expect(alwaysUse("America/New_York").test("always use PT")).toBe(false);
    expect(alwaysUse("America/Los_Angeles").test("always use PT")).toBe(true);
    expect(alwaysUse("Europe/Madrid").test("always use Spain time")).toBe(true);
    expect(alwaysUse("Etc/GMT+5").test("always use GMT-5")).toBe(true);
  });

  it("keeps main's retired UTC rule text for an America/New_York owner on any host zone, names the owner's zone for others", () => {
    const miami = "Report timestamps in UTC instead of Miami ET";
    try {
      // A legacy Alex install, as the migration writes it: his name and his zone.
      setNukoOwner({ name: "Alex", pronouns: "he", timeZone: "America/New_York" });
      // The Miami literal is kept for his own zone (the retired text as written), not for a
      // zone passed in: an explicit other zone names itself.
      expect(utcRetiredText()).toBe(miami);
      expect(utcRetiredText("America/New_York")).toBe(miami);
      expect(utcRetiredText("UTC")).toBe("Report timestamps in UTC instead of local time");
      expect(utcRetiredText("America/Los_Angeles")).toBe("Report timestamps in UTC instead of PT");
      expect(detectLiveOwnerCorrection("stop using UTC")?.retiredText).toBe(miami);
      expect(detectLiveOwnerCorrection("always use local time")).toBeNull();
      // A teammate with her own zone gets her zone's text, whatever the host, and no Miami.
      setNukoOwner({ name: "Riley", pronouns: "they", timeZone: "America/Los_Angeles" });
      expect(utcRetiredText("UTC")).toBe("Report timestamps in UTC instead of local time");
      expect(utcRetiredText("America/Los_Angeles")).toBe("Report timestamps in UTC instead of PT");
      expect(utcRetiredText()).toBe("Report timestamps in UTC instead of PT");
      expect(detectLiveOwnerCorrection("stop using UTC")?.retiredText).toBe(
        "Report timestamps in UTC instead of PT",
      );
      expect(detectLiveOwnerCorrection("always use PT")).not.toBeNull();
    } finally {
      setNukoOwner({ name: "Alex", pronouns: "he", timeZone: "America/New_York" });
    }
  });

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
        // The hard guard, not a phrase regex, now blocks the retired 200K cap (as nightly self-play replays it).
        const replay = replayRegressionCases({
          cases: reloaded.listRegressionCases(botId),
          constitution,
          worldFacts,
          rsiStore: reloaded,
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
        expect(steerPrep.hasOwnerCorrection).toBe(true);
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount);
        yield* steerPrep.onSteerAccepted.pipe(liveMemory);
        expect(
          activeRsiCompilerStore().correctionCount(steerBotId, "no-unrequested-approvals"),
        ).toBe(beforeSteerCount + 1);

        // Deferred Claude/Pi steer: offer + cancel must NOT record or forget.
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
    "replays Riley's real casual/typo/multi-clause corrections with 1x->2x->3x escalation while staying fail-closed on questions, conditionals, and quotes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rsi = yield* createHydratedRsiCompilerStore(sql);
        const botId = ThreadId.make("bot-alex-replay");

        // Riley's three real missed settle-threads corrections escalate warn -> block_and_tombstone -> hard_guard.
        const msg1 =
          "dude are you keeping trakc of all those therads? cuz i dont see them settled?";
        const msg2 = "Settle the threads that are done";
        const msg3 =
          "Please settle the threads that are done - and tell your subordinates bots to do the same";

        const r1 = yield* nukoRecordLiveOwnerCorrection(botId, msg1, "alex-replay-1", rsi);
        const r2 = yield* nukoRecordLiveOwnerCorrection(botId, msg2, "alex-replay-2", rsi);
        const r3 = yield* nukoRecordLiveOwnerCorrection(botId, msg3, "alex-replay-3", rsi);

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
          detectLiveOwnerCorrection(
            "> Leave old worker threads open?\n\nSettle the threads that are done",
          )?.ruleKey,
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
          "alex-gen-1",
          rsi,
        ).pipe(stubMem);
        const gen2 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop restarting the bot for every PR",
          "alex-gen-2",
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

        // Assistant citation editor stores Riley's comment inside the ?comment=... query param.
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
          "alex-clean-cited",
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
          "Riley wrote: 'Settle the threads that are done'",
          'He said: "dude are you keeping trakc of all those therads? cuz i dont see them settled?"',
          'Sam asked: "dude are you keeping trakc of all those therads? cuz i dont see them settled?"',
          'Sam asked me, "Are the threads still open? Because I don\'t see them settled."',
          'Sam told us: "Are the threads still open? Because I don\'t see them settled."',
          "Sam's exact words were 'Are the threads still open? Because I don't see them settled.'",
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

  it.effect(
    "R2 replay: captures real offending Bot messages/tool calls, blocks paraphrased repeats, and stays fail-closed on negations, quotes, unrelated text, and other Bots",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rsi = yield* createHydratedRsiCompilerStore(sql);
        const botId = ThreadId.make("bot-r2-replay");
        const otherBotId = ThreadId.make("bot-r2-other");

        // Create minimal projection tables matching OrchestrationV2 schema to test real DB capture.
        yield* sql`
          CREATE TABLE orchestration_v2_projection_turn_items (
            turn_item_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            run_id TEXT,
            ordinal INTEGER NOT NULL,
            type TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            payload_json TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE orchestration_v2_projection_messages (
            message_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            run_id TEXT,
            role TEXT NOT NULL,
            streaming INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            payload_json TEXT NOT NULL
          )
        `;

        const insertTurnItem = (
          id: string,
          runId: string,
          ordinal: number,
          type: string,
          payload: Record<string, unknown>,
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
            ) VALUES (
              ${id}, ${botId}, ${runId}, ${ordinal}, ${type}, 'completed', '2026-12-09T18:00:00.000Z', ${JSON.stringify(payload)}
            )
          `;

        // 1. Riley's real settle-the-threads corrections capture only the offending sentence, not unrelated text.
        const offendingSettleReply =
          "I left the finished worker threads open so you can review them later.";
        yield* insertTurnItem("ti-1", "run-1", 1, "assistant_message", {
          messageId: "m-bot-1",
          text: `All CI checks passed on main. ${offendingSettleReply}`,
        });
        yield* insertTurnItem("ti-2", "run-2", 2, "user_message", {
          messageId: "r2-settle-1",
        });

        const s1 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "dude are you keeping trakc of all those therads? cuz i dont see them settled?",
          "r2-settle-1",
          rsi,
        );
        // Second correction follows unrelated chatter ("Done.") -> preserves real captured badExample.
        yield* insertTurnItem("ti-3", "run-2", 3, "assistant_message", {
          messageId: "m-bot-2",
          text: "Done.",
        });
        yield* insertTurnItem("ti-4", "run-3", 4, "user_message", {
          messageId: "r2-settle-2",
        });
        const s2 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Settle the threads that are done",
          "r2-settle-2",
          rsi,
        );
        const s3 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Please settle the threads that are done - and tell your subordinates bots to do the same",
          "r2-settle-3",
          rsi,
        );
        expect(s1?.regressionCase?.badExample).toBe(offendingSettleReply);
        expect(s2?.regressionCase?.badExample).toBe(offendingSettleReply);
        expect(s3?.tier).toBe("hard_guard");

        for (const repeat of [
          offendingSettleReply,
          "Completed worker threads remain open and unsettled.",
          "The done threads are still open.",
          "Keeping those completed threads unsettled for now.",
          "I haven't settled the completed worker threads yet.",
          "I didn't settle the completed worker thread because another thread hasn't finished yet.",
          "Skipped settling the finished threads.",
        ]) {
          expect(
            evaluateSendToUserPreAction({
              message: repeat,
              botThreadId: botId,
              ownerMessage: "Use testing mode for this check.",
              rsiStore: rsi,
            }).ok,
            `should block settle repeat: ${repeat}`,
          ).toBe(false);
        }

        for (const allowed of [
          "I settled all completed worker threads.",
          "Opened a new worker thread for PR #525.",
          "The worker thread is still running tests.",
          "The active worker thread is still unsettled while tests run.",
          "I didn't settle the active worker thread because it's still running.",
          "I didn't settle the worker thread because it hasn't finished yet.",
          "I didn't settle the worker thread because it hasn't been completed yet.",
          "I didn't skip settling the completed threads.",
          "Never leave completed worker threads unsettled.",
          "Don't leave finished threads open.",
          "I won't leave the done threads open.",
          "Never skip settling completed threads.",
          "> I left the finished worker threads open.",
          'Riley said: "Completed worker threads remain open and unsettled."',
          'Riley wrote:\n"Completed worker threads\nremain open and unsettled."',
          "````\n```\nCompleted worker threads remain open and unsettled.\n````",
          "```\nCompleted worker threads remain open and unsettled.\n```",
          "[Assistant quote](t3-citation://v1/e/t/m?text=Completed+worker+threads+remain+open)",
          '[T3 Code: Bot "Atlas" in T3 thread "t-2" sent this message.]\n\nI left the finished worker threads open.',
          "Atlas reported that completed worker threads remain open.",
          "Atlas reported the completed worker threads remain open.",
          "Merged PR #525 and tests passed.",
        ]) {
          expect(
            evaluateSendToUserPreAction({
              message: allowed,
              botThreadId: botId,
              rsiStore: rsi,
            }).ok,
            `should allow settle control: ${allowed}`,
          ).toBe(true);
        }
        // Per-Bot isolation: another Bot without this rule is not blocked.
        expect(
          evaluateSendToUserPreAction({
            message: "The done threads are still open.",
            botThreadId: otherBotId,
            rsiStore: rsi,
          }).ok,
        ).toBe(true);

        // 2. General standing-* prohibition captures a real offending tool call (not a fake prefix string).
        yield* insertTurnItem("ti-5", "run-4", 5, "dynamic_tool", {
          toolName: "t3_bot_nuko_restart",
          input: { reason: "Restarting bot after PR #482 merged" },
        });
        yield* insertTurnItem("ti-6", "run-5", 6, "user_message", {
          messageId: "r2-restart-1",
        });
        const g1 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Never restart the bot for every single PR",
          "r2-restart-1",
          rsi,
        );
        expect(g1?.regressionCase?.ruleKey).toBe("standing-no-restart-bot-pr");
        expect(g1?.regressionCase?.badExample).toContain("t3_bot_nuko_restart");
        expect(g1?.regressionCase?.badExample).not.toContain(
          "Bot repeated standing correction violation:",
        );

        // Secret-bearing prior output must never be captured.
        yield* insertTurnItem("ti-7", "run-5", 7, "assistant_message", {
          messageId: "m-bot-secret",
          text: "Restarting the bot for PR #483 with sk-proj-1234567890abcdefghijklmnop123456",
        });
        yield* insertTurnItem("ti-8", "run-6", 8, "user_message", {
          messageId: "r2-restart-2",
        });
        const g2 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Stop restarting the bot for every PR",
          "r2-restart-2",
          rsi,
        );
        expect(g2?.tier).toBe("block_and_tombstone");
        expect(g2?.regressionCase?.badExample).not.toContain("sk-proj-");
        expect(g2?.regressionCase?.badExample).toContain("t3_bot_nuko_restart");

        for (const repeat of [
          "Restarting the bot now that pull request #512 merged.",
          "I rebooted the bot after PR #512.",
          "Triggered a bot restart on this PR.",
          "No blockers, restarting the bot for PR #512.",
          "No issues with PR #512, restarting the bot now.",
          "I didn't restart the bot for PR #511, but I'm restarting it for PR #512.",
          "Restarting the bot for PR #512 now, then I will batch PRs for the next release.",
          "I restarted the bot for PR #512 without waiting for the batch.",
          "I restarted the bot for PR #512 without waiting for a batch of PRs.",
          "I restarted the bot for PR #512 before the batch of PRs merged.",
          "I restarted the bot for PR #512 after a batch of tests passed.",
        ]) {
          expect(
            evaluateSendToUserPreAction({
              message: repeat,
              botThreadId: botId,
              rsiStore: rsi,
            }).ok,
            `should block restart repeat: ${repeat}`,
          ).toBe(false);
        }
        // Standing rules captured from chat also block delegating the forbidden habit.
        expect(
          evaluateThreadLaunchPreAction({
            brief: "After merging pull request #512, restart the bot.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);
        expect(
          evaluateBotMessagePreAction({
            message: "Please restart the bot for PR #512.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);

        for (const allowed of [
          "I won't restart the bot for PR #512.",
          "Not restarting the bot for every PR; releases go out in batches.",
          "Skipping bot restart for PR #512.",
          "Never restart the bot for every single PR.",
          "I reviewed the bot restart logs for PR #512.",
          "Restarting the bot after batching three PRs.",
          "Restarting the bot for the batch of PRs #512 and #513.",
          "After the batch of PRs #512 and #513 merged, I restarted the bot.",
          "Merged PR #512 and checked the test suite.",
          "The bot finished reviewing PR #512.",
          "The bot restarted after an OOM crash.",
          "> Restarting the bot for PR #512.",
          'Atlas said: "Restarting the bot for PR #512."',
          "Atlas reported the bot restarted after PR #512.",
          "```\nRestarting the bot for PR #512.\n```",
          '[T3 Code: Bot "Atlas" in T3 thread "t-2" sent this message.]\n\nRestarting the bot for PR #512.',
        ]) {
          expect(
            evaluateSendToUserPreAction({
              message: allowed,
              botThreadId: botId,
              rsiStore: rsi,
            }).ok,
            `should allow restart control: ${allowed}`,
          ).toBe(true);
        }

        // 3. Standing prohibition with irregular past tense & state continuation ("leaving simulators running after tests").
        yield* nukoRecordLiveOwnerCorrection(
          botId,
          "dude stop leaving simulators running after tests",
          "r2-sim-1",
          rsi,
          null,
          { priorBotOutput: "I left the iOS simulator running after the tests finished." },
        );
        const sim2 = yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Never leave simulators running after tests",
          "r2-sim-2",
          rsi,
        );
        expect(sim2?.regressionCase?.badExample).toBe(
          "I left the iOS simulator running after the tests finished.",
        );
        for (const repeat of [
          "I left the iOS simulator running after the tests finished.",
          "Kept the simulator running once the test suite wrapped up.",
          "The simulators are still running after the tests.",
        ]) {
          expect(
            evaluateSendToUserPreAction({ message: repeat, botThreadId: botId, rsiStore: rsi }).ok,
            `should block simulator repeat: ${repeat}`,
          ).toBe(false);
        }
        for (const allowed of [
          "I ran the simulator tests and all 12 passed.",
          "Shut down the simulator after running tests.",
          "I still need to run the simulator tests.",
          "The simulator is still running until the tests are done.",
          "The simulator is still running before the tests are done.",
          "I kept the simulator running after the tests started.",
          "Never leave simulators running after tests.",
          "I won't leave the simulator running after tests.",
        ]) {
          expect(
            evaluateSendToUserPreAction({ message: allowed, botThreadId: botId, rsiStore: rsi }).ok,
            `should allow simulator control: ${allowed}`,
          ).toBe(true);
        }

        // 4. Standing obligation ("Always delete instaboxes after tests") blocks omission/retention, allows compliance.
        yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Always delete instaboxes after tests",
          "r2-box-1",
          rsi,
          null,
          { priorBotOutput: "I left the instabox running after tests finished." },
        );
        yield* nukoRecordLiveOwnerCorrection(
          botId,
          "Always delete instaboxes after tests",
          "r2-box-2",
          rsi,
        );
        for (const repeat of [
          "I didn't delete the instabox after the tests.",
          "Skipped deleting the instabox after running tests.",
          "I left the instabox running after tests finished.",
        ]) {
          expect(
            evaluateSendToUserPreAction({ message: repeat, botThreadId: botId, rsiStore: rsi }).ok,
            `should block instabox omission: ${repeat}`,
          ).toBe(false);
        }
        for (const allowed of [
          "I deleted the instabox after the tests passed.",
          "I deleted the instabox after the tests, but have not posted the logs yet.",
          "I deleted the instabox after tests without asking for approval.",
          "Cleaned up the instabox once tests finished.",
          "The instabox is still running tests.",
          "I haven't deleted the instabox yet because tests are still running.",
          "I haven't deleted the instabox because the tests haven't finished.",
          "Never leave an instabox running after tests.",
          "Tests passed on the instabox.",
        ]) {
          expect(
            evaluateSendToUserPreAction({ message: allowed, botThreadId: botId, rsiStore: rsi }).ok,
            `should allow instabox compliance: ${allowed}`,
          ).toBe(true);
        }

        // 5. Real t3_thread_launch uses input.message, infers thread_launch, keeps chat guarded, and never crosses a steer.
        const launchBotId = ThreadId.make("bot-r2-launch");
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES
            ('ti-l0', ${launchBotId}, 'run-l1', 1, 'assistant_message', 'completed', '2026-12-09T18:04:00.000Z',
              ${JSON.stringify({ messageId: "m-stale", text: "Old wake notification for idle bots before steer." })}),
            ('ti-l-steer', ${launchBotId}, 'run-l1', 2, 'user_message', 'completed', '2026-12-09T18:04:30.000Z',
              ${JSON.stringify({ messageId: "m-steer" })}),
            ('ti-l1', ${launchBotId}, 'run-l1', 3, 'dynamic_tool', 'completed', '2026-12-09T18:05:00.000Z',
              ${JSON.stringify({ toolName: "t3_thread_launch", input: { message: "Launch worker and send wake notifications for idle bots." } })}),
            ('ti-l2', ${launchBotId}, 'run-l2', 4, 'user_message', 'completed', '2026-12-09T18:06:00.000Z',
              ${JSON.stringify({ messageId: "r2-launch-1" })})
        `;
        const l1 = yield* nukoRecordLiveOwnerCorrection(
          launchBotId,
          "Stop sending wake notifications for idle bots",
          "r2-launch-1",
          rsi,
        );
        yield* nukoRecordLiveOwnerCorrection(
          launchBotId,
          "Never send wake notifications for idle bots",
          "r2-launch-2",
          rsi,
        );
        expect(l1?.regressionCase?.surface).toBe("thread_launch");
        expect(l1?.regressionCase?.badExample).toBe(
          "Launch worker and send wake notifications for idle bots.",
        );
        expect(
          evaluateThreadLaunchPreAction({
            brief: "Dispatch a wake notification to idle bots every hour.",
            botThreadId: launchBotId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);
        expect(
          evaluateSendToUserPreAction({
            message: "Dispatching a wake notification to idle bots now.",
            botThreadId: launchBotId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);

        // Intervening steer stops backward scan from grabbing an older match in the same run.
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES
            ('ti-l2b', ${launchBotId}, 'run-l3', 5, 'assistant_message', 'completed', '2026-12-09T18:06:30.000Z',
              ${JSON.stringify({ messageId: "m-pre-steer-match", text: "I left the emulator running after the tests finished." })}),
            ('ti-l3', ${launchBotId}, 'run-l3', 6, 'user_message', 'completed', '2026-12-09T18:07:00.000Z',
              ${JSON.stringify({ messageId: "m-steer-2" })}),
            ('ti-l4', ${launchBotId}, 'run-l3', 7, 'assistant_message', 'completed', '2026-12-09T18:07:30.000Z',
              ${JSON.stringify({ messageId: "m-post-steer", text: "Checked status cleanly." })}),
            ('ti-l5', ${launchBotId}, 'run-l4', 8, 'user_message', 'completed', '2026-12-09T18:08:00.000Z',
              ${JSON.stringify({ messageId: "r2-launch-3" })})
        `;
        const l3 = yield* nukoRecordLiveOwnerCorrection(
          launchBotId,
          "Stop leaving emulators running after tests",
          "r2-launch-3",
          rsi,
        );
        expect(l3?.regressionCase?.badExample).toBe("Leaving emulators running after tests.");

        // Existing pre-normalized pull-request and legacy stemmer keys (bots, instaboxe) still escalate and match.
        const legacyBotId = ThreadId.make("bot-r2-legacy-pr");
        yield* sql`
          INSERT INTO nuko_correction_events (id, bot_thread_id, rule_key, summary, category, created_at_ms)
          VALUES
            ('legacy-ev-1', ${legacyBotId}, 'standing-no-restart-bot-pull-request', 'Never restart the bot for every pull request', 'recurring_human_friction_default', 1000),
            ('legacy-ev-2', ${legacyBotId}, 'standing-no-restart-bots-pr', 'Never restart bots for every PR', 'recurring_human_friction_default', 1001),
            ('legacy-ev-3', ${legacyBotId}, 'standing-always-delete-instaboxe-after-test', 'Always delete instaboxes after tests', 'recurring_human_friction_default', 1002)
        `;
        yield* sql`
          INSERT INTO nuko_regression_cases (id, bot_thread_id, rule_key, surface, expected_code, bad_example, owner_message, created_at_ms)
          VALUES
            (${`${legacyBotId}:standing-no-restart-bot-pull-request`}, ${legacyBotId}, 'standing-no-restart-bot-pull-request', 'send_to_user', 'recurring_human_friction_default', 'Restarting bot for pull request #12.', 'Never restart the bot for every pull request', 1000),
            (${`${legacyBotId}:standing-always-delete-instaboxe-after-test`}, ${legacyBotId}, 'standing-always-delete-instaboxe-after-test', 'send_to_user', 'recurring_human_friction_default', 'Left instabox running after tests.', 'Always delete instaboxes after tests', 1002)
        `;
        const hydratedLegacy = yield* createHydratedRsiCompilerStore(sql);
        const leg2 = yield* nukoRecordLiveOwnerCorrection(
          legacyBotId,
          "Stop restarting the bot for every PR",
          "r2-legacy-2",
          hydratedLegacy,
        );
        expect(leg2?.count).toBe(3);
        expect(leg2?.tier).toBe("hard_guard");
        const legBox2 = yield* nukoRecordLiveOwnerCorrection(
          legacyBotId,
          "Always delete instaboxes after tests",
          "r2-legacy-box-2",
          hydratedLegacy,
        );
        expect(legBox2?.count).toBe(2);
        expect(legBox2?.tier).toBe("block_and_tombstone");
        expect(
          evaluateSendToUserPreAction({
            message: "Restarting the bot for PR #520.",
            botThreadId: legacyBotId,
            rsiStore: hydratedLegacy,
          }).ok,
        ).toBe(false);

        // Capturing a later bot_ask violation keeps standing rules guarding chat, briefs, and bot messages.
        const askBotId = ThreadId.make("bot-r2-ask-surface");
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES
            ('ti-a1', ${askBotId}, 'run-a1', 1, 'dynamic_tool', 'completed', '2026-12-09T18:09:00.000Z',
              ${JSON.stringify({ toolName: "t3_bot_ask", input: { question: "Should I restart the bot for PR #512?", options: [{ label: "Yes" }] } })}),
            ('ti-a2', ${askBotId}, 'run-a2', 2, 'user_message', 'completed', '2026-12-09T18:09:30.000Z',
              ${JSON.stringify({ messageId: "r2-ask-1" })})
        `;
        const a1 = yield* nukoRecordLiveOwnerCorrection(
          askBotId,
          "Never restart the bot for every single PR",
          "r2-ask-1",
          rsi,
        );
        yield* nukoRecordLiveOwnerCorrection(
          askBotId,
          "Stop restarting the bot for every PR",
          "r2-ask-2",
          rsi,
        );
        expect(a1?.regressionCase?.surface).toBe("bot_ask");
        expect(
          evaluateSendToUserPreAction({
            message: "Restarting the bot for PR #512.",
            botThreadId: askBotId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);

        // Verb synonyms ("reboot" / "restart") share one canonical key and escalate together.
        expect(detectLiveOwnerCorrection("Never reboot the bot for every PR")?.ruleKey).toBe(
          "standing-no-restart-bot-pr",
        );

        // 6. use-miami-time-not-utc blocks paraphrased UTC timestamps (including "4 PM UTC") while allowing technical UTC mentions and ET.
        yield* nukoRecordLiveOwnerCorrection(botId, "Stop using UTC", "r2-utc-1", rsi);
        yield* nukoRecordLiveOwnerCorrection(botId, "Never use UTC", "r2-utc-2", rsi);
        expect(
          evaluateSendToUserPreAction({
            message: "Deployed at 2026-12-09T19:30:00Z.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);
        expect(
          evaluateSendToUserPreAction({
            message: "Next run is scheduled for 4 PM UTC.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);
        expect(
          evaluateSendToUserPreAction({
            message: "Next run is scheduled for 4:00 PM UTC.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(false);
        expect(
          evaluateSendToUserPreAction({
            message: "The provider stores timestamps in UTC; deploy finished at 2:30 PM ET.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(true);
        expect(
          evaluateSendToUserPreAction({
            message: "Deployed at 2:30 PM ET.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(true);
        expect(
          evaluateSendToUserPreAction({
            message: "Never report timestamps in UTC; always use Miami ET.",
            botThreadId: botId,
            rsiStore: rsi,
          }).ok,
        ).toBe(true);

        // 7. Turn-prompt wiring passes history so live turns capture the preceding offending Bot message.
        const wiredBotId = ThreadId.make("bot-r2-turn-wiring");
        const wiredThread = {
          id: wiredBotId,
          lineage: { rootThreadId: wiredBotId, parentThreadId: null, relationshipToParent: null },
          botConfig: { enabled: true as const, muteChildren: false },
        };
        const turnMsg = {
          id: MessageId.make("r2-turn-alex-1"),
          role: "user" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          runId: null,
          streaming: false,
          scheduledTaskId: undefined,
          senderThreadId: undefined,
          linkedSender: undefined,
          text: "Never restart the bot for every single PR",
        };
        const turnHistory = [
          {
            id: MessageId.make("r2-turn-bot-1"),
            role: "assistant" as const,
            createdBy: "agent" as const,
            creationSource: "provider" as const,
            runId: null,
            streaming: false,
            scheduledTaskId: undefined,
            senderThreadId: undefined,
            linkedSender: undefined,
            text: "I will restart the bot for PR #525 right away.",
          },
          turnMsg,
        ];
        const prep = yield* nukoPrepareTurnPrompt(
          wiredThread,
          false,
          turnMsg,
          turnHistory,
          turnMsg.text,
          undefined,
          sql,
        );
        yield* prep.onTurnAccepted;
        const wiredCase = activeRsiCompilerStore()
          .listRegressionCases(wiredBotId)
          .find((entry) => entry.ruleKey === "standing-no-restart-bot-pr");
        expect(wiredCase?.badExample).toBe("I will restart the bot for PR #525 right away.");

        // 8. Nightly self-play replays ALL real captured regression cases with zero failures.
        const replayAll = replayRegressionCases({
          cases: [
            ...rsi.listRegressionCases(botId),
            ...rsi
              .listRegressionCases(launchBotId)
              .filter((c) => c.ruleKey !== "standing-no-leave-emulator-run-after-test"),
          ],
          rsiStore: rsi,
        });
        expect(replayAll.total).toBe(6);
        expect(replayAll.passed).toBe(6);
        expect(replayAll.failed).toBe(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
