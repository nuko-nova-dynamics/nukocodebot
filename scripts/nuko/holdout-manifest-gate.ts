// oxlint-disable effecttsgo/node-builtin-import -- Reads manifest JSON and raw bytes synchronously for holdout gating and cache keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { Step } from "../check-changed.ts";

export const HOLDOUT_MANIFEST_PATH = "evals/nuko/science/corpus/holdout.manifest.json";
const HOLDOUT_CORPUS_DIR_PREFIX = "evals/nuko/science/corpus/";
const HOLDOUT_RUNNER_PATH = "evals/nuko/science/runner.ts";
export const HOLDOUT_RESEAL_COMMAND = `node ${HOLDOUT_RUNNER_PATH} seal-manifest`;

const HOLDOUT_CONTROL_PATHS = new Set([
  HOLDOUT_MANIFEST_PATH,
  "evals/nuko/science/manifest.ts",
  HOLDOUT_RUNNER_PATH,
]);

export interface HoldoutIntegrityMismatch {
  readonly path: string;
  readonly expected: string | null;
  readonly actual: string | null;
  readonly reason: string;
}

export interface HoldoutIntegrityReport {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly mismatches: ReadonlyArray<HoldoutIntegrityMismatch>;
}

const GIT_SIMPLE_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  "\\": 0x5c,
  '"': 0x22,
};

/** Decodes Git's C-quoted path format (used even with core.quotePath=false for quotes/control chars). */
function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: Array<number> = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      const octal = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8));
        i += 3;
        continue;
      }
      const mapped = GIT_SIMPLE_ESCAPES[next];
      if (mapped !== undefined) {
        bytes.push(mapped);
        i += 1;
        continue;
      }
    }
    for (const byte of Buffer.from(ch, "utf8")) bytes.push(byte);
  }
  return Buffer.from(bytes).toString("utf8");
}

const normalizeChangedPath = (file: string) => unquoteGitPath(file).replaceAll("\\", "/");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function readManifestEntries(
  root: string,
):
  | { readonly status: "ok"; readonly entries: Record<string, unknown> }
  | { readonly status: "missing" }
  | { readonly status: "invalid" } {
  const manifestAbs = NodePath.join(root, HOLDOUT_MANIFEST_PATH);
  let raw: string;
  try {
    raw = NodeFS.readFileSync(manifestAbs, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid" };
  }
  if (!isRecord(parsed) || !isRecord(parsed["entries"])) {
    return { status: "invalid" };
  }
  return { status: "ok", entries: parsed["entries"] };
}

/**
 * Returns true when the changed files touch the holdout manifest, any corpus file,
 * the manifest/runner code, or any file currently sealed by `holdout.manifest.json`.
 */
export function shouldCheckHoldoutManifest(
  root: string,
  changedFiles: ReadonlyArray<string>,
): boolean {
  if (changedFiles.length === 0) return false;
  const normalized = changedFiles.map(normalizeChangedPath);
  if (
    normalized.some(
      (file) => HOLDOUT_CONTROL_PATHS.has(file) || file.startsWith(HOLDOUT_CORPUS_DIR_PREFIX),
    )
  ) {
    return true;
  }

  const manifest = readManifestEntries(root);
  if (manifest.status === "missing") return false;
  if (manifest.status === "invalid") return true;
  return normalized.some((file) => Object.hasOwn(manifest.entries, file));
}

function hashFileInto(hash: NodeCrypto.Hash, root: string, relPath: string): void {
  hash.update(`\0path:${relPath}\0`);
  const absPath = NodePath.resolve(root, relPath);
  const rel = NodePath.relative(root, absPath);
  if (rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    hash.update("outside");
    return;
  }
  try {
    const stat = NodeFS.lstatSync(absPath);
    if (!stat.isFile()) {
      hash.update(`nonfile:${stat.mode}`);
      return;
    }
    hash.update("file:");
    hash.update(NodeFS.readFileSync(absPath));
  } catch (error) {
    hash.update(`err:${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
  }
}

/**
 * Hashes the raw on-disk bytes of the holdout manifest, every sealed entry, and every
 * corpus file so check:changed cache hits cannot hide raw-byte drift (e.g. LF/CRLF under eol=lf).
 */
export function holdoutManifestCacheDigest(
  root: string,
  changedFiles: ReadonlyArray<string>,
): string | undefined {
  if (!shouldCheckHoldoutManifest(root, changedFiles)) return undefined;
  const hash = NodeCrypto.createHash("sha256");
  const paths = new Set<string>([HOLDOUT_MANIFEST_PATH, ...HOLDOUT_CONTROL_PATHS]);
  const manifest = readManifestEntries(root);
  if (manifest.status === "ok") {
    for (const key of Object.keys(manifest.entries)) paths.add(key);
  }
  const corpusAbs = NodePath.join(root, HOLDOUT_CORPUS_DIR_PREFIX);
  try {
    for (const entry of NodeFS.readdirSync(corpusAbs)) {
      paths.add(`${HOLDOUT_CORPUS_DIR_PREFIX}${entry}`);
    }
  } catch {
    // Missing or unreadable corpus dir is reflected by the verifier itself.
  }
  for (const relPath of [...paths].sort()) {
    hashFileInto(hash, root, relPath);
  }
  return hash.digest("hex");
}

function parseHoldoutIntegrityReport(stdout: string): HoldoutIntegrityReport | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const ok = parsed["ok"];
  const checkedFiles = parsed["checkedFiles"];
  const mismatchesRaw = parsed["mismatches"];
  if (
    typeof ok !== "boolean" ||
    typeof checkedFiles !== "number" ||
    !Array.isArray(mismatchesRaw)
  ) {
    return undefined;
  }
  const mismatches: Array<HoldoutIntegrityMismatch> = [];
  for (const entry of mismatchesRaw) {
    if (!isRecord(entry)) return undefined;
    const path = entry["path"];
    const reason = entry["reason"];
    const expected = entry["expected"];
    const actual = entry["actual"];
    if (
      typeof path !== "string" ||
      typeof reason !== "string" ||
      (expected !== null && typeof expected !== "string") ||
      (actual !== null && typeof actual !== "string")
    ) {
      return undefined;
    }
    mismatches.push({ path, expected, actual, reason });
  }
  return { ok, checkedFiles, mismatches };
}

export function formatHoldoutIntegrityFailure(
  report: HoldoutIntegrityReport | undefined,
  fallbackOutput: string,
): string {
  if (report && report.mismatches.length > 0) {
    const details = report.mismatches.map((mismatch) => {
      if (
        mismatch.reason === "hash_mismatch" &&
        mismatch.expected !== null &&
        mismatch.actual !== null
      ) {
        return `  - ${mismatch.path} (${mismatch.reason}: expected ${mismatch.expected.slice(0, 12)}…, actual ${mismatch.actual.slice(0, 12)}…)`;
      }
      return `  - ${mismatch.path} (${mismatch.reason})`;
    });
    return [
      `Error: Holdout manifest integrity check failed (${HOLDOUT_MANIFEST_PATH}).`,
      ...details,
      "If these changes are intentional, reseal the manifest and commit the update:",
      `  ${HOLDOUT_RESEAL_COMMAND}`,
    ].join("\n");
  }

  const lines = [
    `Error: Holdout manifest integrity check failed to run (node ${HOLDOUT_RUNNER_PATH} verify-integrity).`,
  ];
  const trimmed = fallbackOutput.trim();
  if (trimmed) lines.push(trimmed);
  lines.push(
    "If you changed sealed holdout files intentionally, reseal the manifest and commit the update:",
    `  ${HOLDOUT_RESEAL_COMMAND}`,
  );
  return lines.join("\n");
}

export function verifyHoldoutManifestStep(
  root: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Step<never> {
  return {
    name: "holdout manifest",
    run: Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [HOLDOUT_RUNNER_PATH, "verify-integrity"], {
            cwd: root,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: 3 },
        );
        const report = parseHoldoutIntegrityReport(stdout);
        if (exitCode === 0 && report?.ok === true) {
          return {
            ok: true,
            output: `Verified ${report.checkedFiles} sealed holdout files (${HOLDOUT_MANIFEST_PATH}).`,
          };
        }
        const fallback = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
        return {
          ok: false,
          output: formatHoldoutIntegrityFailure(report, fallback),
        };
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ok: false,
          output: formatHoldoutIntegrityFailure(undefined, error.message),
        }),
      ),
    ),
  };
}

export function holdoutManifestStepForChangedFiles(
  root: string,
  changedFiles: ReadonlyArray<string>,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Step<never> | undefined {
  return shouldCheckHoldoutManifest(root, changedFiles)
    ? verifyHoldoutManifestStep(root, spawner)
    : undefined;
}
