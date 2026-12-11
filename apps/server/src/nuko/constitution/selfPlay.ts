// oxlint-disable effecttsgo/node-builtin-import -- Optional off-host instabox self-play execution.
import * as NodeChildProcess from "node:child_process";
import type { ThreadId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { nukoLoginPath } from "../loginPath.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import {
  evaluateBotAskPreAction,
  evaluateBotMessagePreAction,
  evaluateSendToUserPreAction,
  evaluateThreadLaunchPreAction,
  type WorldFactStore,
} from "./preAction.ts";
import {
  activeRsiCompilerStore,
  type RsiCompilerStore,
  type SynthesizedRegressionCase,
} from "./rsiCompiler.ts";
import type { ConstitutionStore } from "./store.ts";

/** Real-code replay suites executed on ephemeral instabox sandboxes during nightly self-play. */
export const NIGHTLY_SELF_PLAY_TEST_FILES: ReadonlyArray<string> = [
  "apps/server/src/nuko/constitution/dec6AuthorityReplay.test.ts",
  "apps/server/src/nuko/constitution/dec6PreActionReplay.test.ts",
  "apps/server/src/nuko/constitution/dec6RsiMergeGateReplay.test.ts",
  "apps/server/src/nuko/rsi/guardrails.test.ts",
  "apps/server/src/nuko/rsi/evaluator.test.ts",
];

const shellQuote = (value: string): string => `'${value.replace(/'/gu, "'\\''")}'`;
const FULL_GIT_REVISION_RE = /^[0-9a-f]{40}$/iu;

/**
 * Builds an ephemeral `instabox` command that runs the real-code replay suites off-host.
 * Arms the EXIT cleanup trap ONLY after `instabox create` succeeds on a unique per-run box name,
 * and verifies the snapshot checkout matches `expectedRevision` cleanly before running tests.
 */
export const buildInstaboxSelfPlayCommand = (input: {
  readonly snapshot: string;
  readonly boxName: string;
  readonly expectedRevision: string;
  readonly repoDir?: string | undefined;
}): string => {
  const expectedRevision = input.expectedRevision.trim().toLowerCase();
  if (!FULL_GIT_REVISION_RE.test(expectedRevision)) {
    throw new Error("buildInstaboxSelfPlayCommand requires a 40-character git expectedRevision.");
  }
  const repoDir = input.repoDir ?? "/data/home/nuko";
  const files = NIGHTLY_SELF_PLAY_TEST_FILES.join(" ");
  const baseName = shellQuote(input.boxName);
  const snapshot = shellQuote(input.snapshot);
  const expectedQuoted = shellQuote(expectedRevision);
  const remoteCmd = [
    "set -euo pipefail",
    "umask 022",
    'if [ -f "/data/home/.config/vite-plus/env" ]; then . "/data/home/.config/vite-plus/env"; fi',
    'export PATH="/data/home/.local/share/vite-plus/js_runtime/node/26.13.1/bin:/data/home/.local/share/vite-plus/bin:$PATH"',
    `cd ${shellQuote(repoDir)}`,
    "actual_rev=$(git rev-parse HEAD)",
    `{ [ "$actual_rev" = ${expectedQuoted} ] || { printf 'snapshot revision mismatch: expected %s, got %s\\n' ${expectedQuoted} "$actual_rev" >&2; exit 1; }; }`,
    "{ git diff --quiet HEAD || { echo 'snapshot checkout has uncommitted tracked changes' >&2; exit 1; }; }",
    `vp test run ${files}`,
  ].join(" && ");

  return [
    `box=${baseName}-$$`,
    `instabox create --snapshot ${snapshot} --name "$box" --delete-after 1h`,
    `trap 'instabox rm --yes --no-wait "$box" >/dev/null 2>&1 || true' EXIT`,
    // oxlint-disable-next-line t3code/no-raw-box-commands -- a test box from its own snapshot, run in a login shell already (bash -lc); not a Nuko worker box.
    `instabox exec --timeout 300 "$box" -- bash -lc ${shellQuote(remoteCmd)}`,
  ].join(" && ");
};

/** Replays synthesized regression cases against the live production pre-action evaluators. */
export const replayRegressionCases = (input: {
  readonly cases: ReadonlyArray<SynthesizedRegressionCase>;
  readonly constitution?: ConstitutionStore | undefined;
  readonly worldFacts?: WorldFactStore | undefined;
  readonly rsiStore?: RsiCompilerStore | undefined;
}): {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly failures: ReadonlyArray<{
    readonly id: string;
    readonly expected: string;
    readonly actual: string;
  }>;
} => {
  const failures: Array<{
    readonly id: string;
    readonly expected: string;
    readonly actual: string;
  }> = [];
  for (const entry of input.cases) {
    const verdict =
      entry.surface === "thread_launch"
        ? evaluateThreadLaunchPreAction({
            brief: entry.badExample,
            botThreadId: entry.botThreadId,
            ownerMessage: entry.ownerMessage,
            constitution: input.constitution,
            worldFacts: input.worldFacts,
            rsiStore: input.rsiStore,
          })
        : entry.surface === "bot_ask"
          ? evaluateBotAskPreAction({
              question: entry.badExample,
              options: [{ label: "Yes" }, { label: "No" }],
              botThreadId: entry.botThreadId,
              ownerMessage: entry.ownerMessage,
              constitution: input.constitution,
              worldFacts: input.worldFacts,
              rsiStore: input.rsiStore,
            })
          : entry.surface === "bot_message"
            ? evaluateBotMessagePreAction({
                message: entry.badExample,
                botThreadId: entry.botThreadId,
                ownerMessage: entry.ownerMessage,
                constitution: input.constitution,
                rsiStore: input.rsiStore,
              })
            : evaluateSendToUserPreAction({
                message: entry.badExample,
                botThreadId: entry.botThreadId,
                ownerMessage: entry.ownerMessage,
                observations: [],
                constitution: input.constitution,
                worldFacts: input.worldFacts,
                rsiStore: input.rsiStore,
              });
    const actual = verdict.ok ? "allowed" : verdict.code;
    if (actual !== entry.expectedCode) {
      failures.push({ id: entry.id, expected: entry.expectedCode, actual });
    }
  }
  return {
    total: input.cases.length,
    passed: input.cases.length - failures.length,
    failed: failures.length,
    failures,
  };
};

/** Executes a built nightly self-play shell command. Tests replace it. */
export const NukoSelfPlayRunner = Context.Reference<{
  readonly run: (
    command: string,
  ) => Effect.Effect<{ readonly ok: boolean; readonly detail: string }>;
}>("t3/nuko/constitution/NukoSelfPlayRunner", {
  defaultValue: () => ({
    run: (command) =>
      nukoLoginPath().pipe(
        Effect.orElseSucceed(() => process.env.PATH ?? ""),
        Effect.flatMap((path) =>
          Effect.callback<{ readonly ok: boolean; readonly detail: string }>((resume) => {
            const child = NodeChildProcess.execFile(
              "bash",
              ["-lc", command],
              {
                timeout: 360_000,
                maxBuffer: 2 * 1024 * 1024,
                env: { ...process.env, PATH: path },
              },
              (error, stdout, stderr) => {
                if (error === null) {
                  return resume(
                    Effect.succeed({
                      ok: true,
                      detail:
                        maskSecretsIn(stdout).text.trim().split(/\r?\n/u).at(-1)?.slice(0, 160) ??
                        "passed",
                    }),
                  );
                }
                const detail =
                  maskSecretsIn(String(stderr || stdout || error.message))
                    .text.trim()
                    .split(/\r?\n/u)
                    .at(-1)
                    ?.slice(0, 160) ?? "failed";
                resume(Effect.succeed({ ok: false, detail }));
              },
            );
            return Effect.sync(() => {
              if (child.exitCode === null) child.kill();
            });
          }),
        ),
      ),
  }),
});

/**
 * Runs stored RSI synthesized regression cases in-process (<5ms) and formats a concise summary
 * for the Bot's nightly dream snapshot, or returns null when no regression cases exist.
 */
export const formatDreamSelfPlaySection = (
  botThreadId: ThreadId,
  store: RsiCompilerStore = activeRsiCompilerStore(),
): string | null => {
  const cases = store.listRegressionCases(botThreadId);
  if (cases.length === 0) return null;
  const result = replayRegressionCases({ cases, rsiStore: store });
  const hardGuards = store.listHardGuards(botThreadId);
  const lines = [
    `- Nightly RSI regression check: ${result.passed}/${result.total} synthesized owner-correction cases passed (hard guards: ${hardGuards.length}).`,
  ];
  for (const failure of result.failures.slice(0, 5)) {
    lines.push(
      `  - Regression drift on ${failure.id}: expected ${failure.expected}, got ${failure.actual}.`,
    );
  }
  return lines.join("\n");
};

/**
 * Runs the Bot's nightly self-play verification: in-process synthesized regression replay plus
 * ephemeral Instabox sandbox suites whenever `NUKO_SELF_PLAY_INSTABOX_SNAPSHOT` is configured.
 */
export const runDreamSelfPlay = Effect.fn("NukoSelfPlay.runDream")(function* (
  botThreadId: ThreadId,
  options?: {
    readonly store?: RsiCompilerStore | undefined;
    readonly snapshot?: string | undefined;
    readonly expectedRevision?: string | undefined;
    readonly boxName?: string | undefined;
    readonly repoDir?: string | undefined;
  },
) {
  const store = options?.store ?? activeRsiCompilerStore();
  const inProcess = formatDreamSelfPlaySection(botThreadId, store);
  const configuredSnapshot =
    options?.snapshot !== undefined
      ? options.snapshot
      : Option.getOrElse(
          yield* Config.String("NUKO_SELF_PLAY_INSTABOX_SNAPSHOT").pipe(
            Config.option,
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
          () => "",
        );
  const snapshot = configuredSnapshot.trim();
  if (snapshot === "") {
    if (inProcess === null) return null;
    return [
      inProcess,
      "- Nightly instabox replay suites: skipped (set NUKO_SELF_PLAY_INSTABOX_SNAPSHOT to run off-host).",
    ].join("\n");
  }

  const configuredRevision =
    options?.expectedRevision !== undefined
      ? options.expectedRevision
      : Option.getOrElse(
          yield* Config.String("NUKO_SELF_PLAY_EXPECTED_REVISION").pipe(
            Config.option,
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
          () => "",
        );
  const expectedRevision = configuredRevision.trim().toLowerCase();
  if (!FULL_GIT_REVISION_RE.test(expectedRevision)) {
    const unverifiedLine =
      "- Nightly instabox replay suites: skipped (running build revision unverified; set NUKO_SELF_PLAY_EXPECTED_REVISION).";
    return inProcess === null ? unverifiedLine : `${inProcess}\n${unverifiedLine}`;
  }

  const safeId = botThreadId.replace(/[^a-z0-9-]+/giu, "-").slice(0, 16) || "bot";
  const command = buildInstaboxSelfPlayCommand({
    snapshot,
    expectedRevision,
    boxName: options?.boxName ?? `nuko-selfplay-${safeId}`,
    repoDir: options?.repoDir,
  });
  const runner = yield* NukoSelfPlayRunner;
  const sandbox = yield* runner.run(command).pipe(
    Effect.orElseSucceed(() => ({
      ok: false,
      detail: "self-play runner failed unexpectedly",
    })),
  );
  const shortRev = expectedRevision.slice(0, 12);
  const sandboxLine = sandbox.ok
    ? `- Nightly instabox replay suites (${NIGHTLY_SELF_PLAY_TEST_FILES.length} files, rev ${shortRev}): passed (${sandbox.detail}).`
    : `- Nightly instabox replay suites (${NIGHTLY_SELF_PLAY_TEST_FILES.length} files, rev ${shortRev}): failed (${sandbox.detail}).`;
  return inProcess === null ? sandboxLine : `${inProcess}\n${sandboxLine}`;
});
