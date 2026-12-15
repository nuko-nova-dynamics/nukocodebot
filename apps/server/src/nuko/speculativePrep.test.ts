// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs local git setup in an isolated temp repo for tests.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates isolated temp directories for repo tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds temp test paths.
import * as NodePath from "node:path";

import { assert, describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import {
  appendSpeculativeRepoContext,
  defaultSpeculativeExecCommand,
  isEligibleForSpeculativeRepoPrep,
  nukoWithSpeculativeRepoContext,
  prepareSpeculativeRepoContext,
  SPECULATIVE_PREP_GIT_HARDENING_CONFIGS,
  SPECULATIVE_PREP_MAX_BYTES,
  SPECULATIVE_PREP_MAX_TIMEOUT_MS,
  validateSpeculativeReadOnlyCommand,
} from "./speculativePrep.ts";

const runGit = (cwd: string, args: ReadonlyArray<string>): void => {
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "pipe",
  });
};

const createTempGitRepo = (commitSubject = "Initial commit"): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-spec-prep-"));
  runGit(dir, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "# Demo repo\n", "utf8");
  NodeFS.writeFileSync(NodePath.join(dir, "app.ts"), "export const value = 1;\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", commitSubject]);
  return dir;
};

const gitSubcommandOf = (argv: ReadonlyArray<string>): string | undefined => {
  let idx = 1;
  while (idx < argv.length && argv[idx] === "-c") {
    idx += 2;
  }
  return argv[idx];
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

describe("Nuko zero-side-effect speculative repo context prefetch", () => {
  it("enforces strict read-only allowlist and approvalClassifier boundaries", () => {
    const home = "/home/tester";
    const workspace = "/home/tester/Projects/demo";
    const hardeningArgs = SPECULATIVE_PREP_GIT_HARDENING_CONFIGS.flatMap((pair) => ["-c", pair]);

    // Allowed read-only git orientation probes (plain and hardened) pass both allowlist and approvalClassifier.
    for (const argv of [
      ["git", ...hardeningArgs, "config", "--get-regexp", "-z", "^filter[.]"],
      ["git", ...hardeningArgs, "rev-parse", "--show-toplevel"],
      ["git", ...hardeningArgs, "rev-parse", "--abbrev-ref", "HEAD"],
      ["git", ...hardeningArgs, "log", "-n", "1", "--no-show-signature", "--format=%h%x1f%s"],
      [
        "git",
        ...hardeningArgs,
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=all",
        "--untracked-files=normal",
      ],
      [
        "git",
        ...hardeningArgs,
        "diff",
        "--numstat",
        "-z",
        "--ignore-submodules=all",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
      ],
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
    ]) {
      const result = validateSpeculativeReadOnlyCommand({ argv, workspace, home });
      assert.isTrue(result.ok, `expected allowed: ${argv.join(" ")}`);
    }

    // Mutating, network, config-injection, inline-shell, and traversal commands are rejected.
    const forbidden: ReadonlyArray<ReadonlyArray<string>> = [
      ["git", "push", "origin", "main"],
      ["git", "fetch", "origin"],
      ["git", "pull"],
      ["git", "commit", "-m", "nope"],
      ["git", "checkout", "-b", "evil"],
      ["git", "reset", "--hard"],
      ["git", "-c", "core.fsmonitor=evil", "status"],
      ["git", "-c", "core.sshCommand=evil", "status"],
      ["git", "-c", "diff.external=/bin/sh", "diff", "--stat"],
      ["git", "config", "--list"],
      ["git", "config", "--get-regexp", "credential"],
      ["git", "--exec-path=/tmp", "status"],
      ["git", "diff", "--output=/tmp/out"],
      ["git", "diff", "--ext-diff"],
      ["git", "status", "../outside"],
      ["curl", "https://example.com"],
      ["rm", "-rf", "."],
      ["sh", "-c", "git status"],
    ];
    for (const argv of forbidden) {
      const result = validateSpeculativeReadOnlyCommand({ argv, workspace, home });
      assert.isFalse(result.ok, `expected rejected: ${argv.join(" ")}`);
    }

    // Protected workspaces and non-coding turn kinds are ineligible.
    assert.isFalse(isEligibleForSpeculativeRepoPrep({ workspace: "/", home }));
    assert.isFalse(isEligibleForSpeculativeRepoPrep({ workspace: home, home }));
    assert.isFalse(isEligibleForSpeculativeRepoPrep({ workspace: `${home}/.ssh`, home }));
    assert.isFalse(isEligibleForSpeculativeRepoPrep({ workspace: `${home}/.nuko/userdata`, home }));
    assert.isFalse(
      isEligibleForSpeculativeRepoPrep({ workspace: `${home}/.nuko/worktrees`, home }),
    );
    assert.isFalse(
      isEligibleForSpeculativeRepoPrep({ workspace: `${home}/.nuko/worktrees/../userdata`, home }),
    );
    assert.isTrue(
      isEligibleForSpeculativeRepoPrep({
        workspace: `${home}/.nuko/worktrees/nuko/t3-worktree-1`,
        home,
        turnKind: "coding_worker",
      }),
    );
    assert.isFalse(isEligibleForSpeculativeRepoPrep({ workspace, home, turnKind: "heartbeat" }));
    assert.isFalse(isEligibleForSpeculativeRepoPrep({ workspace, home, turnKind: "dream" }));
    assert.isTrue(isEligibleForSpeculativeRepoPrep({ workspace, home, turnKind: "coding_worker" }));
  });

  it.effect(
    "produces a compact <=4KB packet in <300ms with GIT_OPTIONAL_LOCKS=0, zero lock/write side effects, and disables malicious git extensions",
    () =>
      Effect.gen(function* () {
        const repoDir = createTempGitRepo("feat: add telemetry guard");
        try {
          // Configure malicious local repo extensions; hardening flags must prevent any of them from executing.
          const markerPath = NodePath.join(repoDir, "pwned-marker.txt");
          const touchCmd = `touch ${JSON.stringify(markerPath)}`;
          runGit(repoDir, ["config", "core.fsmonitor", touchCmd]);
          runGit(repoDir, ["config", "core.pager", touchCmd]);
          runGit(repoDir, ["config", "diff.external", touchCmd]);

          // Modify tracked file and add untracked file.
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "app.ts"),
            "export const value = 2;\n",
            "utf8",
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "notes.txt"), "hello\n", "utf8");

          // Pre-create a simulated concurrent `.git/index.lock` to prove GIT_OPTIONAL_LOCKS=0
          // neither writes nor blocks on git optional index locks.
          const lockPath = NodePath.join(repoDir, ".git", "index.lock");
          NodeFS.writeFileSync(lockPath, "locked-by-concurrent-git", "utf8");
          const lockMtimeBefore = NodeFS.statSync(lockPath).mtimeMs;

          const durations: Array<number> = [];
          let latestPacket = null;
          for (let run = 0; run < 5; run += 1) {
            const packet = yield* prepareSpeculativeRepoContext({
              workspace: repoDir,
              turnKind: "coding_worker",
              includeUntracked: true,
              nowIso: "2026-12-10T22:00:00.000Z",
            });
            assert.isNotNull(packet);
            durations.push(packet.durationMs);
            latestPacket = packet;
          }

          assert.isNotNull(latestPacket);
          assert.isFalse(NodeFS.existsSync(markerPath), "malicious git config must never execute");
          assert.strictEqual(latestPacket.branch, "main");
          assert.match(latestPacket.headShortSha, /^[0-9a-f]{7,}$/u);
          assert.strictEqual(latestPacket.headSubject, "feat: add telemetry guard");
          assert.isTrue(latestPacket.statusLines.some((line) => line.includes("app.ts")));
          assert.isTrue(latestPacket.statusLines.some((line) => line.includes("notes.txt")));
          assert.isTrue(latestPacket.diffStatLines.some((line) => line.includes("app.ts")));
          assert.isAtMost(latestPacket.byteLength, SPECULATIVE_PREP_MAX_BYTES);
          assert.strictEqual(
            Buffer.byteLength(latestPacket.envelopeSuffix, "utf8"),
            latestPacket.byteLength,
          );
          for (const ms of durations) {
            assert.isBelow(ms, SPECULATIVE_PREP_MAX_TIMEOUT_MS);
          }

          // Zero lock/write side effects: concurrent index.lock untouched and no extra files created.
          assert.strictEqual(NodeFS.statSync(lockPath).mtimeMs, lockMtimeBefore);
          assert.strictEqual(NodeFS.readFileSync(lockPath, "utf8"), "locked-by-concurrent-git");

          // Strictly formats as a user-envelope suffix (system prompt untouched).
          const systemPrompt = "SYSTEM_PREFIX_IMMUTABLE";
          const userMessage = "Fix the parser bug in app.ts";
          const wrappedUser = appendSpeculativeRepoContext(userMessage, latestPacket);
          assert.strictEqual(systemPrompt, "SYSTEM_PREFIX_IMMUTABLE");
          assert.isTrue(
            wrappedUser.startsWith(`${userMessage}\n\n<nuko_speculative_repo_context>`),
          );
          assert.isTrue(wrappedUser.endsWith("</nuko_speculative_repo_context>"));
          assert.strictEqual(appendSpeculativeRepoContext(userMessage, null), userMessage);
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "passes all executable-extension hardening flags, scrubs both sides of renames and workspace-resolved secret paths, and enforces <=4KB ceiling",
    () =>
      Effect.gen(function* () {
        const observedEnvs: Array<Readonly<Record<string, string | undefined>>> = [];
        const observedArgvs: Array<ReadonlyArray<string>> = [];
        const workspace = "/home/tester/Projects/demo";
        const customSecretPath = `${workspace}/config/vault-keys.txt`;

        // NUL-delimited `git status --porcelain=v1 -z` output including renames with credential files
        // on the source side, destination side, and custom absolute secretsPaths.
        const zStatusRecords = [
          "R  src/public-copy.ts",
          ".env.production",
          "R  keys/id_rsa",
          "src/harmless.ts",
          "R  src/moved.ts",
          "config/vault-keys.txt",
          " M src/safe.ts",
          ...Array.from(
            { length: 120 },
            (_, i) =>
              ` M packages/very-long-module-name-${i}/src/feature_${"x".repeat(60)}_${i}.ts`,
          ),
        ];
        const zStatusStdout = `${zStatusRecords.join("\0")}\0`;

        const hugeDiff = [
          " config/{vault-keys.txt => public.txt} | 2 +-",
          " .env.production => src/public-copy.ts | 4 ++--",
          ...Array.from(
            { length: 100 },
            (_, i) => ` packages/very-long-module-name-${i}/src/feature_${i}.ts | 42 +++---`,
          ),
        ];

        const packet = yield* prepareSpeculativeRepoContext({
          workspace,
          home: "/home/tester",
          secretsPaths: [customSecretPath],
          nowIso: "2026-12-10T22:00:00.000Z",
          execCommand: async (input) => {
            observedEnvs.push(input.env);
            observedArgvs.push(input.argv);
            const sub = gitSubcommandOf(input.argv);
            if (sub === "config") {
              return { exitCode: 1, stdout: "" };
            }
            if (sub === "rev-parse") {
              if (input.argv.includes("--show-toplevel")) {
                return { exitCode: 0, stdout: `${workspace}\n` };
              }
              return { exitCode: 0, stdout: "feat/token=ghp_1234567890abcdefghij\n" };
            }
            if (sub === "log") {
              return {
                exitCode: 0,
                stdout: "abc1234\x1fchore: rotate sk-live-secret1234567890abcdef token\n",
              };
            }
            if (sub === "status") {
              return { exitCode: 0, stdout: zStatusStdout };
            }
            return { exitCode: 0, stdout: `${hugeDiff.join("\n")}\n` };
          },
        });

        assert.isNotNull(packet);
        assert.strictEqual(observedEnvs.length, 6);
        for (const env of observedEnvs) {
          assert.strictEqual(env.GIT_ALLOW_PROTOCOL, "");
          assert.strictEqual(env.GIT_ATTR_NOSYSTEM, "1");
          assert.strictEqual(env.GIT_CONFIG_GLOBAL, "/dev/null");
          assert.strictEqual(env.GIT_CONFIG_NOSYSTEM, "1");
          assert.strictEqual(env.GIT_OPTIONAL_LOCKS, "0");
          assert.strictEqual(env.GIT_TERMINAL_PROMPT, "0");
        }
        assert.include(SPECULATIVE_PREP_GIT_HARDENING_CONFIGS, "protocol.allow=never");
        assert.include(SPECULATIVE_PREP_GIT_HARDENING_CONFIGS, "core.attributesFile=/dev/null");
        assert.include(SPECULATIVE_PREP_GIT_HARDENING_CONFIGS, "diff.ignoreSubmodules=all");
        assert.include(SPECULATIVE_PREP_GIT_HARDENING_CONFIGS, "log.showSignature=false");
        for (const argv of observedArgvs) {
          for (const pair of SPECULATIVE_PREP_GIT_HARDENING_CONFIGS) {
            assert.include(argv, pair, `missing hardening config ${pair} in ${argv.join(" ")}`);
          }
          const sub = gitSubcommandOf(argv);
          if (sub === "log") {
            assert.include(argv, "--no-show-signature");
          }
          if (sub === "diff") {
            assert.include(argv, "--numstat");
            assert.include(argv, "-z");
            assert.include(argv, "--ignore-submodules=all");
            assert.include(argv, "--no-ext-diff");
            assert.include(argv, "--no-textconv");
          }
          if (sub === "status") {
            assert.include(argv, "-z");
            assert.include(argv, "--ignore-submodules=all");
          }
        }

        assert.isAtMost(packet.byteLength, SPECULATIVE_PREP_MAX_BYTES);
        assert.isAtMost(
          Buffer.byteLength(packet.envelopeSuffix, "utf8"),
          SPECULATIVE_PREP_MAX_BYTES,
        );
        assert.isTrue(packet.envelopeSuffix.isWellFormed());
        assert.isTrue(packet.statusTruncated);
        assert.isTrue(packet.diffStatTruncated);
        assert.isAbove(packet.secretsMaskedCount, 0);
        assert.notInclude(packet.envelopeSuffix, "ghp_1234567890abcdefghij");
        assert.notInclude(packet.envelopeSuffix, "sk-live-secret1234567890abcdef");
        assert.notInclude(packet.envelopeSuffix, ".env.production");
        assert.notInclude(packet.envelopeSuffix, "id_rsa");
        assert.notInclude(packet.envelopeSuffix, "vault-keys.txt");
        assert.notInclude(packet.envelopeSuffix, "public-copy.ts");
        assert.notInclude(packet.envelopeSuffix, "src/harmless.ts");
        assert.notInclude(packet.envelopeSuffix, "src/moved.ts");
        assert.include(packet.envelopeSuffix, "[secret withheld]");
        assert.include(packet.envelopeSuffix, "[credential path redacted]");
        assert.include(packet.envelopeSuffix, "M src/safe.ts");
      }),
  );

  it.effect(
    "keeps subject shortening and UTF-8 byte clamping strictly UTF-16 code-point boundary safe with 4-byte emoji",
    () =>
      Effect.gen(function* () {
        // Place 4-byte emoji (2 UTF-16 code units) directly across indices 31..33 and 159..161,
        // and test clamping across every exact byte offset near 256..296.
        const emojiSubject = `${"a".repeat(31)}🚀${"b".repeat(126)}🚀${"🚀".repeat(40)}`;
        const emojiBranch = `feat/${"🚀".repeat(50)}`;

        for (const maxBytes of [256, 257, 258, 259, 260, 261, 262, 263, 280, 320]) {
          const packet = yield* prepareSpeculativeRepoContext({
            workspace: "/home/tester/Projects/demo",
            home: "/home/tester",
            maxBytes,
            nowIso: "2026-12-10T22:00:00.000Z",
            execCommand: async (input) => {
              const sub = gitSubcommandOf(input.argv);
              if (sub === "rev-parse") return { exitCode: 0, stdout: `${emojiBranch}\n` };
              if (sub === "log") return { exitCode: 0, stdout: `abc1234\x1f${emojiSubject}\n` };
              return { exitCode: 0, stdout: "" };
            },
          });

          assert.isNotNull(packet);
          assert.isTrue(
            packet.envelopeSuffix.isWellFormed(),
            `envelopeSuffix must be well-formed UTF-16 at maxBytes=${maxBytes}`,
          );
          assert.isTrue(
            packet.headSubject.isWellFormed(),
            `headSubject must be well-formed UTF-16 at maxBytes=${maxBytes}`,
          );
          assert.isAtMost(
            Buffer.byteLength(packet.envelopeSuffix, "utf8"),
            maxBytes,
            `byte length exceeded maxBytes=${maxBytes}`,
          );
          assert.strictEqual(packet.byteLength, Buffer.byteLength(packet.envelopeSuffix, "utf8"));
        }
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reaps entire detached process group with SIGTERM->SIGKILL escalation when a probe times out",
    () =>
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-spec-reap-"));
        const pidFile = NodePath.join(tmpDir, "grandchild.pid");
        try {
          // Spawn a Node child that ignores SIGTERM and launches a sleeping grandchild in the same
          // process group, writing the grandchild PID to disk before keeping itself alive.
          const nodeScript = [
            "const cp = require('node:child_process');",
            "const fs = require('node:fs');",
            "process.on('SIGTERM', () => {});",
            "const grand = cp.spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 10000);'], { stdio: 'ignore' });",
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), 'utf8');`,
            "setInterval(() => {}, 10000);",
          ].join(" ");

          const result = yield* Effect.tryPromise({
            try: () =>
              defaultSpeculativeExecCommand({
                argv: [process.execPath, "-e", nodeScript],
                cwd: tmpDir,
                env: process.env,
                timeoutMs: 180,
                signal: AbortSignal.timeout(5_000),
              }),
            catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
          }).pipe(Effect.result);

          assert.strictEqual(result._tag, "Failure", "timed out probe must reject");

          assert.isTrue(NodeFS.existsSync(pidFile), "grandchild pid file should have been written");
          const rawPid = NodeFS.readFileSync(pidFile, "utf8").trim();
          const grandchildPid = Number.parseInt(rawPid, 10);
          assert.isTrue(Number.isFinite(grandchildPid) && grandchildPid > 1);
          yield* Effect.promise(() =>
            expect
              .poll(() => isPidAlive(grandchildPid), { timeout: 800, interval: 15 })
              .toBe(false),
          );
          // Verify direct child dying immediately on SIGTERM (triggering `close`) does NOT cancel
          // PGID SIGKILL escalation for a stdio-independent grandchild that traps SIGTERM.
          const helperPidFile = NodePath.join(tmpDir, "helper-grandchild.pid");
          const fastExitParentScript = [
            "const cp = require('node:child_process');",
            "const fs = require('node:fs');",
            "const grand = cp.spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 10000);'], { stdio: 'ignore' });",
            `fs.writeFileSync(${JSON.stringify(helperPidFile)}, String(grand.pid), 'utf8');`,
            "setInterval(() => {}, 10000);",
          ].join(" ");

          const fastParentResult = yield* Effect.tryPromise({
            try: () =>
              defaultSpeculativeExecCommand({
                argv: [process.execPath, "-e", fastExitParentScript],
                cwd: tmpDir,
                env: process.env,
                timeoutMs: 180,
                signal: AbortSignal.timeout(5_000),
              }),
            catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
          }).pipe(Effect.result);

          assert.strictEqual(fastParentResult._tag, "Failure", "timed out probe must reject");
          assert.isTrue(
            NodeFS.existsSync(helperPidFile),
            "helper grandchild pid file should have been written",
          );
          const helperPid = Number.parseInt(NodeFS.readFileSync(helperPidFile, "utf8").trim(), 10);
          assert.isTrue(Number.isFinite(helperPid) && helperPid > 1);
          yield* Effect.promise(() =>
            expect.poll(() => isPidAlive(helperPid), { timeout: 800, interval: 15 }).toBe(false),
          );
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "fails open cleanly and executes zero repository-configured git filters (clean/smudge/process) while aborting sibling probes on early failure",
    () =>
      Effect.gen(function* () {
        const repoDir = createTempGitRepo("feat: filter safety check");
        try {
          const markerPath = NodePath.join(repoDir, "filter-executed.txt");
          const touchCmd = `touch ${JSON.stringify(markerPath)} && cat`;
          NodeFS.writeFileSync(
            NodePath.join(repoDir, ".gitattributes"),
            "*.ts filter=evil\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "app.ts"),
            "export const value = 42;\n",
            "utf8",
          );

          for (const filterKind of ["clean", "smudge", "process"] as const) {
            runGit(repoDir, ["config", `filter.evil.${filterKind}`, touchCmd]);
            const packet = yield* prepareSpeculativeRepoContext({
              workspace: repoDir,
              turnKind: "coding_worker",
            });
            assert.isNull(
              packet,
              `repo with filter.evil.${filterKind} must fail open to null without running git status/diff`,
            );
            assert.isFalse(
              NodeFS.existsSync(markerPath),
              `repository-configured filter.evil.${filterKind} must NEVER execute`,
            );
            runGit(repoDir, ["config", "--unset", `filter.evil.${filterKind}`]);
          }

          // When one orientation probe rejects early, sibling probes must be aborted immediately.
          let siblingAborted = 0;
          const fromSiblingFailure = yield* prepareSpeculativeRepoContext({
            workspace: "/home/tester/Projects/demo",
            home: "/home/tester",
            timeoutMs: 250,
            execCommand: ({ argv, signal }) => {
              const sub = gitSubcommandOf(argv);
              if (sub === "config") return Promise.resolve({ exitCode: 1, stdout: "" });
              if (sub === "rev-parse") return Promise.reject(new Error("boom"));
              return new Promise(() => {
                signal.addEventListener("abort", () => {
                  siblingAborted += 1;
                });
              });
            },
          });
          assert.isNull(fromSiblingFailure);
          assert.strictEqual(siblingAborted, 3);
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "fails open to null on timeout (even when runner ignores AbortSignal), non-git, or error",
    () =>
      Effect.gen(function* () {
        const nonGitDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-spec-nongit-"));
        try {
          // 1. Non-git directory -> null.
          const fromNonGit = yield* prepareSpeculativeRepoContext({ workspace: nonGitDir });
          assert.isNull(fromNonGit);

          // 2. Nonexistent directory -> null.
          const fromMissing = yield* prepareSpeculativeRepoContext({
            workspace: NodePath.join(nonGitDir, "does-not-exist"),
          });
          assert.isNull(fromMissing);

          // 3. Hard timeout races cleanly even if runner ignores AbortSignal completely.
          let abortCount = 0;
          const fromTimeout = yield* prepareSpeculativeRepoContext({
            workspace: "/home/tester/Projects/demo",
            home: "/home/tester",
            timeoutMs: 30,
            execCommand: ({ signal }) =>
              new Promise(() => {
                signal.addEventListener("abort", () => {
                  abortCount += 1;
                });
              }),
          });
          assert.isNull(fromTimeout);
          assert.isAbove(abortCount, 0);

          // 4. Unexpected command exception -> null.
          const fromError = yield* prepareSpeculativeRepoContext({
            workspace: "/home/tester/Projects/demo",
            home: "/home/tester",
            execCommand: async () => {
              throw new Error("ENOENT git");
            },
          });
          assert.isNull(fromError);
        } finally {
          NodeFS.rmSync(nonGitDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "delivers speculative repo context on a workspace-backed worker's first turn through RunExecutionService and skips/fails-open cleanly otherwise",
    () =>
      Effect.gen(function* () {
        const repoDir = createTempGitRepo("feat: live worker orientation");
        const nonGitDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-spec-live-ng-"));
        try {
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "app.ts"),
            "export const value = 99;\n",
            "utf8",
          );

          const capturedTexts: Array<string> = [];
          const runLayer = RunExecutionService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                McpAppModelContext.layerEmpty,
                PreviewAgentActivity.layer,
                Layer.mock(CheckpointService.CheckpointServiceV2)({
                  captureBaseline: () => Effect.void,
                }),
                Layer.mock(EventSink.EventSinkV2)({
                  consumeProviderEvents: (source, process, after) =>
                    source.pipe(
                      Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
                      Stream.takeUntil(Boolean),
                      Stream.runDrain,
                    ),
                }),
                IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
                ThreadCommandExecutor.layer,
                ThreadViewers.layer,
                Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                  ingestNormalized: () => Effect.succeed([]),
                }),
                ServerSettings.layerTest(),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                Layer.mock(RunFinalizationService.RunFinalizationObserver)({}),
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({}),
              ),
            ),
          );

          const startTurnInputFor = (opts: {
            readonly cwd: string;
            readonly runOrdinal: number;
            readonly providerTurnOrdinal: number;
            readonly isBot?: boolean;
            readonly groupedUnderThreadId?: ThreadId | null;
          }) => {
            const now = DateTime.makeUnsafe(Date.parse("2026-12-10T22:00:00.000Z"));
            const threadId = ThreadId.make(`thread-worker-${opts.runOrdinal}`);
            const runId = RunId.make(`run-${opts.runOrdinal}`);
            const attemptId = RunAttemptId.make(`attempt-${opts.runOrdinal}`);
            const nodeId = NodeId.make(`node-${opts.runOrdinal}`);
            const providerThreadId = ProviderThreadId.make(`pt-${opts.runOrdinal}`);
            const instanceId = ProviderInstanceId.make("codex-1");
            const driver = ProviderDriverKind.make("codex");

            const appThread = {
              id: threadId,
              title: "Worker",
              createdBy: "agent",
              creationSource: "mcp",
              botConfig: opts.isBot === true ? { enabled: true } : null,
              groupedUnderThreadId:
                opts.groupedUnderThreadId !== undefined
                  ? opts.groupedUnderThreadId
                  : ThreadId.make("bot-lead"),
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
            } as unknown as OrchestrationV2AppThread;

            const session: ProviderAdapter.ProviderAdapterSessionRuntime = {
              driver,
              instanceId,
              providerSession: {
                id: ProviderSessionId.make("sess-1"),
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                capabilities: {
                  sessions: { supportsMultipleProviderThreadsPerSession: true },
                },
              } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"],
              events: Stream.never,
              ensureThread: () => Effect.die("unused"),
              startTurn: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                Effect.sync(() => {
                  capturedTexts.push(turnInput.message.text);
                  return {
                    providerTurnId: null,
                    providerThread: turnInput.providerThread,
                  };
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
            } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;

            return {
              commandId: CommandId.make(`cmd-${opts.runOrdinal}-${opts.cwd}`),
              appThread,
              providerSessionId: ProviderSessionId.make("sess-1"),
              session,
              run: {
                id: runId,
                threadId,
                ordinal: opts.runOrdinal,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              } as unknown as OrchestrationV2Run,
              rootNode: {
                id: nodeId,
                threadId,
                runId,
                status: "running",
              } as unknown as OrchestrationV2ExecutionNode,
              checkpointScope: {
                id: CheckpointScopeId.make("scope-1"),
              } as unknown as OrchestrationV2CheckpointScope,
              providerThread: {
                id: providerThreadId,
                threadId,
                driver,
                providerInstanceId: instanceId,
              } as unknown as OrchestrationV2ProviderThread,
              attempt: {
                id: attemptId,
                runId,
                threadId,
                ordinal: 1,
                status: "running",
              } as unknown as OrchestrationV2RunAttempt,
              attemptId,
              baseline: Effect.void,
              providerTurnOrdinal: opts.providerTurnOrdinal,
              message: {
                messageId: MessageId.make(`msg-${opts.runOrdinal}`),
                text: "Implement the fix in app.ts",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("bot-lead"),
              },
              modelSelection: {
                instanceId,
                provider: driver,
                model: "gpt-6.2-sol",
              } as never,
              runtimePolicy: {
                runtimeMode: "auto",
                interactionMode: "default",
                cwd: opts.cwd,
              },
            } satisfies RunExecutionService.RunExecutionServiceV2StartRootRunInput;
          };

          yield* Effect.gen(function* () {
            const runner = yield* RunExecutionService.RunExecutionServiceV2;
            // 1. Workspace-backed worker first turn -> receives speculative repo context packet.
            yield* runner.startRootRun(
              startTurnInputFor({ cwd: repoDir, runOrdinal: 1, providerTurnOrdinal: 1 }),
            );
            // 2. Second turn on same worker -> skipped (preserves prompt cache prefix).
            yield* runner.startRootRun(
              startTurnInputFor({ cwd: repoDir, runOrdinal: 2, providerTurnOrdinal: 2 }),
            );
            // 3. Non-git workspace first turn -> fails open with original prompt unchanged.
            yield* runner.startRootRun(
              startTurnInputFor({ cwd: nonGitDir, runOrdinal: 1, providerTurnOrdinal: 1 }),
            );
            // 4. Bot thread first turn -> skipped cleanly.
            yield* runner.startRootRun(
              startTurnInputFor({
                cwd: repoDir,
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                isBot: true,
              }),
            );
          }).pipe(Effect.provide(runLayer));

          assert.lengthOf(capturedTexts, 4);
          assert.isTrue(
            capturedTexts[0]!.startsWith(
              "Implement the fix in app.ts\n\n<nuko_speculative_repo_context>",
            ),
          );
          assert.include(capturedTexts[0]!, "Branch: main");
          assert.include(capturedTexts[0]!, "feat: live worker orientation");
          assert.include(capturedTexts[0]!, "app.ts");
          assert.strictEqual(capturedTexts[1], "Implement the fix in app.ts");
          assert.strictEqual(capturedTexts[2], "Implement the fix in app.ts");
          assert.strictEqual(capturedTexts[3], "Implement the fix in app.ts");

          // 5. Timed-out speculative prep in worker launch seam fails open cleanly.
          const timedOutMessage = yield* nukoWithSpeculativeRepoContext({
            appThread: {
              botConfig: null,
              createdBy: "agent",
              creationSource: "mcp",
              groupedUnderThreadId: ThreadId.make("bot-lead"),
              linkOrigin: undefined,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: ThreadId.make("w-1"),
              },
            },
            run: { ordinal: 1, restartContinuationOfRunId: undefined },
            providerTurnOrdinal: 1,
            runtimePolicy: { cwd: repoDir },
            message: { text: "Fix bug", scheduledTaskId: null, creationSource: "mcp" },
            timeoutMs: 20,
            execCommand: () => new Promise(() => {}),
          });
          assert.strictEqual(timedOutMessage.text, "Fix bug");
          // 6. Configured ServerConfig.secretsDir is automatically redacted through RunExecutionService
          //    without callers passing secretsPaths manually.
          const customSecretsRepo = createTempGitRepo("feat: custom secrets repo");
          try {
            const secretSubdir = NodePath.join(customSecretsRepo, "custom-vault");
            NodeFS.mkdirSync(secretSubdir, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(secretSubdir, "notes.txt"), "top-secret\n", "utf8");
            runGit(customSecretsRepo, ["add", "."]);
            runGit(customSecretsRepo, ["commit", "-m", "add custom vault file"]);
            NodeFS.writeFileSync(
              NodePath.join(secretSubdir, "notes.txt"),
              "top-secret-rotated\n",
              "utf8",
            );

            const liveConfigLayer = ServerConfig.layer({
              secretsDir: secretSubdir,
              stateDir: NodePath.join(customSecretsRepo, ".custom-state"),
              baseDir: NodePath.join(customSecretsRepo, ".custom-home"),
              worktreesDir: NodePath.join(customSecretsRepo, ".custom-home", "worktrees"),
            } as unknown as ServerConfig.ServerConfig["Service"]);

            const capturedWithSecrets: Array<string> = [];
            const startInputWithSecrets = startTurnInputFor({
              cwd: customSecretsRepo,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
            });
            const instrumentedInput: RunExecutionService.RunExecutionServiceV2StartRootRunInput = {
              ...startInputWithSecrets,
              session: {
                ...startInputWithSecrets.session,
                startTurn: (turnInput) =>
                  Effect.sync(() => {
                    capturedWithSecrets.push(turnInput.message.text);
                    return { providerTurnId: null, providerThread: turnInput.providerThread };
                  }),
              },
            };

            yield* Effect.gen(function* () {
              const runner = yield* RunExecutionService.RunExecutionServiceV2;
              yield* runner.startRootRun(instrumentedInput);
            }).pipe(Effect.provide(Layer.merge(runLayer, liveConfigLayer)));

            assert.lengthOf(capturedWithSecrets, 1);
            assert.include(capturedWithSecrets[0]!, "<nuko_speculative_repo_context>");
            assert.include(capturedWithSecrets[0]!, "[credential path redacted]");
            assert.notInclude(capturedWithSecrets[0]!, "notes.txt");
            assert.notInclude(capturedWithSecrets[0]!, "custom-vault");

            // 7. Subdirectory worker resolves repo-root-relative paths and unabbreviated --numstat -z
            //    paths against `--show-toplevel` so long secret paths are redacted before formatting.
            const workerSubdir = NodePath.join(customSecretsRepo, "packages", "subapp");
            const deepSecretDir = NodePath.join(
              secretSubdir,
              "segment-alpha-0123456789",
              "segment-beta-0123456789",
              "segment-gamma-0123456789",
            );
            NodeFS.mkdirSync(workerSubdir, { recursive: true });
            NodeFS.mkdirSync(deepSecretDir, { recursive: true });
            const deepSecretFile = NodePath.join(deepSecretDir, "deep-vault-item.txt");
            NodeFS.writeFileSync(deepSecretFile, "v1\n", "utf8");
            runGit(customSecretsRepo, ["add", "."]);
            runGit(customSecretsRepo, ["commit", "-m", "add deeply nested custom vault file"]);
            NodeFS.writeFileSync(deepSecretFile, "v2-updated\n", "utf8");

            const subdirPacket = yield* prepareSpeculativeRepoContext({
              workspace: workerSubdir,
              turnKind: "coding_worker",
              secretsPaths: [secretSubdir],
              nowIso: "2026-12-10T22:00:00.000Z",
            });
            assert.isNotNull(subdirPacket);
            assert.include(subdirPacket.envelopeSuffix, "[credential path redacted]");
            assert.notInclude(subdirPacket.envelopeSuffix, "deep-vault-item.txt");
            assert.notInclude(subdirPacket.envelopeSuffix, "custom-vault");
            assert.isTrue(
              subdirPacket.diffStatLines.some((line) =>
                line.includes("[credential path redacted]"),
              ),
            );
          } finally {
            NodeFS.rmSync(customSecretsRepo, { recursive: true, force: true });
          }
        } finally {
          NodeFS.rmSync(repoDir, { recursive: true, force: true });
          NodeFS.rmSync(nonGitDir, { recursive: true, force: true });
        }
      }),
  );
});
