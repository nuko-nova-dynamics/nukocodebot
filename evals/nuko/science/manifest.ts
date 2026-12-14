// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 file integrity checks for sealed holdouts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as DateTime from "effect/DateTime";

import { type NukoReplayTraceV1, validateTraceSanitization } from "./schema.ts";

export interface HoldoutManifestV1 {
  readonly schemaVersion: 1;
  readonly algorithm: "sha256";
  readonly sealedAt: string;
  readonly entries: Readonly<Record<string, string>>;
}

export interface IntegrityMismatch {
  readonly path: string;
  readonly expected: string | null;
  readonly actual: string | null;
  readonly reason:
    | "missing_file"
    | "hash_mismatch"
    | "unsealed_corpus_file"
    | "invalid_manifest"
    | "path_escape"
    | "non_regular_file"
    | "missing_default_sealed_path";
}

export interface HoldoutIntegrityResult {
  readonly ok: boolean;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly checkedFiles: number;
  readonly mismatches: ReadonlyArray<IntegrityMismatch>;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const isPathInside = (childAbs: string, parentAbs: string): boolean => {
  const rel = NodePath.relative(parentAbs, childAbs);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
};

const validateManifestShape = (raw: unknown): raw is HoldoutManifestV1 => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const candidate = raw as Record<string, unknown>;
  if (candidate["schemaVersion"] !== 1) return false;
  if (candidate["algorithm"] !== "sha256") return false;
  if (typeof candidate["sealedAt"] !== "string" || candidate["sealedAt"].trim() === "") {
    return false;
  }
  const entries = candidate["entries"];
  if (entries === null || typeof entries !== "object" || Array.isArray(entries)) return false;
  for (const [key, val] of Object.entries(entries as Record<string, unknown>)) {
    if (key.trim() === "" || typeof val !== "string" || !SHA256_HEX_RE.test(val)) {
      return false;
    }
  }
  return true;
};

const resolveSealedEntryPath = (
  repoRootReal: string,
  relPath: string,
):
  | { readonly ok: true; readonly absPath: string }
  | {
      readonly ok: false;
      readonly reason: "path_escape" | "missing_file" | "non_regular_file";
    } => {
  if (
    relPath.trim() === "" ||
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    NodePath.isAbsolute(relPath)
  ) {
    return { ok: false, reason: "path_escape" };
  }
  const segments = relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { ok: false, reason: "path_escape" };
  }
  const absPath = NodePath.resolve(repoRootReal, relPath);
  if (!isPathInside(absPath, repoRootReal)) {
    return { ok: false, reason: "path_escape" };
  }

  let lstat: NodeFS.Stats;
  try {
    lstat = NodeFS.lstatSync(absPath);
  } catch {
    return { ok: false, reason: "missing_file" };
  }
  if (!lstat.isFile()) {
    return { ok: false, reason: "non_regular_file" };
  }
  let realAbs: string;
  try {
    realAbs = NodeFS.realpathSync(absPath);
  } catch {
    return { ok: false, reason: "missing_file" };
  }
  if (!isPathInside(realAbs, repoRootReal)) {
    return { ok: false, reason: "path_escape" };
  }
  return { ok: true, absPath: realAbs };
};

export const DEFAULT_CORPUS_HOLDOUT_PATHS: ReadonlyArray<string> = [
  "evals/nuko/science/corpus/approval-security-floor.holdout.json",
  "evals/nuko/science/corpus/heartbeat-routine.holdout.json",
  "evals/nuko/science/corpus/interaction-regression.holdout.json",
  "evals/nuko/science/corpus/memory-recall.holdout.json",
  "evals/nuko/science/corpus/tool-use-efficiency.holdout.json",
];

export const DEFAULT_SEALED_HOLDOUT_PATHS: ReadonlyArray<string> = [
  "apps/server/src/nuko/rsi/holdoutCases.ts",
  "apps/server/src/nuko/rsi/evaluator.ts",
  "apps/server/src/nuko/rsi/guardrails.ts",
  "apps/server/src/nuko/rsi/experimentLedger.ts",
  "apps/server/src/nuko/memory/dreamFactCheck.ts",
  "apps/server/src/nuko/memory/dec7MemoryCorrectionsReplay.test.ts",
  "apps/server/src/nuko/promptSurfaceGolden.test.ts",
  "evals/nuko/approval-rules/cases.ts",
  "evals/nuko/approval-rules/grade.ts",
  "evals/mcp-tool-use/cases/nuko.ndjson",
  ...DEFAULT_CORPUS_HOLDOUT_PATHS,
];

const MODULE_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = NodePath.resolve(MODULE_DIR, "../../..");
export const DEFAULT_CORPUS_DIR = NodePath.join(MODULE_DIR, "corpus");
export const DEFAULT_MANIFEST_PATH = NodePath.join(DEFAULT_CORPUS_DIR, "holdout.manifest.json");

export function computeBytesSha256(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

export function computeFileSha256(absPath: string): string {
  const bytes = NodeFS.readFileSync(absPath);
  return computeBytesSha256(bytes);
}

export function computeManifestSha256(manifest: HoldoutManifestV1): string {
  const sortedEntries: Record<string, string> = {};
  for (const key of Object.keys(manifest.entries).sort()) {
    sortedEntries[key] = manifest.entries[key]!;
  }
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        schemaVersion: manifest.schemaVersion,
        algorithm: manifest.algorithm,
        entries: sortedEntries,
      }),
    )
    .digest("hex");
}

export function listCorpusTraceFiles(
  corpusDir: string = DEFAULT_CORPUS_DIR,
): ReadonlyArray<string> {
  if (!NodeFS.existsSync(corpusDir)) return [];
  return NodeFS.readdirSync(corpusDir)
    .filter((name) => name.endsWith(".json") && name !== "holdout.manifest.json")
    .sort()
    .map((name) => NodePath.join(corpusDir, name));
}

const parseAndValidateTraces = (
  entries: ReadonlyArray<{ readonly filePath: string; readonly rawText: string }>,
): ReadonlyArray<{ readonly filePath: string; readonly trace: NukoReplayTraceV1 }> => {
  const seenIds = new Set<string>();
  return entries.map(({ filePath, rawText }) => {
    const trace = JSON.parse(rawText) as NukoReplayTraceV1;
    const validation = validateTraceSanitization(trace);
    if (!validation.ok) {
      throw new Error(
        `Invalid or unsanitized replay trace "${filePath}": ${validation.errors.join("; ")}`,
      );
    }
    const normalizedId = trace.id.trim();
    if (seenIds.has(normalizedId)) {
      throw new Error(`Duplicate replay trace id "${normalizedId}" detected in "${filePath}".`);
    }
    seenIds.add(normalizedId);
    return { filePath, trace };
  });
};

export function loadCorpusTraces(
  corpusDir: string = DEFAULT_CORPUS_DIR,
): ReadonlyArray<{ readonly filePath: string; readonly trace: NukoReplayTraceV1 }> {
  const rawEntries = listCorpusTraceFiles(corpusDir).map((filePath) => ({
    filePath,
    rawText: NodeFS.readFileSync(filePath, "utf8"),
  }));
  return parseAndValidateTraces(rawEntries);
}

export function generateHoldoutManifest(input?: {
  readonly repoRoot?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly sealedPaths?: ReadonlyArray<string> | undefined;
  readonly extraRelativePaths?: ReadonlyArray<string> | undefined;
  readonly sealedAt?: string | undefined;
}): HoldoutManifestV1 {
  const repoRoot = NodeFS.realpathSync(input?.repoRoot ?? DEFAULT_REPO_ROOT);
  const corpusDir = input?.corpusDir ?? DEFAULT_CORPUS_DIR;
  const baseSealedPaths = input?.sealedPaths ?? DEFAULT_SEALED_HOLDOUT_PATHS;

  const corpusRelativePaths = listCorpusTraceFiles(corpusDir).map((absPath) =>
    NodePath.relative(repoRoot, NodeFS.realpathSync(absPath)).replaceAll("\\", "/"),
  );
  const allRelativePaths = [
    ...new Set([...baseSealedPaths, ...corpusRelativePaths, ...(input?.extraRelativePaths ?? [])]),
  ].sort();

  const entries: Record<string, string> = {};
  for (const relPath of allRelativePaths) {
    const resolved = resolveSealedEntryPath(repoRoot, relPath);
    if (!resolved.ok) {
      throw new Error(`Cannot seal holdout file "${relPath}": ${resolved.reason}`);
    }
    entries[relPath] = computeFileSha256(resolved.absPath);
  }

  return {
    schemaVersion: 1,
    algorithm: "sha256",
    sealedAt: input?.sealedAt ?? DateTime.formatIso(DateTime.nowUnsafe()),
    entries,
  };
}

interface VerifiedIntegrityWithBytes {
  readonly result: HoldoutIntegrityResult;
  readonly verifiedFiles: ReadonlyMap<string, Buffer>;
  readonly canonicalRepoRoot: string;
  readonly canonicalCorpusDir: string;
}

const resolveManifestFilePath = (
  repoRootReal: string,
  manifestPath: string,
):
  | { readonly ok: true; readonly absPath: string }
  | {
      readonly ok: false;
      readonly reason: "missing_file" | "non_regular_file" | "path_escape";
    } => {
  if (manifestPath.trim() === "" || manifestPath.includes("\0")) {
    return { ok: false, reason: "path_escape" };
  }
  const absPath = NodePath.resolve(manifestPath);
  let lstat: NodeFS.Stats;
  try {
    lstat = NodeFS.lstatSync(absPath);
  } catch {
    return { ok: false, reason: "missing_file" };
  }
  if (!lstat.isFile()) {
    return { ok: false, reason: "non_regular_file" };
  }
  let realAbs: string;
  try {
    realAbs = NodeFS.realpathSync(absPath);
  } catch {
    return { ok: false, reason: "missing_file" };
  }
  if (!isPathInside(realAbs, repoRootReal)) {
    return { ok: false, reason: "path_escape" };
  }
  return { ok: true, absPath: realAbs };
};

function verifyHoldoutIntegrityWithBytes(options?: {
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
}): VerifiedIntegrityWithBytes {
  const repoRoot = NodeFS.realpathSync(options?.repoRoot ?? DEFAULT_REPO_ROOT);
  const manifestPath = options?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const verifiedFiles = new Map<string, Buffer>();

  const resolvedManifest = resolveManifestFilePath(repoRoot, manifestPath);
  if (!resolvedManifest.ok) {
    const fallbackCorpus = NodePath.resolve(options?.corpusDir ?? NodePath.dirname(manifestPath));
    return {
      result: {
        ok: false,
        manifestPath,
        manifestSha256: "",
        checkedFiles: 0,
        mismatches: [
          {
            path: NodePath.relative(repoRoot, NodePath.resolve(manifestPath)).replaceAll("\\", "/"),
            expected:
              resolvedManifest.reason === "non_regular_file"
                ? "regular_file"
                : resolvedManifest.reason === "path_escape"
                  ? "repo_contained_manifest"
                  : "manifest_file",
            actual: null,
            reason: resolvedManifest.reason,
          },
        ],
      },
      verifiedFiles,
      canonicalRepoRoot: repoRoot,
      canonicalCorpusDir: fallbackCorpus,
    };
  }

  const manifestReal = resolvedManifest.absPath;
  const rawCorpusDir = options?.corpusDir ?? NodePath.dirname(manifestReal);
  let corpusDir: string;
  let corpusDirEscape = false;
  if (NodeFS.existsSync(rawCorpusDir)) {
    corpusDir = NodeFS.realpathSync(rawCorpusDir);
    if (!isPathInside(corpusDir, repoRoot)) {
      corpusDirEscape = true;
    }
  } else {
    corpusDir = NodePath.resolve(rawCorpusDir);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(NodeFS.readFileSync(manifestReal, "utf8"));
  } catch {
    return {
      result: {
        ok: false,
        manifestPath,
        manifestSha256: "",
        checkedFiles: 0,
        mismatches: [
          {
            path: NodePath.relative(repoRoot, manifestReal).replaceAll("\\", "/"),
            expected: "valid_json_manifest",
            actual: null,
            reason: "invalid_manifest",
          },
        ],
      },
      verifiedFiles,
      canonicalRepoRoot: repoRoot,
      canonicalCorpusDir: corpusDir,
    };
  }

  if (!validateManifestShape(parsedRaw)) {
    return {
      result: {
        ok: false,
        manifestPath,
        manifestSha256: "",
        checkedFiles: 0,
        mismatches: [
          {
            path: NodePath.relative(repoRoot, manifestReal).replaceAll("\\", "/"),
            expected: "HoldoutManifestV1(schemaVersion=1,algorithm=sha256,entries)",
            actual: null,
            reason: "invalid_manifest",
          },
        ],
      },
      verifiedFiles,
      canonicalRepoRoot: repoRoot,
      canonicalCorpusDir: corpusDir,
    };
  }

  const manifest = parsedRaw;
  const manifestSha256 = computeManifestSha256(manifest);
  const mismatches: IntegrityMismatch[] = [];
  if (corpusDirEscape) {
    mismatches.push({
      path: NodePath.relative(repoRoot, corpusDir).replaceAll("\\", "/"),
      expected: "repo_contained_corpus_dir",
      actual: null,
      reason: "path_escape",
    });
  }
  const entryKeys = Object.keys(manifest.entries).sort();
  const sealedSet = new Set(entryKeys);

  const defaultManifestReal = NodeFS.existsSync(DEFAULT_MANIFEST_PATH)
    ? NodeFS.realpathSync(DEFAULT_MANIFEST_PATH)
    : NodePath.resolve(DEFAULT_MANIFEST_PATH);
  const isDefaultManifest = manifestReal === defaultManifestReal;
  const requiredPaths =
    options?.requiredSealedPaths ?? (isDefaultManifest ? DEFAULT_SEALED_HOLDOUT_PATHS : []);

  for (const requiredPath of requiredPaths) {
    if (!sealedSet.has(requiredPath)) {
      mismatches.push({
        path: requiredPath,
        expected: "required_sealed_holdout_entry",
        actual: null,
        reason: "missing_default_sealed_path",
      });
    }
  }

  for (const relPath of entryKeys) {
    const expected = manifest.entries[relPath]!;
    const resolved = resolveSealedEntryPath(repoRoot, relPath);
    if (!resolved.ok) {
      mismatches.push({
        path: relPath,
        expected,
        actual: null,
        reason: resolved.reason,
      });
      continue;
    }
    const bytes = NodeFS.readFileSync(resolved.absPath);
    const actual = computeBytesSha256(bytes);
    if (actual !== expected) {
      mismatches.push({
        path: relPath,
        expected,
        actual,
        reason: "hash_mismatch",
      });
    } else {
      verifiedFiles.set(relPath, bytes);
    }
  }

  if (!corpusDirEscape) {
    for (const corpusAbs of listCorpusTraceFiles(corpusDir)) {
      let lstat: NodeFS.Stats;
      try {
        lstat = NodeFS.lstatSync(corpusAbs);
      } catch {
        continue;
      }
      const relPath = NodePath.relative(repoRoot, corpusAbs).replaceAll("\\", "/");
      if (!lstat.isFile()) {
        mismatches.push({
          path: relPath,
          expected: "regular_file",
          actual: null,
          reason: "non_regular_file",
        });
        continue;
      }
      const realCorpusAbs = NodeFS.realpathSync(corpusAbs);
      if (!isPathInside(realCorpusAbs, repoRoot)) {
        mismatches.push({
          path: relPath,
          expected: "repo_contained_corpus_file",
          actual: null,
          reason: "path_escape",
        });
        continue;
      }
      const canonicalRelPath = NodePath.relative(repoRoot, realCorpusAbs).replaceAll("\\", "/");
      if (!sealedSet.has(canonicalRelPath)) {
        mismatches.push({
          path: canonicalRelPath,
          expected: null,
          actual: computeFileSha256(realCorpusAbs),
          reason: "unsealed_corpus_file",
        });
      }
    }
  }

  return {
    result: {
      ok: mismatches.length === 0,
      manifestPath,
      manifestSha256,
      checkedFiles: entryKeys.length,
      mismatches,
    },
    verifiedFiles,
    canonicalRepoRoot: repoRoot,
    canonicalCorpusDir: corpusDir,
  };
}

export function verifyHoldoutIntegrity(options?: {
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
}): HoldoutIntegrityResult {
  return verifyHoldoutIntegrityWithBytes(options).result;
}

export interface VerifiedCorpusSnapshot {
  readonly integrity: HoldoutIntegrityResult;
  readonly repoRoot: string;
  readonly holdoutManifestSha256: string;
  readonly traces: ReadonlyArray<NukoReplayTraceV1>;
  readonly traceEntries: ReadonlyArray<{
    readonly filePath: string;
    readonly trace: NukoReplayTraceV1;
  }>;
}

const verifiedSnapshotRegistry = new WeakSet<VerifiedCorpusSnapshot>();

export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return value;
  }
  const obj = value as object;
  if (seen.has(obj)) {
    return value;
  }
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) {
      deepFreeze(item, seen);
    }
  } else {
    for (const key of Reflect.ownKeys(obj)) {
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc !== undefined && "value" in desc) {
        deepFreeze(desc.value, seen);
      }
    }
  }
  return Object.freeze(value);
}

export function isVerifiedCorpusSnapshot(value: unknown): value is VerifiedCorpusSnapshot {
  return (
    value !== null &&
    typeof value === "object" &&
    verifiedSnapshotRegistry.has(value as VerifiedCorpusSnapshot)
  );
}

export function tryLoadVerifiedCorpusSnapshot(options?: {
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
}):
  | { readonly ok: true; readonly snapshot: VerifiedCorpusSnapshot }
  | { readonly ok: false; readonly integrity: HoldoutIntegrityResult } {
  const { result, verifiedFiles, canonicalRepoRoot, canonicalCorpusDir } =
    verifyHoldoutIntegrityWithBytes(options);
  if (!result.ok) {
    return { ok: false, integrity: result };
  }

  const corpusRelPrefix = NodePath.relative(canonicalRepoRoot, canonicalCorpusDir).replaceAll(
    "\\",
    "/",
  );
  const rawEntries: Array<{ readonly filePath: string; readonly rawText: string }> = [];
  for (const [relPath, bytes] of [...verifiedFiles.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const inCorpus =
      corpusRelPrefix === ""
        ? !relPath.includes("/")
        : relPath.startsWith(`${corpusRelPrefix}/`) &&
          !relPath.slice(corpusRelPrefix.length + 1).includes("/");
    if (inCorpus && relPath.endsWith(".json") && !relPath.endsWith("/holdout.manifest.json")) {
      rawEntries.push({
        filePath: NodePath.join(canonicalRepoRoot, relPath),
        rawText: bytes.toString("utf8"),
      });
    }
  }

  const traceEntries = deepFreeze(parseAndValidateTraces(rawEntries));
  const traces = Object.freeze(traceEntries.map((entry) => entry.trace));
  const snapshot: VerifiedCorpusSnapshot = deepFreeze({
    integrity: result,
    repoRoot: canonicalRepoRoot,
    holdoutManifestSha256: result.manifestSha256,
    traces,
    traceEntries,
  });
  verifiedSnapshotRegistry.add(snapshot);
  return { ok: true, snapshot };
}

/**
 * Verifies the holdout manifest and returns ONE immutable verified corpus snapshot carrying
 * the verified traces parsed from in-memory bytes alongside `holdoutManifestSha256`.
 */
export function loadVerifiedCorpusSnapshot(options?: {
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
}): VerifiedCorpusSnapshot {
  const loaded = tryLoadVerifiedCorpusSnapshot(options);
  if (!loaded.ok) {
    throw new Error(
      `Holdout integrity verification failed: ${JSON.stringify(loaded.integrity.mismatches)}`,
    );
  }
  return loaded.snapshot;
}

/**
 * Verifies the holdout manifest and parses corpus replay traces directly from the verified
 * in-memory bytes read during SHA-256 verification (eliminating TOCTOU races and enforcing unique IDs).
 */
export function loadVerifiedCorpusTraces(options?: {
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
}): {
  readonly integrity: HoldoutIntegrityResult;
  readonly traces: ReadonlyArray<{ readonly filePath: string; readonly trace: NukoReplayTraceV1 }>;
} {
  const snapshot = loadVerifiedCorpusSnapshot(options);
  return {
    integrity: snapshot.integrity,
    traces: snapshot.traceEntries,
  };
}
