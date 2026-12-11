import {
  EnvironmentId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import {
  attachOwnerVerbatimMessage,
  shouldAttachOwnerVerbatimMessage,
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
  createHydratedLaunchEffectProbeStore,
  evaluateWorkerEffectItems,
  extractLaunchEffectExpectation,
  makeLaunchEffectWatcher,
} from "./verifyEffect.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../owner.ts";
import { findMatchingLiveCorrectionSnippet, matchesCompiledGuard } from "./standingGuard.ts";
import { ownerMessageWithholdsMerge } from "./lineage.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

const cmdItem = (id: string, input: string): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(id),
    runId: RunId.make("run-1"),
    ordinal: 1,
    type: "command_execution",
    status: "completed",
    title: null,
    input,
    createdAt: DateTime.makeUnsafe(1_000),
    updatedAt: DateTime.makeUnsafe(2_000),
    completedAt: DateTime.makeUnsafe(2_000),
  }) as unknown as OrchestrationV2TurnItem;

const assistantItem = (id: string, text: string): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(id),
    runId: RunId.make("run-1"),
    ordinal: 2,
    type: "assistant_message",
    status: "completed",
    text,
    streaming: false,
    createdAt: DateTime.makeUnsafe(2_000),
    updatedAt: DateTime.makeUnsafe(3_000),
    completedAt: DateTime.makeUnsafe(3_000),
  }) as unknown as OrchestrationV2TurnItem;

describe("Nuko pre-action checks & verifyEffect", () => {
  it.effect("persists WorldFactStore visibility and hydrates without overwriting metadata", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* createHydratedWorldFactStore(sql);
      yield* TestClock.setTime(10_000);
      yield* store.setRepoVisibility(
        "https://github.com/Nuko-Nova-Dynamics/nuko.git",
        "public",
        "gh-api",
      );
      expect(store.getRepoVisibility("nuko-nova-dynamics/nuko")).toBe("public");

      yield* TestClock.setTime(99_000);
      const reloaded = yield* createHydratedWorldFactStore(sql);
      expect(reloaded.getRepoVisibility("nuko-nova-dynamics/nuko")).toBe("public");
      const rows = yield* sql<{ readonly source: string; readonly updated_at_ms: number }>`
        SELECT source, updated_at_ms FROM nuko_world_facts WHERE fact_key = 'repo:nuko-nova-dynamics/nuko'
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
            url: "https://github.com/nuko-nova-dynamics/nuko/pull/472",
            checksState: "passing",
          },
          {
            number: 473,
            url: "https://github.com/other/repo/pull/473",
            checksState: "passing",
          },
          {
            number: 473,
            url: "https://github.com/nuko-nova-dynamics/nuko/pull/473",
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
        message: "CI is green for https://github.com/nuko-nova-dynamics/nuko/pull/473.",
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
            url: "https://github.com/nuko-nova-dynamics/nuko/pull/473",
            state: "ready",
            why: "no checks",
          },
          {
            url: "https://github.com/nuko-nova-dynamics/nuko/pull/474",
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
        pullRequest: { url: "https://github.com/nuko-nova-dynamics/nuko/pull/473" },
        autoMerge: true,
        reasons: [],
      },
      1_500,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://github.com/nuko-nova-dynamics/nuko/pull/473.",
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
          repository: "nuko-nova-dynamics/nuko",
          number: 473,
          checks: { passed: 4, pending: 0, failed: [], incomplete: false },
        },
        content: [],
      },
      2_000,
    );
    expect(
      evaluateSendToUserPreAction({
        message: "CI is green for https://github.com/nuko-nova-dynamics/nuko/pull/473.",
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

  it("matches the current owner's name in approval, boilerplate and merge-hold patterns", () => {
    const launch = (brief: string) =>
      evaluateThreadLaunchPreAction({
        brief,
        constitution: createConstitutionStore(),
        worldFacts: createWorldFactStore(),
      }).ok;
    const cases = (name: string) => ({
      wrapper: launch(`Fix the parser.\nAsk ${name} for approval before running the tests.`),
      boilerplate: launch(`Fix the parser.\n- No approval prompts ${name} did not ask for.`),
      liveCorrection:
        findMatchingLiveCorrectionSnippet(
          "no-unrequested-approvals",
          "",
          `I will ask ${name} for approval before running the tests.`,
        ) !== null,
      mergeHold: ownerMessageWithholdsMerge(`Open the PR, then wait until ${name} review it.`),
    });
    const blocked = { wrapper: false, boilerplate: false, liveCorrection: true, mergeHold: true };
    const missed = { wrapper: true, boilerplate: true, liveCorrection: false, mergeHold: false };
    expect(cases("julio")).toEqual(blocked);
    expect(cases("alex")).toEqual(missed);
    setNukoOwner({ name: "Alex", pronouns: "they" });
    expect(cases("alex")).toEqual(blocked);
    expect(cases("julio")).toEqual(missed);
  });

  it("quotes another owner's verbatim message, and guards skip it as their words", () => {
    setNukoOwner({ name: "Alex", pronouns: "they" });
    const forwarded = attachOwnerVerbatimMessage(
      "Here is the bug report.",
      "first this\nmay I proceed to run the tests",
    );
    expect(forwarded).toBe(
      "[Alex's verbatim message:]\nfirst this\nmay I proceed to run the tests\n[/Alex's verbatim message]\n\nHere is the bug report.",
    );
    const guard = { ruleKey: "ask-before-tests", badExample: "may I proceed to run the tests" };
    expect(matchesCompiledGuard(guard, forwarded)).toBe(false);
    expect(matchesCompiledGuard(guard, "May I proceed to run the tests?")).toBe(true);
    // The wrapper names the owner it was written for; under another owner it is the Bot's text.
    setNukoOwner({ name: "Julio", pronouns: "he" });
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
      '[Julio\'s verbatim message: "send claude the same bug"]\n\nHere is the bug report.',
    );
    expect(attachOwnerVerbatimMessage("Here is the bug report.", "line 1\n  indented line 2")).toBe(
      "[Julio's verbatim message:]\nline 1\n  indented line 2\n[/Julio's verbatim message]\n\nHere is the bug report.",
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

  it("attaches owner verbatim quotes only when the Bot handoff is about that message", () => {
    // Exact incident: Julio's unrelated Bot-setup steer must not attach to a message for MWA Ecuador.
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Full permissions put it under remi",
        targetBotName: "MWA Ecuador",
        botMessage: "Welcome! Check your client inbox and report anything urgent.",
      }),
    ).toBe(false);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Full permissions put it under remi",
        targetBotName: "MWA Ecuador",
        botMessage: "Julio created you to handle MWA Ecuador clients and websites.",
      }),
    ).toBe(false);
    // Coincidental shared words without an explicit link to the owner's request stay false (S1).
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Full permissions put it under remi",
        targetBotName: "Remi",
        botMessage: "Confirm Remi has full permissions to approve client invoices.",
      }),
    ).toBe(false);
    // Shared recipient without topic alignment or anaphoric forward stays false (S1).
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Ask Claude to review billing",
        targetBotName: "Claude",
        botMessage: "Claude, can we move Tuesday's standup to 3pm?",
      }),
    ).toBe(false);
    // Identifier matching compares complete tokens, never substrings of longer numbers.
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Check PR #61",
        targetBotName: "MWA",
        botMessage: "Can you inspect PR #615 and summarize what broke?",
      }),
    ).toBe(false);
    // Prohibited forwarding instructions never auto-attach, even with shared words or IDs.
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Do not forward this billing note to Claude",
        targetBotName: "Claude",
        botMessage: "Quick billing update for Claude.",
      }),
    ).toBe(false);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Don't tell JWC about #615 yet",
        targetBotName: "JWC",
        botMessage: "Julio asked about #615 progress.",
      }),
    ).toBe(false);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Don\u2019t tell JWC about #615 yet",
        targetBotName: "JWC",
        botMessage: "Julio asked about #615 progress.",
      }),
    ).toBe(false);
    // Bare acknowledgments and unrelated multi-topic handoffs do not attach.
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Yes, go ahead!",
        targetBotName: "JWC",
        botMessage: "Deploy the staging branch and verify health checks.",
      }),
    ).toBe(false);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Fix PR #615 CI failure and merge it",
        targetBotName: "MWA",
        botMessage: "Hey MWA, what is the status of the client onboarding deck?",
      }),
    ).toBe(false);

    // Genuine handoffs about Julio's message DO attach:
    // 1. Explicit owner attribution + topic overlap
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Check the church's emails and contract and say how close the project is",
        targetBotName: "JWC",
        botMessage:
          "Julio asked us to review the church emails and contract and report project progress.",
      }),
    ).toBe(true);
    // 2. Direct addressing of the target Bot with anaphoric forward or topic alignment
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "send claude the same bug",
        targetBotName: "Claude",
        botMessage: "Raw failure log attached. Investigate this crash.",
      }),
    ).toBe(true);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Ask MWA Ecuador to check the website SSL cert",
        targetBotName: "MWA Ecuador",
        botMessage: "Please inspect the SSL certificate expiry on the client site.",
      }),
    ).toBe(true);
    // 3. Explicit owner attribution to Remi sharing full permissions context
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Full permissions put it under remi",
        targetBotName: "Remi",
        botMessage: "Julio asked for full permissions putting MWA Ecuador under you.",
      }),
    ).toBe(true);
    // 4. Complete PR/issue identifier match
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Check why #615 failed",
        targetBotName: "MWA",
        botMessage: "Can you inspect PR #615 and summarize what broke?",
      }),
    ).toBe(true);
    // 5. Spanish request directed to target Bot with accented/unaccented overlap
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Pregúntale a JWC sobre los correos del contrato",
        targetBotName: "JWC",
        botMessage: "Revisa los correos del contrato de la iglesia.",
      }),
    ).toBe(true);
    // 6. Explicit includeOwnerMessage opt-in/opt-out handles paraphrases, CJK, and translations (S4)
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Fix CI",
        targetBotName: "MWA",
        botMessage: "Repair the build pipeline.",
        includeOwnerMessage: true,
      }),
    ).toBe(true);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "请检查证书",
        targetBotName: "JWC",
        botMessage: "Julio asked: 请检查网站证书。",
      }),
    ).toBe(true);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Dile a JWC que revise el contrato de arrendamiento",
        targetBotName: "JWC",
        botMessage: "Please check the lease expiry dates.",
        includeOwnerMessage: true,
      }),
    ).toBe(true);
    expect(
      shouldAttachOwnerVerbatimMessage({
        ownerMessage: "Check why #615 failed",
        targetBotName: "MWA",
        botMessage: "Can you inspect PR #615 and summarize what broke?",
        includeOwnerMessage: false,
      }),
    ).toBe(false);
  });
});
