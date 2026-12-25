// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral git fixtures to verify check:changed holdout gating.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect } from "vite-plus/test";

import {
  formatHoldoutIntegrityFailure,
  HOLDOUT_MANIFEST_PATH,
  HOLDOUT_RESEAL_COMMAND,
  shouldCheckHoldoutManifest,
  verifyHoldoutManifestStep,
} from "./holdout-manifest-gate.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const REAL_MANIFEST_MODULE_URL = NodeURL.pathToFileURL(
  NodePath.join(REPO_ROOT, "evals/nuko/science/manifest.ts"),
).href;

const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "nuko-holdout-gate-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));

const fixtureGitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "core.excludesFile",
  GIT_CONFIG_VALUE_0: emptyConfig,
  GIT_CONFIG_KEY_1: "user.name",
  GIT_CONFIG_VALUE_1: "Fixture",
  GIT_CONFIG_KEY_2: "user.email",
  GIT_CONFIG_VALUE_2: "fixture@example.invalid",
};

function createHoldoutRepoFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-holdout-gate-")),
  );
  const write = (relPath: string, content: string) => {
    const absPath = NodePath.join(root, relPath);
    NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
    NodeFS.writeFileSync(absPath, content);
  };

  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/nuko/holdout-manifest-gate.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8"));
  }
  // Use the JS launcher entry so the fixture does not depend on a global `vp` binary.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(REPO_ROOT, "scripts/check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );

  write(".gitignore", "node_modules/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - evals\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("evals/package.json", JSON.stringify({ name: "@t3tools/evals" }));
  write("packages/example/unrelated.ts", "export const ok = 1;\n");
  write("evals/mcp-tool-use/cases/nuko.ndjson", '{"id":"case-1"}\n');
  write("evals/nuko/science/corpus/sample.holdout.json", '{"schemaVersion":1}\n');

  // Fixture runner delegates directly to the repo's real manifest verifier/sealer scoped to `root`.
  write(
    "evals/nuko/science/runner.ts",
    `
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { generateHoldoutManifest, verifyHoldoutIntegrity } from ${JSON.stringify(REAL_MANIFEST_MODULE_URL)};

const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repoRoot = NodePath.resolve(moduleDir, "../../..");
const corpusDir = NodePath.join(moduleDir, "corpus");
const manifestPath = NodePath.join(corpusDir, "holdout.manifest.json");
const sealedPaths = ["evals/mcp-tool-use/cases/nuko.ndjson", "evals/nuko/science/corpus/sample.holdout.json"];
const command = process.argv[2] ?? "verify-integrity";

if (command === "seal-manifest") {
  const manifest = generateHoldoutManifest({ repoRoot, corpusDir, sealedPaths });
  NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");
  process.exit(0);
}
if (command === "verify-integrity") {
  const result = verifyHoldoutIntegrity({
    repoRoot,
    manifestPath,
    corpusDir,
    requiredSealedPaths: sealedPaths,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\\n");
  process.exit(result.ok ? 0 : 2);
}
process.exit(1);
`,
  );

  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write("node_modules/vite-plus/cli.js", "process.exit(0);\n");

  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(REPO_ROOT, "scripts/node_modules", name)),
      dest,
      "junction",
    );
  }

  const seal = NodeChildProcess.spawnSync(
    process.execPath,
    ["evals/nuko/science/runner.ts", "seal-manifest"],
    { cwd: root, encoding: "utf8" },
  );
  expect(seal.status, seal.stdout + seal.stderr).toBe(0);

  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env: fixtureGitEnv });
  git("init");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=", "commit", "-m", "fixture");

  return {
    root,
    write,
    reseal() {
      const res = NodeChildProcess.spawnSync(
        process.execPath,
        ["evals/nuko/science/runner.ts", "seal-manifest"],
        { cwd: root, encoding: "utf8" },
      );
      expect(res.status, res.stdout + res.stderr).toBe(0);
    },
    runCheckChanged(extraArgs: ReadonlyArray<string> = []) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...fixtureGitEnv,
            TEMP: NodeOS.tmpdir(),
          },
        },
      );
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("holdout-manifest-gate", () => {
  it("selects holdout verification for sealed, corpus, and manifest changes only", () => {
    expect(shouldCheckHoldoutManifest(REPO_ROOT, ["evals/mcp-tool-use/cases/nuko.ndjson"])).toBe(
      true,
    );
    expect(shouldCheckHoldoutManifest(REPO_ROOT, [HOLDOUT_MANIFEST_PATH])).toBe(true);
    expect(
      shouldCheckHoldoutManifest(REPO_ROOT, ["evals/nuko/science/corpus/new.holdout.json"]),
    ).toBe(true);
    expect(shouldCheckHoldoutManifest(REPO_ROOT, ["evals/nuko/science/manifest.ts"])).toBe(true);
    expect(shouldCheckHoldoutManifest(REPO_ROOT, ["apps/web/src/App.tsx"])).toBe(false);
    expect(shouldCheckHoldoutManifest(REPO_ROOT, ["toString", "constructor"])).toBe(false);
  });

  it("formats failure output with each mismatched file and the reseal command", () => {
    const message = formatHoldoutIntegrityFailure(
      {
        ok: false,
        checkedFiles: 15,
        mismatches: [
          {
            path: "evals/mcp-tool-use/cases/nuko.ndjson",
            expected: "dd538c3311111111111111111111111111111111111111111111111111111111",
            actual: "bca36bee22222222222222222222222222222222222222222222222222222222",
            reason: "hash_mismatch",
          },
          {
            path: "evals/nuko/science/corpus/unsealed.holdout.json",
            expected: null,
            actual: "1111111111111111111111111111111111111111111111111111111111111111",
            reason: "unsealed_corpus_file",
          },
        ],
      },
      "",
    );
    expect(message).toContain(HOLDOUT_MANIFEST_PATH);
    expect(message).toContain("evals/mcp-tool-use/cases/nuko.ndjson");
    expect(message).toContain("hash_mismatch");
    expect(message).toContain("evals/nuko/science/corpus/unsealed.holdout.json");
    expect(message).toContain("unsealed_corpus_file");
    expect(message).toContain(HOLDOUT_RESEAL_COMMAND);
  });

  it("fails check:changed when a sealed file changes without resealing and passes after resealing", () => {
    using fixture = createHoldoutRepoFixture();

    fixture.write("evals/mcp-tool-use/cases/nuko.ndjson", '{"id":"case-1"}\n{"id":"case-2"}\n');
    const unsealed = fixture.runCheckChanged(["--compact"]);
    expect(unsealed.status, unsealed.stdout + unsealed.stderr).toBe(1);
    expect(unsealed.stdout).toContain("FAIL  holdout manifest");
    expect(unsealed.stdout).toContain("evals/mcp-tool-use/cases/nuko.ndjson");
    expect(unsealed.stdout).toContain("hash_mismatch");
    expect(unsealed.stdout).toContain(HOLDOUT_RESEAL_COMMAND);
    expect(
      NodeFS.existsSync(NodePath.join(fixture.root, "node_modules/.cache/check-changed.json")),
    ).toBe(false);

    fixture.reseal();
    const resealed = fixture.runCheckChanged();
    expect(resealed.status, resealed.stdout + resealed.stderr).toBe(0);
    expect(resealed.stdout).toContain("pass  holdout manifest");
    expect(resealed.stdout).toContain("Verified 2 sealed holdout files");
  });

  it("fails check:changed when an unsealed corpus file is added and skips unrelated changes", () => {
    using fixture = createHoldoutRepoFixture();

    fixture.write("packages/example/unrelated.ts", "export const ok = 2;\n");
    const unrelated = fixture.runCheckChanged();
    expect(unrelated.status, unrelated.stdout + unrelated.stderr).toBe(0);
    expect(unrelated.stdout).not.toContain("holdout manifest");

    fixture.write("evals/nuko/science/corpus/extra.holdout.json", '{"schemaVersion":1}\n');
    const unsealedCorpus = fixture.runCheckChanged();
    expect(unsealedCorpus.status, unsealedCorpus.stdout + unsealedCorpus.stderr).toBe(1);
    expect(unsealedCorpus.stdout).toContain("FAIL  holdout manifest");
    expect(unsealedCorpus.stdout).toContain("evals/nuko/science/corpus/extra.holdout.json");
    expect(unsealedCorpus.stdout).toContain("unsealed_corpus_file");
    expect(unsealedCorpus.stdout).toContain(HOLDOUT_RESEAL_COMMAND);
  });

  it("catches git-quoted corpus filenames and raw-byte drift on cached runs", () => {
    using fixture = createHoldoutRepoFixture();

    // 1. A corpus filename containing a double quote is C-quoted by git ls-files.
    fixture.write('evals/nuko/science/corpus/quoted"case.holdout.json', '{"schemaVersion":1}\n');
    const quoted = fixture.runCheckChanged();
    expect(quoted.status, quoted.stdout + quoted.stderr).toBe(1);
    expect(quoted.stdout).toContain("FAIL  holdout manifest");
    expect(quoted.stdout).toContain('evals/nuko/science/corpus/quoted"case.holdout.json');
    expect(quoted.stdout).toContain("unsealed_corpus_file");
    NodeFS.rmSync(
      NodePath.join(fixture.root, 'evals/nuko/science/corpus/quoted"case.holdout.json'),
    );

    // 2. A passing corpus change caches the run; converting a different sealed file LF -> CRLF
    // under eol=lf must bust the cache and fail verification rather than returning a cache hit.
    fixture.write(".gitattributes", "* text=auto eol=lf\n");
    fixture.write("evals/nuko/science/corpus/sample.holdout.json", '{"schemaVersion":2}\n');
    fixture.reseal();
    const firstPass = fixture.runCheckChanged();
    expect(firstPass.status, firstPass.stdout + firstPass.stderr).toBe(0);
    expect(firstPass.stdout).toContain("  cache: updated");

    fixture.write("evals/mcp-tool-use/cases/nuko.ndjson", '{"id":"case-1"}\r\n');
    const afterCrlf = fixture.runCheckChanged();
    expect(afterCrlf.status, afterCrlf.stdout + afterCrlf.stderr).toBe(1);
    expect(afterCrlf.stdout).not.toContain("  cache: hit");
    expect(afterCrlf.stdout).toContain("FAIL  holdout manifest");
    expect(afterCrlf.stdout).toContain("evals/mcp-tool-use/cases/nuko.ndjson");
    expect(afterCrlf.stdout).toContain("hash_mismatch");
  });

  it.effect(
    "verifies the live repository holdout manifest through evals/nuko/science/runner.ts",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const result = yield* verifyHoldoutManifestStep(REPO_ROOT, spawner).run;
        expect(result.ok, result.output).toBe(true);
        expect(result.output).toContain("Verified ");
        expect(result.output).toContain(HOLDOUT_MANIFEST_PATH);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
