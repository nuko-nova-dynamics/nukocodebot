import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import {
  attachOwnerVerbatimMessage,
  createHydratedWorldFactStore,
  createWorldFactStore,
  evaluateBotAskPreAction,
  evaluateBotMessagePreAction,
  evaluateSendToUserPreAction,
  evaluateThreadLaunchPreAction,
  formatLaunchedAs,
  mergeLogicalLines,
} from "./preAction.ts";
import { createConstitutionStore } from "./store.ts";
import {
  clearTurnObservationsForTest,
  getTurnObservations,
  observationContradictsLiveClaim,
  recordTurnObservation,
} from "./turnObservations.ts";
import {
  appendRetainedItemText,
  createHydratedLaunchEffectProbeStore,
  EMPTY_RETAINED_ITEM_TEXT,
  evaluateWorkerEffectItems,
  extractLaunchEffectExpectation,
  makeLaunchEffectWatcher,
  nukoRegisterLaunchEffectProbe,
  retainedItemTextForEvaluation,
} from "./verifyEffect.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../owner.ts";
import { findMatchingLiveCorrectionSnippet, matchesCompiledGuard } from "./standingGuard.ts";
import { ownerMessageWithholdsMerge } from "./lineage.ts";
import { cmdItem, assistantItem } from "./preAction.testkit.ts";

// These tests assert the text Riley's installs get.
beforeEach(() => setNukoOwner({ name: "Riley", pronouns: "he" }));

describe("Nuko pre-action checks & verifyEffect", () => {
  it.effect("persists WorldFactStore visibility and hydrates without overwriting metadata", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedWorldFactStore(sql);
      yield* TestClock.setTime(10_000);
      yield* store.setRepoVisibility(
        "https://github.com/Nuko-Nova-Dynamics/nukocodebot.git",
        "public",
        "gh-api",
      );
      expect(store.getRepoVisibility("nuko-nova-dynamics/nukocodebot")).toBe("public");

      yield* TestClock.setTime(99_000);
      const reloaded = yield* createHydratedWorldFactStore(sql);
      expect(reloaded.getRepoVisibility("nuko-nova-dynamics/nukocodebot")).toBe("public");
      const rows = yield* sql<{ readonly source: string; readonly updated_at_ms: number }>`
        SELECT source, updated_at_ms FROM nuko_world_facts WHERE fact_key = 'repo:nuko-nova-dynamics/nukocodebot'
      `;
      expect(rows).toEqual([{ source: "gh-api", updated_at_ms: 10_000 }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("masks secrets in turn observations and enforces latest-per-tool live status provenance", () => {
    clearTurnObservationsForTest();
    const botId = ThreadId.make("bot-obs");
    const runId = RunId.make("run-obs");

    recordTurnObservation(botId, runId, "t3_thread_list", "2 threads active", 1_000);
    recordTurnObservation(
      botId,
      runId,
      "t3_bot_run",
      "token=sk-1234567890abcdefghijklmnop 0 of 16 instabox boxes running",
      2_000,
    );
    const saved = getTurnObservations(botId, runId);
    expect(saved).toHaveLength(2);
    expect(saved[1]?.summary).not.toContain("sk-1234567890abcdefghijklmnop");

    // Benign t3_thread_list cannot mask contradicting t3_bot_run.
    const blocked = evaluateSendToUserPreAction({
      message: "All 16 instabox boxes are running.",
      observations: saved,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("unverified_live_status");

    // Structured timedOut and nonzero exitCode inside MCP structuredContent still block live claims.
    recordTurnObservation(
      botId,
      runId,
      "t3_bot_run",
      { structuredContent: { timedOut: true, stdout: "" }, content: [] },
      2_500,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "All 16 instabox boxes are running.",
        observations: getTurnObservations(botId, runId),
      }).ok,
    ).toBe(false);

    recordTurnObservation(
      botId,
      runId,
      "t3_bot_run",
      { structuredContent: { stdout: "a".repeat(2_000), exitCode: 1 }, content: [] },
      2_600,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "All 16 instabox boxes are running.",
        observations: getTurnObservations(botId, runId),
      }).ok,
    ).toBe(false);

    // Unrelated t3_thread_list cannot clear a CI or instabox live claim.
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green.",
        observations: [
          { toolName: "t3_thread_list", summary: "2 threads active", observedAtMs: 1 },
        ],
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message: "All 16 instabox workers are running.",
        observations: [],
      }).ok,
    ).toBe(false);

    // pull_request_read is recorded and evaluates structured checks; pull_request_list checks the claimed PR + repo.
    const ciBot = ThreadId.make("bot-ci-obs");
    const ciRun = RunId.make("run-ci-obs");
    recordTurnObservation(
      ciBot,
      ciRun,
      "pull_request_list",
      {
        pullRequests: [
          {
            number: 472,
            url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/472",
            checksState: "passing",
          },
          {
            number: 473,
            url: "https://github.com/other/repo/pull/473",
            checksState: "passing",
          },
          {
            number: 473,
            url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/473",
            checksState: "failing",
          },
        ],
      },
      1_000,
    );
    // Same PR number in another repo, prefix-similar repo (acme/app-web vs acme/app), or unrelated Vitest cannot clear CI.
    recordTurnObservation(ciBot, ciRun, "t3_bot_run", "vitest: 18 tests passed, 0 failed", 1_200);
    recordTurnObservation(
      ciBot,
      ciRun,
      "t3_bot_run",
      "CI checks passed for acme/app-web#473 and https://github.com/acme/app/pull/473 and platform/acme/app PR #473",
      1_250,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for acme/app#473.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(true);
    // GitHub passing cannot verify a GitLab MR URL, an Azure DevOps visualstudio.com PR URL, or a percent-encoded Azure URL.
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://gitlab.com/acme/app/-/merge_requests/473.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message:
          "CI is green for https://acme.visualstudio.com/platform/_git/t3code/pullrequest/17.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message:
          "CI is green for **`https://dev.azure.com/acme/My%20Project/_git/My%20Repo/pullrequest/473`**.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(false);
    // Self-managed GitLab ports stay distinct in PR identity.
    const glBot = ThreadId.make("bot-gl-obs");
    const glRun = RunId.make("run-gl-obs");
    recordTurnObservation(
      glBot,
      glRun,
      "pull_request_read",
      {
        url: "https://gitlab.corp.internal:8443/acme/app/-/merge_requests/473",
        number: 473,
        checks: { passed: 2, pending: 0, failed: [] },
      },
      1_000,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://gitlab.corp.internal:9443/acme/app/-/merge_requests/473.",
        observations: getTurnObservations(glBot, glRun),
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://gitlab.corp.internal:8443/acme/app/-/merge_requests/473.",
        observations: getTurnObservations(glBot, glRun),
      }).ok,
    ).toBe(true);
    // Bracketed IPv6 hosts keep their host/port identity and cannot be verified by another host.
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://[::1]:8443/acme/app/-/merge_requests/473.",
        observations: getTurnObservations(glBot, glRun),
      }).ok,
    ).toBe(false);
    recordTurnObservation(
      glBot,
      glRun,
      "pull_request_read",
      {
        url: "https://[::1]:8443/acme/app/-/merge_requests/473",
        number: 473,
        checks: { passed: 2, pending: 0, failed: [] },
      },
      2_000,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://[::1]:8443/acme/app/-/merge_requests/473.",
        observations: getTurnObservations(glBot, glRun),
      }).ok,
    ).toBe(true);
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://[::1]:9443/acme/app/-/merge_requests/473.",
        observations: getTurnObservations(glBot, glRun),
      }).ok,
    ).toBe(false);
    // Canonical dev.azure.com pull_request_read verifies a legacy visualstudio.com claim for the same PR.
    const azBot = ThreadId.make("bot-az-obs");
    const azRun = RunId.make("run-az-obs");
    recordTurnObservation(
      azBot,
      azRun,
      "pull_request_read",
      {
        host: "dev.azure.com",
        repository: "acme/platform/_git/t3code",
        number: 17,
        checks: { passed: 2, pending: 0, failed: [] },
      },
      1_000,
    );
    expect(
      evaluateSendToUserPreAction({
        message:
          "CI is green for https://acme.visualstudio.com/platform/_git/t3code/pullrequest/17.",
        observations: getTurnObservations(azBot, azRun),
      }).ok,
    ).toBe(true);
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for acme/app#473.",
        observations: [
          {
            toolName: "t3_bot_run",
            summary: "CI checks passed for platform/acme/app PR #473",
            observedAtMs: 1_260,
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://github.com/nuko-nova-dynamics/nukocodebot/pull/473.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(false);
    // ready/autoMerge/merge-conflict without explicit passing CI cannot clear or falsely fail CI.
    recordTurnObservation(
      ciBot,
      ciRun,
      "t3_bot_open_prs",
      {
        pullRequests: [
          {
            url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/473",
            state: "ready",
            why: "no checks",
          },
          {
            url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/474",
            state: "blocked",
            why: "merge conflicts",
          },
        ],
      },
      1_400,
    );
    recordTurnObservation(
      ciBot,
      ciRun,
      "t3_bot_merge_check",
      {
        pullRequest: { url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/473" },
        autoMerge: true,
        reasons: [],
      },
      1_500,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://github.com/nuko-nova-dynamics/nukocodebot/pull/473.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for PR #472.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(true);
    // A fresh passing pull_request_read supersedes an earlier failing pull_request_list for the same PR.
    recordTurnObservation(
      ciBot,
      ciRun,
      "pull_request_read",
      {
        structuredContent: {
          host: "github.com",
          repository: "nuko-nova-dynamics/nukocodebot",
          number: 473,
          checks: { passed: 4, pending: 0, failed: [], incomplete: false },
        },
        content: [],
      },
      2_000,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://github.com/nuko-nova-dynamics/nukocodebot/pull/473.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(true);
    // Unscoped CI is green succeeds once the failing pull request passes (merge conflicts elsewhere do not fail CI).
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green.",
        observations: getTurnObservations(ciBot, ciRun),
      }).ok,
    ).toBe(true);

    // A newer clean observation from the same tool supersedes the stale failure.
    recordTurnObservation(botId, runId, "t3_bot_run", "16 of 16 boxes running, 0 failed", 3_000);
    expect(observationContradictsLiveClaim("16 of 16 boxes running, 0 failed")).toBe(false);
    expect(observationContradictsLiveClaim("16 boxes passed, 0 boxes failed")).toBe(false);
    expect(
      evaluateSendToUserPreAction({
        message: "All 16 instabox boxes are running.",
        observations: getTurnObservations(botId, runId),
      }).ok,
    ).toBe(true);
    // Box status alone still blocks an unrelated CI claim.
    expect(
      evaluateSendToUserPreAction({
        message: "All 16 instabox boxes are running and CI is green.",
        observations: getTurnObservations(botId, runId),
      }).ok,
    ).toBe(false);
    clearTurnObservationsForTest();
  });

  it("matches the current owner's name in approval and merge-hold patterns", () => {
    const launch = (brief: string) =>
      evaluateThreadLaunchPreAction({
        brief,
        constitution: createConstitutionStore(),
        worldFacts: createWorldFactStore(),
      }).ok;
    const cases = (name: string) => ({
      wrapper: launch(`Fix the parser.\nAsk ${name} for approval before running the tests.`),
      liveCorrection:
        findMatchingLiveCorrectionSnippet(
          "no-unrequested-approvals",
          "",
          `I will ask ${name} for approval before running the tests.`,
        ) !== null,
      mergeHold: ownerMessageWithholdsMerge(`Open the PR, then wait until ${name} review it.`),
    });
    const blocked = { wrapper: false, liveCorrection: true, mergeHold: true };
    const missed = { wrapper: true, liveCorrection: false, mergeHold: false };
    expect(cases("riley")).toEqual(blocked);
    expect(cases("alex")).toEqual(missed);
    setNukoOwner({ name: "Alex", pronouns: "they" });
    expect(cases("alex")).toEqual(blocked);
    expect(cases("riley")).toEqual(missed);
  });

  it("quotes another owner's verbatim message, and guards skip it as their words", () => {
    setNukoOwner({ name: "Riley", pronouns: "they" });
    const forwarded = attachOwnerVerbatimMessage(
      "Here is the bug report.",
      "first this\nmay I proceed to run the tests",
    );
    expect(forwarded).toBe(
      "[Riley's verbatim message:]\nfirst this\nmay I proceed to run the tests\n[/Riley's verbatim message]\n\nHere is the bug report.",
    );
    const guard = { ruleKey: "ask-before-tests", badExample: "may I proceed to run the tests" };
    expect(matchesCompiledGuard(guard, forwarded)).toBe(false);
    expect(matchesCompiledGuard(guard, "May I proceed to run the tests?")).toBe(true);
    // The wrapper names the owner it was written for; under another owner it is the Bot's text.
    setNukoOwner({ name: "Alex", pronouns: "he" });
    expect(matchesCompiledGuard(guard, forwarded)).toBe(true);
  });

  it("skips the verbatim quote of an owner whose name has a curly apostrophe or repeated spaces", () => {
    const guard = { ruleKey: "ask-before-tests", badExample: "may I proceed to run the tests" };
    for (const name of ["Siobhán O\u2019Connor", "Ana  Maria"]) {
      setNukoOwner({ name, pronouns: "she" });
      const forwarded = attachOwnerVerbatimMessage(
        "Here is the bug report.",
        "may I proceed to run the tests",
      );
      expect(forwarded.startsWith(`[${name}'s verbatim message: "`)).toBe(true);
      expect(matchesCompiledGuard(guard, forwarded)).toBe(false);
    }
  });

  it("holds a merge for an owner whose name lowercases to more letters, spelled as configured", () => {
    setNukoOwner({ name: "İpek", pronouns: "she" });
    expect(ownerMessageWithholdsMerge("Open the PR, then wait until İpek review it.")).toBe(true);
    expect(
      findMatchingLiveCorrectionSnippet(
        "no-unrequested-approvals",
        "",
        "I will ask İpek for approval before running the tests.",
      ),
    ).not.toBeNull();
  });

  it("matches an owner's name typed with a different hyphen than configured", () => {
    for (const [configured, typed] of [
      ["Anne\u2011Marie", "Anne\u2011Marie"],
      ["Anne\u2011Marie", "Anne-Marie"],
      ["Anne-Marie", "Anne\u2013Marie"],
    ] as const) {
      setNukoOwner({ name: configured, pronouns: "she" });
      expect(
        findMatchingLiveCorrectionSnippet(
          "no-unrequested-approvals",
          "",
          `I will ask ${typed} for approval before running the tests.`,
        ),
      ).not.toBeNull();
      expect(ownerMessageWithholdsMerge(`Open the PR, then wait until ${typed} review it.`)).toBe(
        true,
      );
    }
  });

  it("with no owner name set, holds a merge only on first-person words", () => {
    setNukoOwner({ name: "", pronouns: "they" });
    expect(ownerMessageWithholdsMerge("Ship it after the user check completes.")).toBe(false);
    expect(ownerMessageWithholdsMerge("Open the PR, then wait until I review it.")).toBe(true);
    expect(
      findMatchingLiveCorrectionSnippet(
        "no-unrequested-approvals",
        "",
        "I will ask the user for approval before running the tests.",
      ),
    ).toBeNull();
  });

  it("lets expiry and deadline dates through the human-time gate and still blocks estimates", () => {
    const send = (message: string) =>
      evaluateSendToUserPreAction({
        message,
        constitution: createConstitutionStore(),
        worldFacts: createWorldFactStore(),
      });
    expect(send("Your trial ends in 2 weeks.").ok).toBe(true);
    expect(send("The domain renews in 3 months; the invoice is due in 10 days.").ok).toBe(true);
    const estimate = send("I'll finish the build in 2 weeks.");
    expect(estimate.ok).toBe(false);
    expect(!estimate.ok && estimate.code).toBe("human_time_estimate");
    // A date in its own sentence never shields an estimate in the next one.
    expect(send("Your trial ends in 2 weeks.\nI'll finish the build in 2 weeks.").ok).toBe(false);
    // An owner correction never captures a date as the offending example for an RSI guard.
    const captured = (text: string) =>
      findMatchingLiveCorrectionSnippet("no-human-time-estimates", "", text);
    expect(captured("Your trial ends in 2 weeks.")).toBeNull();
    expect(captured("Your trial ends in 2 weeks. I'll finish the build in 2 weeks.")).toContain(
      "finish the build",
    );
  });

  it("merges indented Markdown bullet continuations and skips secret owner verbatim quotes", () => {
    const wrapped = mergeLogicalLines("- Never enforce a\n  200K context cap\n- Run focused tests");
    expect(wrapped).toEqual(["- Never enforce a 200K context cap", "- Run focused tests"]);

    const verdict = evaluateThreadLaunchPreAction({
      brief:
        "- Never hit the\n  200K context cap on long transcripts; use compaction instead\n- Implement the parser fix",
      constitution: createConstitutionStore(),
      worldFacts: createWorldFactStore(),
    });
    expect(verdict.ok).toBe(true);

    expect(attachOwnerVerbatimMessage("Here is the bug report.", "send claude the same bug")).toBe(
      '[Riley\'s verbatim message: "send claude the same bug"]\n\nHere is the bug report.',
    );
    expect(attachOwnerVerbatimMessage("Here is the bug report.", "line 1\n  indented line 2")).toBe(
      "[Riley's verbatim message:]\nline 1\n  indented line 2\n[/Riley's verbatim message]\n\nHere is the bug report.",
    );
    expect(
      attachOwnerVerbatimMessage(
        "Here is the bug report.",
        "use sk-1234567890abcdefghijklmnop to test",
      ),
    ).toBe("Here is the bug report.");
  });

  it("checks open delegation and routine approval cards cleanly", () => {
    const prescriptive = evaluateBotMessagePreAction({
      message: "What we need: add a new SQLite table and regex parser.",
      ownerMessage: "send claude the same bug",
      constitution: createConstitutionStore(),
    });
    expect(prescriptive.ok).toBe(false);
    if (!prescriptive.ok) expect(prescriptive.code).toBe("prescriptive_open_delegation");

    const sensitiveCard = evaluateBotAskPreAction({
      question: "May I proceed with the production DB migration?",
      options: [{ label: "Yes" }, { label: "No" }],
      constitution: createConstitutionStore(),
      worldFacts: createWorldFactStore(),
    });
    expect(sensitiveCard.ok).toBe(true);
  });

  it.effect("hydrates probe launchedAtMs from SQLite and wakes Bot on silent local fallback", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedLaunchEffectProbeStore(sql);
      const botId = ThreadId.make("bot-nico");
      const workerId = ThreadId.make("worker-fallback");
      const expected = extractLaunchEffectExpectation(
        "Split the full server test suite across 16 instabox boxes.",
      );
      expect(expected).toEqual({ kind: "instabox", expectedBoxCount: 16 });

      yield* TestClock.setTime(5_000);
      yield* store.register({
        workerThreadId: workerId,
        botThreadId: botId,
        workerTitle: "Run full suite",
        expectation: expected!,
      });

      yield* TestClock.setTime(100_000);
      const reloaded = yield* createHydratedLaunchEffectProbeStore(sql);
      expect(reloaded.listPending()[0]?.launchedAtMs).toBe(5_000);

      // Setup alone (instabox create) stays pending while active, and output-only exec failures do not certify.
      const setupOnly = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [cmdItem("c-create", "instabox create --name test")],
        elapsedMs: 10_000,
        settled: false,
      });
      expect(setupOnly.outcome).toBe("pending");

      const outputOnlyFailure = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [
          cmdItem("c-create", "instabox create --name test"),
          {
            ...cmdItem("c-exec-err", "instabox exec test -- vp test run"),
            output: "Process exited with exit code 1",
          } as never,
        ],
        elapsedMs: 95_000,
        settled: true,
      });
      expect(outputOnlyFailure.outcome).toBe("mismatch");

      const passingFailedWordTest = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [
          {
            ...cmdItem("c-exec-pass", "instabox exec test -- vp test run"),
            output: "PASS handles failed requests",
          } as never,
        ],
        elapsedMs: 20_000,
        settled: false,
      });
      expect(passingFailedWordTest.outcome).toBe("verified");

      const passingBoxesZeroFailed = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [
          {
            ...cmdItem("c-exec-pass-boxes", "instabox exec test -- vp test run"),
            output:
              "16 boxes passed, 0 boxes failed\n\u001b[32m✓\u001b[39m returns file not found for missing inputs",
          } as never,
        ],
        elapsedMs: 20_000,
        settled: false,
      });
      expect(passingBoxesZeroFailed.outcome).toBe("verified");

      const lateFallbackAfter32k = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [
          {
            ...cmdItem("c-exec-late-fallback", "instabox exec test -- vp test run"),
            output: `${"ok\n".repeat(12_000)}Fell back to local execution.`,
          } as never,
        ],
        elapsedMs: 20_000,
        settled: true,
      });
      expect(lateFallbackAfter32k.outcome).toBe("mismatch");

      // Failed instabox create stays pending rather than certifying, and instabox run verifies cleanly.
      const failedCreate = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [
          {
            ...cmdItem("c-fail", "instabox create --name test"),
            status: "failed",
            exitCode: 1,
          } as never,
        ],
        elapsedMs: 10_000,
        settled: false,
      });
      expect(failedCreate.outcome).toBe("pending");

      const instaboxRunOk = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [cmdItem("c-run", "instabox run -- vp test run apps/server/src/")],
        elapsedMs: 10_000,
        settled: false,
      });
      expect(instaboxRunOk.outcome).toBe("verified");

      // Even if instabox create ran first, running local vp test without instabox exec flags fallback.
      const fallbackEval = evaluateWorkerEffectItems({
        expectation: expected!,
        items: [
          cmdItem("c1", "instabox create --name test"),
          cmdItem("c2", "vp test run apps/server/src/nuko/constitution/lineage.test.ts"),
        ],
        elapsedMs: 30_000,
        settled: false,
      });
      expect(fallbackEval.outcome).toBe("mismatch");

      const wakes: Array<{
        readonly botThreadId: ThreadId;
        readonly urgent: boolean | undefined;
        readonly text: string;
      }> = [];
      const watcher = makeLaunchEffectWatcher({
        store: reloaded,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push({ botThreadId: wake.botThreadId, urgent: wake.urgent, text: wake.text });
              return true;
            }),
        },
        threads: {
          getThreadShell: () =>
            Effect.succeed({
              deletedAt: null,
              activeRunId: RunId.make("run-1"),
            } as never),
        },
        projections: {
          getThreadRecords: () =>
            Effect.succeed({
              turnItems: [
                cmdItem("c1", "vp test run --filter t3"),
                assistantItem("a1", "Instabox failed so I fell back to local execution."),
              ],
            } as never),
        },
      });

      yield* watcher.check();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.botThreadId).toBe(botId);
      expect(wakes[0]?.urgent).toBe(true);
      expect(wakes[0]?.text).toContain("verifyEffect mismatch");
      expect(reloaded.listPending()).toHaveLength(0);

      // Retrying registration on an already-alerted probe stays idempotent across reload.
      const reloadedAgain = yield* createHydratedLaunchEffectProbeStore(sql);
      yield* reloadedAgain.register({
        workerThreadId: workerId,
        botThreadId: botId,
        workerTitle: "Run full suite",
        expectation: expected!,
      });
      expect(reloadedAgain.listPending()).toHaveLength(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("persists a remote launch effect probe and verifies its remote turn items", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE nuko_launch_effect_probes (
          worker_thread_id TEXT PRIMARY KEY,
          bot_thread_id TEXT NOT NULL,
          worker_title TEXT NOT NULL,
          expectation_kind TEXT NOT NULL,
          expected_box_count INTEGER,
          launched_at_ms INTEGER NOT NULL,
          status TEXT NOT NULL
        )
      `;
      yield* sql`
        INSERT INTO nuko_launch_effect_probes (
          worker_thread_id, bot_thread_id, worker_title, expectation_kind, expected_box_count, launched_at_ms, status
        ) VALUES ('worker-legacy', 'bot-legacy', 'Legacy', 'instabox', 4, 100, 'pending')
      `;
      const migrated = yield* createHydratedLaunchEffectProbeStore(sql);
      expect(migrated.listPending()[0]?.workerEnvironmentId).toBeUndefined();
      yield* sql`UPDATE nuko_launch_effect_probes SET status = 'verified' WHERE worker_thread_id = 'worker-legacy'`;

      const botId = ThreadId.make("bot-nico");
      const workerId = ThreadId.make("worker-remote");
      const remoteEnvironmentId = EnvironmentId.make("env-box");
      const expected = extractLaunchEffectExpectation(
        "Run the full suite on instabox in the linked box.",
      );
      expect(expected).toEqual({ kind: "instabox", expectedBoxCount: null });
      yield* TestClock.setTime(7_000);
      yield* nukoRegisterLaunchEffectProbe({
        callerIsBot: true,
        botThreadId: botId,
        workerThreadId: workerId,
        workerEnvironmentId: remoteEnvironmentId,
        workerTitle: "Remote suite",
        brief: "Run the full suite on instabox in the linked box.",
        store: migrated,
      });
      const reloaded = yield* createHydratedLaunchEffectProbeStore(sql);
      const saved = reloaded.listPending().find((probe) => probe.workerThreadId === workerId);
      expect(saved?.workerEnvironmentId).toBe(remoteEnvironmentId);
      expect(saved?.launchedAtMs).toBe(7_000);

      const seenReads: Array<{ readonly environmentId: string; readonly threadId: string }> = [];
      const wakes: Array<{ readonly text: string; readonly subjectEnvironmentId: string }> = [];
      let remoteItems: ReadonlyArray<Record<string, unknown>> = [];
      let remoteActiveRunId: string | null = null;
      const watcher = makeLaunchEffectWatcher({
        store: reloaded,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push({
                text: wake.text,
                subjectEnvironmentId: String(wake.subject?.environmentId ?? ""),
              });
              return true;
            }),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: (
            _scope: unknown,
            environmentId: EnvironmentId,
            input: { readonly threadId: ThreadId },
          ) =>
            Effect.sync(() => {
              seenReads.push({ environmentId, threadId: input.threadId });
              return {
                thread: { activeRunId: remoteActiveRunId },
                items: remoteItems,
                recentRuns: [],
                nextPosition: null,
                hasMore: false,
              };
            }),
        } as never,
      });

      remoteActiveRunId = "run-remote";
      remoteItems = [
        {
          type: "command_execution",
          status: "completed",
          title: null,
          text: "$ instabox exec box -- vp test run\nPASS all tests",
        },
      ];
      yield* watcher.check();
      expect(seenReads).toEqual([{ environmentId: remoteEnvironmentId, threadId: workerId }]);
      expect(wakes).toHaveLength(0);
      const verified = yield* createHydratedLaunchEffectProbeStore(sql);
      expect(
        verified.listPending().find((probe) => probe.workerThreadId === workerId),
      ).toBeUndefined();

      yield* TestClock.setTime(10_000);
      yield* nukoRegisterLaunchEffectProbe({
        callerIsBot: true,
        botThreadId: botId,
        workerThreadId: ThreadId.make("worker-remote-fallback"),
        workerEnvironmentId: remoteEnvironmentId,
        workerTitle: "Remote suite",
        brief: "Run the full suite on instabox in the linked box.",
        store: reloaded,
      });
      remoteActiveRunId = null;
      remoteItems = [
        {
          type: "command_execution",
          status: "completed",
          title: null,
          text: "$ vp test run --filter t3\nPASS all tests",
        },
      ];
      yield* watcher.check();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.subjectEnvironmentId).toBe(remoteEnvironmentId);
      expect(wakes[0]?.text).toContain("verifyEffect mismatch");
      expect(wakes[0]?.text).toContain('threadId "worker-remote-fallback"');
      expect(wakes[0]?.text).toContain(`environmentId "${remoteEnvironmentId}"`);
      expect(wakes[0]?.text).toContain(`environmentId ${remoteEnvironmentId}`);

      yield* TestClock.setTime(20_000);
      yield* nukoRegisterLaunchEffectProbe({
        callerIsBot: true,
        botThreadId: botId,
        workerThreadId: ThreadId.make("worker-remote-silent"),
        workerEnvironmentId: remoteEnvironmentId,
        workerTitle: "Remote suite",
        brief: "Run the full suite on instabox in the linked box.",
        store: reloaded,
      });
      remoteItems = [
        {
          type: "assistant_message",
          status: "completed",
          title: null,
          text: "I ran the tests locally.",
        },
      ];
      yield* watcher.check();
      expect(wakes).toHaveLength(2);
      expect(wakes[1]?.text).toContain("verifyEffect mismatch");
      expect(wakes[1]?.text).toContain('threadId "worker-remote-silent"');
      expect(wakes[1]?.text).toContain(`environmentId "${remoteEnvironmentId}"`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reads remote timeline continuations before flagging a fallback mismatch", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedLaunchEffectProbeStore(sql);
      const botId = ThreadId.make("bot-remote-continuation");
      const workerId = ThreadId.make("worker-remote-continuation");
      const remoteEnvironmentId = EnvironmentId.make("env-box-continuation");
      yield* store.register({
        workerThreadId: workerId,
        workerEnvironmentId: remoteEnvironmentId,
        botThreadId: botId,
        workerTitle: "Remote suite",
        expectation: { kind: "instabox", expectedBoxCount: null },
      });
      const head = "$ instabox exec box -- vp test run\n" + "ok\n".repeat(20);
      const tail = "\n".repeat(0) + "Fell back to local execution.";
      const itemReads: Array<{ readonly itemId?: string; readonly textOffset?: number }> = [];
      const wakes: Array<string> = [];
      const watcher = makeLaunchEffectWatcher({
        store,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push(wake.text);
              return true;
            }),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: (
            _scope: unknown,
            _environmentId: EnvironmentId,
            input: {
              readonly itemId?: string;
              readonly textOffset?: number;
            },
          ) =>
            Effect.sync(() => {
              itemReads.push({
                ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
                ...(input.textOffset === undefined ? {} : { textOffset: input.textOffset }),
              });
              return input.itemId === undefined
                ? {
                    thread: { activeRunId: null },
                    items: [
                      {
                        itemId: "cmd-continuation",
                        type: "command_execution",
                        status: "completed",
                        title: null,
                        text: head,
                        textTruncated: true,
                        nextTextOffset: head.length,
                      },
                    ],
                    recentRuns: [],
                    nextPosition: 1,
                    hasMore: false,
                  }
                : {
                    thread: { activeRunId: null },
                    items: [
                      {
                        itemId: input.itemId,
                        type: "command_execution",
                        status: "completed",
                        title: null,
                        text: tail,
                        textTruncated: false,
                      },
                    ],
                    recentRuns: [],
                    nextPosition: 1,
                    hasMore: false,
                  };
            }),
        } as never,
      });
      yield* watcher.check();
      expect(itemReads).toEqual([{}, { itemId: "cmd-continuation", textOffset: head.length }]);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("verifyEffect mismatch");
      expect(store.listPending()).toHaveLength(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("recognizes a multiline command from its structured input", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedLaunchEffectProbeStore(sql);
      const workerId = ThreadId.make("worker-remote-multiline");
      const remoteEnvironmentId = EnvironmentId.make("env-box-multiline");
      yield* store.register({
        workerThreadId: workerId,
        workerEnvironmentId: remoteEnvironmentId,
        botThreadId: ThreadId.make("bot-remote-multiline"),
        workerTitle: "Remote suite",
        expectation: { kind: "instabox", expectedBoxCount: null },
      });
      const wakes: Array<string> = [];
      const watcher = makeLaunchEffectWatcher({
        store,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push(wake.text);
              return true;
            }),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: () =>
            Effect.succeed({
              thread: { activeRunId: null },
              items: [
                {
                  type: "command_execution",
                  status: "completed",
                  title: null,
                  input: "cd /repo\ninstabox exec box -- vp test run",
                  text: "$ cd /repo\ninstabox exec box -- vp test run\nPASS all tests",
                  exitCode: 0,
                  textTruncated: false,
                },
              ],
              recentRuns: [],
              nextPosition: 1,
              hasMore: false,
            }),
        } as never,
      });
      yield* watcher.check();
      expect(wakes).toEqual([]);
      expect(store.listPending()).toHaveLength(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("uses the remote command exit code instead of output failure text", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedLaunchEffectProbeStore(sql);
      const remoteEnvironmentId = EnvironmentId.make("env-box-exit");
      const wakes: Array<string> = [];
      const watcher = makeLaunchEffectWatcher({
        store,
        delayMs: 0,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push(wake.text);
              return true;
            }),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: () =>
            Effect.succeed({
              thread: { activeRunId: null },
              items: [
                {
                  type: "command_execution",
                  status: "completed",
                  title: null,
                  input: "instabox exec box -- rg -n ENOENT logs",
                  text: "$ instabox exec box -- rg -n ENOENT logs\nlogs/fixture.txt:12:ENOENT",
                  exitCode: 0,
                  textTruncated: false,
                },
              ],
              recentRuns: [],
              nextPosition: 1,
              hasMore: false,
            }),
        } as never,
      });
      yield* store.register({
        workerThreadId: ThreadId.make("worker-remote-exit-ok"),
        workerEnvironmentId: remoteEnvironmentId,
        botThreadId: ThreadId.make("bot-remote-exit"),
        workerTitle: "Remote suite",
        expectation: { kind: "instabox", expectedBoxCount: null },
      });
      yield* watcher.check();
      expect(wakes).toEqual([]);
      expect(store.listPending()).toHaveLength(0);

      const failedWatcher = makeLaunchEffectWatcher({
        store,
        delayMs: 0,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push(wake.text);
              return true;
            }),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: () =>
            Effect.succeed({
              thread: { activeRunId: null },
              items: [
                {
                  type: "command_execution",
                  status: "completed",
                  title: null,
                  input: "instabox exec box -- vp test run",
                  text: "$ instabox exec box -- vp test run\nPASS all tests",
                  exitCode: 1,
                  textTruncated: false,
                },
              ],
              recentRuns: [],
              nextPosition: 1,
              hasMore: false,
            }),
        } as never,
      });
      yield* store.register({
        workerThreadId: ThreadId.make("worker-remote-exit-fail"),
        workerEnvironmentId: remoteEnvironmentId,
        botThreadId: ThreadId.make("bot-remote-exit"),
        workerTitle: "Remote suite",
        expectation: { kind: "instabox", expectedBoxCount: null },
      });
      yield* failedWatcher.check();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("verifyEffect mismatch");
      expect(store.listPending()).toHaveLength(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("times out a stalled remote probe and keeps it pending", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedLaunchEffectProbeStore(sql);
      const workerId = ThreadId.make("worker-remote-stalled");
      yield* store.register({
        workerThreadId: workerId,
        workerEnvironmentId: EnvironmentId.make("env-box-stalled"),
        botThreadId: ThreadId.make("bot-remote-stalled"),
        workerTitle: "Remote suite",
        expectation: { kind: "instabox", expectedBoxCount: null },
      });
      const watcher = makeLaunchEffectWatcher({
        store,
        remoteTimeoutMs: 1_000,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: () => Effect.die("stalled probe must not wake"),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: () => Effect.never,
        } as never,
      });
      const fiber = yield* watcher.check().pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      expect(store.listPending()).toHaveLength(1);
      expect(store.listPending()[0]?.workerThreadId).toBe(workerId);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps remote scan pagination progress across timeouts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedLaunchEffectProbeStore(sql);
      const workerId = ThreadId.make("worker-remote-resume");
      const remoteEnvironmentId = EnvironmentId.make("env-box-resume");
      yield* store.register({
        workerThreadId: workerId,
        workerEnvironmentId: remoteEnvironmentId,
        botThreadId: ThreadId.make("bot-remote-resume"),
        workerTitle: "Remote suite",
        expectation: { kind: "instabox", expectedBoxCount: null },
      });
      const fullText = "$ instabox exec box -- vp test run\n" + "ok\n".repeat(80);
      const pageSize = 15;
      const continuationOffsets: Array<number> = [];
      const wakes: Array<string> = [];
      const watcher = makeLaunchEffectWatcher({
        store,
        remoteTimeoutMs: 1_000,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
        bots: {
          wakeLinkedLaunch: (wake) =>
            Effect.sync(() => {
              wakes.push(wake.text);
              return true;
            }),
        },
        threads: {
          getThreadShell: () => Effect.die("remote probe must not read local threads"),
        },
        projections: {
          getThreadRecords: () => Effect.die("remote probe must not read local projections"),
        },
        forwarding: {
          readThread: (
            _scope: unknown,
            _environmentId: EnvironmentId,
            input: { readonly itemId?: string; readonly textOffset?: number },
          ) =>
            Effect.sleep("600 millis").pipe(
              Effect.as(
                input.itemId === undefined
                  ? {
                      thread: { activeRunId: null },
                      items: [
                        {
                          itemId: "cmd-resume",
                          type: "command_execution",
                          status: "completed",
                          title: null,
                          text: fullText.slice(0, pageSize),
                          textTruncated: true,
                          nextTextOffset: pageSize,
                          exitCode: 0,
                        },
                      ],
                      recentRuns: [],
                      nextPosition: 1,
                      hasMore: false,
                    }
                  : (() => {
                      const offset = input.textOffset ?? 0;
                      continuationOffsets.push(offset);
                      const end = offset + pageSize;
                      const textTruncated = end < fullText.length;
                      return {
                        thread: { activeRunId: null },
                        items: [
                          {
                            itemId: "cmd-resume",
                            type: "command_execution",
                            status: "completed",
                            title: null,
                            text: fullText.slice(offset, end),
                            textTruncated,
                            ...(textTruncated ? { nextTextOffset: end } : {}),
                            exitCode: 0,
                          },
                        ],
                        recentRuns: [],
                        nextPosition: 1,
                        hasMore: false,
                      };
                    })(),
              ),
            ),
        } as never,
      });

      for (let pass = 0; pass < 20; pass += 1) {
        const fiber = yield* watcher.check().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(fiber);
      }

      expect(wakes).toEqual([]);
      expect(store.listPending()).toHaveLength(0);
      expect(continuationOffsets.length).toBeGreaterThan(3);
      expect(continuationOffsets).toContain(pageSize * 2);
      expect(
        continuationOffsets.filter((offset) => offset === pageSize).length,
      ).toBeLessThanOrEqual(2);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "refreshes an unfinished command after a timeout before verifying a settled remote scan",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* createHydratedLaunchEffectProbeStore(sql);
        const workerId = ThreadId.make("worker-remote-stale-command");
        const remoteEnvironmentId = EnvironmentId.make("env-box-stale-command");
        yield* store.register({
          workerThreadId: workerId,
          workerEnvironmentId: remoteEnvironmentId,
          botThreadId: ThreadId.make("bot-remote-stale-command"),
          workerTitle: "Remote suite",
          expectation: { kind: "instabox", expectedBoxCount: null },
        });
        const wakes: Array<string> = [];
        const refreshCalls: Array<string> = [];
        let pageCalls = 0;
        const watcher = makeLaunchEffectWatcher({
          store,
          remoteTimeoutMs: 1_000,
          homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
          bots: {
            wakeLinkedLaunch: (wake) =>
              Effect.sync(() => {
                wakes.push(wake.text);
                return true;
              }),
          },
          threads: {
            getThreadShell: () => Effect.die("remote probe must not read local threads"),
          },
          projections: {
            getThreadRecords: () => Effect.die("remote probe must not read local projections"),
          },
          forwarding: {
            readThread: (
              _scope: unknown,
              _environmentId: EnvironmentId,
              input: { readonly itemId?: string },
            ) =>
              Effect.gen(function* () {
                if (input.itemId !== undefined) {
                  refreshCalls.push(input.itemId);
                  return {
                    thread: { activeRunId: null },
                    items: [
                      {
                        itemId: input.itemId,
                        type: "command_execution",
                        status: "completed",
                        title: null,
                        text: "$ instabox exec box -- vp test run\nPASS all tests",
                        exitCode: 0,
                        textTruncated: false,
                      },
                    ],
                    recentRuns: [],
                    nextPosition: 1,
                    hasMore: false,
                  };
                }
                pageCalls += 1;
                if (pageCalls === 1) {
                  return {
                    thread: { activeRunId: null },
                    items: [
                      {
                        itemId: "cmd-stale",
                        type: "command_execution",
                        status: "running",
                        title: null,
                        text: "$ instabox exec box -- vp test run\n",
                        textTruncated: false,
                      },
                    ],
                    recentRuns: [],
                    nextPosition: 1,
                    hasMore: true,
                  };
                }
                if (pageCalls === 2) return yield* Effect.never;
                return {
                  thread: { activeRunId: null },
                  items: [],
                  recentRuns: [],
                  nextPosition: 1,
                  hasMore: false,
                };
              }),
          } as never,
        });

        const first = yield* watcher.check().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(first);
        expect(store.listPending()).toHaveLength(1);

        yield* watcher.check();
        expect(wakes).toEqual([]);
        expect(refreshCalls).toEqual(["cmd-stale"]);
        expect(store.listPending()).toHaveLength(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  const remoteProbeWatcher = (input: {
    readonly store: Parameters<typeof makeLaunchEffectWatcher>[0]["store"];
    readonly wakes: Array<string>;
    readonly remoteTimeoutMs?: number;
    readonly readThread: (input: {
      readonly itemId?: string;
      readonly textOffset?: number;
      readonly afterPosition?: number;
    }) => Effect.Effect<unknown>;
  }) =>
    makeLaunchEffectWatcher({
      store: input.store,
      ...(input.remoteTimeoutMs === undefined ? {} : { remoteTimeoutMs: input.remoteTimeoutMs }),
      homeEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
      bots: {
        wakeLinkedLaunch: (wake) =>
          Effect.sync(() => {
            input.wakes.push(wake.text);
            return true;
          }),
      },
      threads: {
        getThreadShell: () => Effect.die("remote probe must not read local threads"),
      },
      projections: {
        getThreadRecords: () => Effect.die("remote probe must not read local projections"),
      },
      forwarding: {
        readThread: (_scope: unknown, _environmentId: EnvironmentId, read: never) =>
          input.readThread(read),
      } as never,
    });

  const remoteReadResult = (input: {
    readonly items: ReadonlyArray<Record<string, unknown>>;
    readonly hasMore?: boolean;
  }) => ({
    thread: { activeRunId: null },
    items: input.items,
    recentRuns: [],
    nextPosition: input.items.length === 0 ? null : 5,
    hasMore: input.hasMore ?? false,
  });

  it.effect(
    "alerts on a resumed scan when a command that was running later reports a local fallback",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const started = "$ instabox exec box -- vp test run\n";
        const finished = `${started}Fell back to local execution.\nPASS all tests`;
        let completed = false;
        let stallSecondPage = true;
        const command = () => ({
          itemId: "cmd-late-fallback",
          type: "command_execution",
          status: completed ? "completed" : "running",
          title: null,
          text: completed ? finished : started,
          textTruncated: false,
          ...(completed ? { exitCode: 0 } : {}),
        });
        const readThread = (read: { readonly itemId?: string; readonly afterPosition?: number }) =>
          Effect.gen(function* () {
            if (read.itemId !== undefined) return remoteReadResult({ items: [command()] });
            if ((read.afterPosition ?? -1) < 5) {
              return remoteReadResult({ items: [command()], hasMore: true });
            }
            if (stallSecondPage) return yield* Effect.never;
            return remoteReadResult({ items: [] });
          });
        const register = (
          store: Effect.Success<ReturnType<typeof createHydratedLaunchEffectProbeStore>>,
          workerId: string,
        ) =>
          store.register({
            workerThreadId: ThreadId.make(workerId),
            workerEnvironmentId: EnvironmentId.make("env-box-late-fallback"),
            botThreadId: ThreadId.make("bot-remote-late-fallback"),
            workerTitle: "Remote suite",
            expectation: { kind: "instabox", expectedBoxCount: null },
          });

        const resumedStore = yield* createHydratedLaunchEffectProbeStore(sql);
        yield* register(resumedStore, "worker-resumed");
        const resumedWakes: Array<string> = [];
        const resumed = remoteProbeWatcher({
          store: resumedStore,
          wakes: resumedWakes,
          remoteTimeoutMs: 1_000,
          readThread,
        });
        const first = yield* resumed.check().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(first);
        expect(resumedStore.listPending()).toHaveLength(1);

        completed = true;
        stallSecondPage = false;
        yield* resumed.check();

        const freshStore = yield* createHydratedLaunchEffectProbeStore(sql);
        yield* register(freshStore, "worker-fresh");
        const freshWakes: Array<string> = [];
        yield* remoteProbeWatcher({ store: freshStore, wakes: freshWakes, readThread }).check();

        expect(freshWakes).toHaveLength(1);
        expect(freshWakes[0]).toContain("verifyEffect mismatch");
        expect(resumedWakes).toHaveLength(1);
        expect(resumedWakes[0]).toContain("verifyEffect mismatch");
        expect(resumedStore.listPending()).toHaveLength(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "reaches a verdict within bounded passes when each read nearly fills the deadline",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* createHydratedLaunchEffectProbeStore(sql);
        yield* store.register({
          workerThreadId: ThreadId.make("worker-remote-slow"),
          workerEnvironmentId: EnvironmentId.make("env-box-slow"),
          botThreadId: ThreadId.make("bot-remote-slow"),
          workerTitle: "Remote suite",
          expectation: { kind: "instabox", expectedBoxCount: null },
        });
        const fullText = "$ instabox exec box -- vp test run\nError: box exited with code 1";
        const split = 20;
        let reads = 0;
        const wakes: Array<string> = [];
        const watcher = remoteProbeWatcher({
          store,
          wakes,
          remoteTimeoutMs: 100,
          readThread: (read) =>
            Effect.sleep("65 millis").pipe(
              Effect.map(() => {
                reads += 1;
                const command = (offset: number, end: number, done: boolean) => ({
                  itemId: "cmd-slow",
                  type: "command_execution",
                  status: done ? "failed" : "running",
                  title: null,
                  text: fullText.slice(offset, end),
                  textTruncated: end < fullText.length,
                  ...(end < fullText.length ? { nextTextOffset: end } : {}),
                  ...(done ? { exitCode: 1 } : {}),
                });
                if (read.itemId !== undefined) {
                  const offset = read.textOffset ?? 0;
                  return remoteReadResult({
                    items: [command(offset, fullText.length, offset === 0)],
                  });
                }
                if ((read.afterPosition ?? -1) < 5) {
                  return remoteReadResult({ items: [command(0, split, false)], hasMore: true });
                }
                return remoteReadResult({ items: [] });
              }),
            ),
        });

        for (let pass = 1; pass <= 4; pass += 1) {
          expect(store.listPending()).toHaveLength(1);
          const fiber = yield* watcher.check().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("200 millis");
          yield* Fiber.join(fiber);
          expect(reads).toBe(pass);
        }

        expect(store.listPending()).toHaveLength(0);
        expect(wakes).toHaveLength(1);
        expect(wakes[0]).toContain("verifyEffect mismatch");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reads past the last known page before a resumed scan commits a verdict", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const started = "$ instabox exec box -- vp test run\n";
      let completed = false;
      let stall: "pages" | "items" | null = "pages";
      const timeline = () => [
        {
          position: 1,
          item: {
            itemId: "cmd-last-page",
            type: "command_execution",
            status: completed ? "completed" : "running",
            title: null,
            text: completed ? `${started}PASS all tests` : started,
            textTruncated: false,
            ...(completed ? { exitCode: 0 } : {}),
          },
        },
        {
          position: 2,
          item: {
            itemId: "msg-started",
            type: "assistant_message",
            status: "completed",
            title: null,
            text: "Started the suite on the box.",
            textTruncated: false,
          },
        },
        ...(completed
          ? [
              {
                position: 3,
                item: {
                  itemId: "msg-fallback",
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  text: "The box stopped responding, so I fell back to running the suite locally.",
                  textTruncated: false,
                },
              },
            ]
          : []),
      ];
      const page = (rows: ReturnType<typeof timeline>, hasMore: boolean) => ({
        thread: { activeRunId: null },
        items: rows.map((row) => row.item),
        recentRuns: [],
        nextPosition: rows.at(-1)?.position ?? null,
        hasMore,
      });
      const readThread = (read: { readonly itemId?: string; readonly afterPosition?: number }) =>
        Effect.gen(function* () {
          if (read.itemId !== undefined) {
            if (stall === "items") return yield* Effect.never;
            return page(
              timeline().filter((row) => row.item.itemId === read.itemId),
              false,
            );
          }
          if (stall === "pages" && (read.afterPosition ?? -1) >= 1) return yield* Effect.never;
          const after = timeline().filter((row) => row.position > (read.afterPosition ?? -1));
          return page(after.slice(0, 1), after.length > 1);
        });
      const register = (
        store: Effect.Success<ReturnType<typeof createHydratedLaunchEffectProbeStore>>,
        workerId: string,
      ) =>
        store.register({
          workerThreadId: ThreadId.make(workerId),
          workerEnvironmentId: EnvironmentId.make("env-box-last-page"),
          botThreadId: ThreadId.make("bot-remote-last-page"),
          workerTitle: "Remote suite",
          expectation: { kind: "instabox", expectedBoxCount: null },
        });

      const resumedStore = yield* createHydratedLaunchEffectProbeStore(sql);
      yield* register(resumedStore, "worker-last-page-resumed");
      const resumedWakes: Array<string> = [];
      const resumed = remoteProbeWatcher({
        store: resumedStore,
        wakes: resumedWakes,
        remoteTimeoutMs: 1_000,
        readThread,
      });
      for (const phase of ["pages", "items"] as const) {
        stall = phase;
        const fiber = yield* resumed.check().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(fiber);
        expect(resumedStore.listPending()).toHaveLength(1);
      }

      stall = null;
      completed = true;
      yield* resumed.check();

      const freshStore = yield* createHydratedLaunchEffectProbeStore(sql);
      yield* register(freshStore, "worker-last-page-fresh");
      const freshWakes: Array<string> = [];
      yield* remoteProbeWatcher({ store: freshStore, wakes: freshWakes, readThread }).check();

      expect(freshWakes).toHaveLength(1);
      expect(freshWakes[0]).toContain("verifyEffect mismatch");
      expect(resumedWakes).toHaveLength(1);
      expect(resumedWakes[0]).toContain("verifyEffect mismatch");
      expect(resumedStore.listPending()).toHaveLength(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "reads the next page while a command's output keeps growing and keeps its text bounded",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* createHydratedLaunchEffectProbeStore(sql);
        yield* store.register({
          workerThreadId: ThreadId.make("worker-remote-growing"),
          workerEnvironmentId: EnvironmentId.make("env-box-growing"),
          botThreadId: ThreadId.make("bot-remote-growing"),
          workerTitle: "Remote suite",
          expectation: { kind: "instabox", expectedBoxCount: null },
        });
        const lines = (from: number, count: number) =>
          Array.from({ length: count }, (_, index) => `build step ${from + index}\n`).join("");
        const fullText =
          "$ instabox exec box -- vp test run\n" +
          lines(0, 6_000) +
          "Fell back to local execution.\n" +
          lines(6_000, 6_000);
        const chunk = 20_000;
        let available = chunk;
        let pageTwoReads = 0;
        const wakes: Array<string> = [];
        const watcher = remoteProbeWatcher({
          store,
          wakes,
          remoteTimeoutMs: 1_000,
          readThread: (read) =>
            Effect.sleep("300 millis").pipe(
              Effect.map(() => {
                if (read.itemId !== undefined) {
                  available = Math.min(fullText.length, available + 2 * chunk);
                  const offset = read.textOffset ?? 0;
                  const end = Math.min(offset + chunk, available);
                  const done = available === fullText.length;
                  return remoteReadResult({
                    items: [
                      {
                        itemId: "cmd-growing",
                        type: "command_execution",
                        status: done ? "completed" : "running",
                        title: null,
                        text: fullText.slice(offset, end),
                        textTruncated: end < available,
                        ...(end < available ? { nextTextOffset: end } : {}),
                        ...(done ? { exitCode: 0 } : {}),
                      },
                    ],
                  });
                }
                if ((read.afterPosition ?? -1) < 5) {
                  return remoteReadResult({
                    items: [
                      {
                        itemId: "cmd-growing",
                        type: "command_execution",
                        status: "running",
                        title: null,
                        text: fullText.slice(0, chunk),
                        textTruncated: true,
                        nextTextOffset: chunk,
                      },
                    ],
                    hasMore: true,
                  });
                }
                pageTwoReads += 1;
                return remoteReadResult({ items: [] });
              }),
            ),
        });

        for (let pass = 1; pass <= 10; pass += 1) {
          const fiber = yield* watcher.check().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(fiber);
          if (pass === 2) expect(pageTwoReads).toBeGreaterThan(0);
        }

        expect(wakes).toHaveLength(1);
        expect(wakes[0]).toContain("verifyEffect mismatch");

        let retained = EMPTY_RETAINED_ITEM_TEXT;
        for (let offset = 0; offset < fullText.length; offset += chunk) {
          retained = appendRetainedItemText(
            retained,
            fullText.slice(offset, offset + chunk),
            "command_execution",
          );
        }
        const kept = retainedItemTextForEvaluation(retained);
        expect(fullText.length).toBeGreaterThan(150_000);
        expect(kept.length).toBeLessThan(61_000);
        expect(kept).toContain("Fell back to local execution.");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("blocks named-model mismatches (claude_deepseek/Opus for DeepSeek, Opus for Muse Ember) and allows matching or code-topic briefs", () => {
    const constitution = createConstitutionStore();
    const worldFacts = createWorldFactStore();

    // 1. Misleading provider instance (claude_deepseek running claude-opus-5-5).
    const claudeDeepseek = evaluateThreadLaunchPreAction({
      title: "DeepSeek analysis",
      brief: "Analyze the architecture.",
      ownerMessage: "Ask DeepSeek about the architecture.",
      requestedProviderInstanceId: "claude_deepseek",
      requestedModel: "claude-opus-5-5",
      requestedDriverKind: "claudeAgent",
      constitution,
      worldFacts,
    });
    expect(claudeDeepseek.ok).toBe(false);
    if (!claudeDeepseek.ok) {
      expect(claudeDeepseek.code).toBe("named_model_mismatch");
      expect(claudeDeepseek.message).toContain("DeepSeek");
      expect(claudeDeepseek.message).toContain("Claude");
    }

    // 2. Panelist asked for Muse Ember launched on Claude Opus.
    const emberOnOpus = evaluateThreadLaunchPreAction({
      title: "Muse Ember panelist",
      brief: "Give your independent take on the design.",
      ownerMessage: "Run a panel with Opus and Muse Ember.",
      requestedProviderInstanceId: "claude_px",
      requestedModel: "claude-opus-5-5",
      requestedDriverKind: "claudeAgent",
      constitution,
      worldFacts,
    });
    expect(emberOnOpus.ok).toBe(false);
    if (!emberOnOpus.ok) {
      expect(emberOnOpus.code).toBe("named_model_mismatch");
      expect(emberOnOpus.message).toContain("Muse Ember");
    }

    // 3. Matching Opus panelist in the same multi-model panel is allowed.
    const opusInPanel = evaluateThreadLaunchPreAction({
      title: "Opus panelist",
      brief: "Give your independent take on the design.",
      ownerMessage: "Run a panel with Opus and Muse Ember.",
      requestedProviderInstanceId: "claude_px",
      requestedModel: "claude-opus-5-5",
      requestedDriverKind: "claudeAgent",
      constitution,
      worldFacts,
    });
    expect(opusInPanel.ok).toBe(true);

    // 4. Correct opencode DeepSeek / Muse Ember models are allowed.
    expect(
      evaluateThreadLaunchPreAction({
        title: "DeepSeek analysis",
        brief: "Analyze the architecture.",
        ownerMessage: "Ask DeepSeek about the architecture.",
        requestedProviderInstanceId: "opencode",
        requestedModel: "px/go-deepseek-v4.1-flash",
        requestedDriverKind: "opencode",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(true);
    expect(
      evaluateThreadLaunchPreAction({
        title: "Muse Ember panelist",
        brief: "Give your independent take on the design.",
        ownerMessage: "Run a panel with Opus and Muse Ember.",
        requestedProviderInstanceId: "opencode",
        requestedModel: "opencode/muse-ember-1.1-free",
        requestedDriverKind: "opencode",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(true);

    // 5. Coding/review briefs mentioning another model as the topic or quoting a model ID are NOT blocked.
    expect(
      evaluateThreadLaunchPreAction({
        title: "Fix DeepSeek model guard",
        brief: "Fix the integration with DeepSeek and quote `px/go-deepseek-v4.1-flash` in tests.",
        ownerMessage: "Fix the bug in DeepSeek model routing.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(true);
    expect(
      evaluateThreadLaunchPreAction({
        title: "Backend task",
        brief: "Fix the integration with DeepSeek and inspect `px/go-deepseek-v4.1-flash`.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(true);

    // 6. Caller text cannot override owner's explicit request; panel body mention cannot excuse wrong title.
    expect(
      evaluateThreadLaunchPreAction({
        title: "Opus panelist",
        brief: "Review this design.",
        ownerMessage: "Ask DeepSeek to review this design.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(false);
    expect(
      evaluateThreadLaunchPreAction({
        title: "Muse Ember panelist",
        brief: "Compare your answer with Opus.",
        ownerMessage: "Run a panel with Opus and Muse Ember.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(false);

    // 7. Neutral Muse Ember child in "Run a panel with Opus and Muse Ember" is allowed.
    expect(
      evaluateThreadLaunchPreAction({
        title: "Panelist 2",
        brief: "Give your independent take on the design.",
        ownerMessage: "Run a panel with Opus and Muse Ember.",
        requestedProviderInstanceId: "opencode",
        requestedModel: "opencode/muse-ember-1.1-free",
        requestedDriverKind: "opencode",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(true);

    // 8. Explicit sub-model ("Sonnet panelist") is not satisfied by Opus, and "Run DeepSeek on this" blocks Opus.
    expect(
      evaluateThreadLaunchPreAction({
        title: "Sonnet panelist",
        brief: "Review the UI.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(false);
    expect(
      evaluateThreadLaunchPreAction({
        title: "Quick check",
        brief: "Check the logs.",
        ownerMessage: "Run DeepSeek on this.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(false);

    // 9. Sentence boundaries keep explicit owner requests active, while upstream-API dependency clauses allow Opus,
    // and omitted modelSelection is rejected when a specific model is requested (e.g. box/linked defaults).
    expect(
      evaluateThreadLaunchPreAction({
        title: "Review",
        brief: "Review the change.",
        ownerMessage: "Fix the integration. Ask DeepSeek to review it.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(false);
    expect(
      evaluateThreadLaunchPreAction({
        title: "Backend fix",
        brief: "Update the HTTP adapter.",
        ownerMessage: "Fix the integration using DeepSeek as the upstream API.",
        requestedProviderInstanceId: "claude_px",
        requestedModel: "claude-opus-5-5",
        requestedDriverKind: "claudeAgent",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(true);
    expect(
      evaluateThreadLaunchPreAction({
        title: "DeepSeek check",
        brief: "Check this.",
        ownerMessage: "Ask DeepSeek to review it.",
        constitution,
        worldFacts,
      }).ok,
    ).toBe(false);

    // 10. formatLaunchedAs reports provider, requested model, and executed model.
    expect(formatLaunchedAs("opencode", "px/go-deepseek-v4.1-flash", null)).toBe(
      "opencode/px/go-deepseek-v4.1-flash (executed: pending)",
    );
    expect(
      formatLaunchedAs("opencode", "px/go-deepseek-v4.1-flash", "px/go-deepseek-v4.1-flash"),
    ).toBe("opencode/px/go-deepseek-v4.1-flash (executed: px/go-deepseek-v4.1-flash)");
  });
});
