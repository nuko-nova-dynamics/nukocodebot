// oxlint-disable effecttsgo/node-builtin-import -- Descriptor-relative O_NOFOLLOW file probes and kernel fd path verification.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { refusedPathReason } from "./fileRead/refusedPaths.ts";

/** Files up to 1 MiB are content-hashed; larger files fingerprint by size + mtime without OOM. */
const FILE_PROBE_HASH_MAX_BYTES = 1024 * 1024;
const DARWIN_PROBE_TIMEOUT_MS = 5_000;
const DARWIN_STARTUP_TIMEOUT_MS = 1_500;
const DARWIN_FD_ATTEMPT_TIMEOUT_MS = 2_000;
const DARWIN_VERIFY_TIMEOUT_MS = 1_000;
const DARWIN_PYTHON_CANDIDATES = [
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
  "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
] as const;

interface DarwinPythonExclude {
  readonly paths?: ReadonlySet<string>;
  readonly identities?: ReadonlySet<string>;
}

const executableIdentityKey = (identity: { readonly dev: number; readonly ino: number }): string =>
  `${identity.dev}:${identity.ino}`;

let cachedDarwinPython:
  | { readonly path: string; readonly dev: number; readonly ino: number; readonly mtimeMs: number }
  | undefined;

const DARWIN_PYTHON_VERIFY_SCRIPT = `
import errno, fcntl, hashlib, json, os, stat, sys
fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
try:
    d2 = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
    try:
        fcntl.fcntl(d2, 50, bytes(1024))
        with os.scandir(d2) as it:
            for entry in it:
                os.lstat(entry.name, dir_fd=d2)
                break
    finally:
        os.close(d2)
finally:
    os.close(fd)
`;

const terminateChild = (child: NodeChildProcess.ChildProcess): void => {
  // Helpers spawn with `detached: true` (own process group), so killing `-pid` terminates both
  // the launcher and any descendant Python process even if the wrapper already exited.
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Process group already gone.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
};

const execFileBounded = async (
  file: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> => {
  if (signal?.aborted) return null;
  return await new Promise<string | null>((resolve) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let settled = false;
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    const child = NodeChildProcess.spawn(file, args, {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      timeoutSignal.removeEventListener("abort", onAbort);
      signal?.removeEventListener("abort", onAbort);
      terminateChild(child);
      resolve(value);
    };
    const onAbort = () => {
      finish(null);
    };
    child.stdout?.on("error", () => undefined);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > 4 * 1024) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (settled) return;
      finish(code === 0 ? Buffer.concat(chunks, totalBytes).toString("utf8") : null);
    });
    timeoutSignal.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

const statExecutableFile = async (
  candidate: string,
): Promise<{ readonly dev: number; readonly ino: number; readonly mtimeMs: number } | null> => {
  try {
    await NodeFSP.access(candidate, NodeFS.constants.X_OK);
    const st = await NodeFSP.stat(candidate);
    if (!st.isFile()) return null;
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
};

const isUsableDarwinPython = async (candidate: string, signal?: AbortSignal): Promise<boolean> =>
  (await execFileBounded(
    candidate,
    ["-I", "-c", DARWIN_PYTHON_VERIFY_SCRIPT],
    DARWIN_VERIFY_TIMEOUT_MS,
    signal,
  )) !== null;

const trySelectDarwinPython = async (
  candidate: string,
  exclude?: DarwinPythonExclude,
  signal?: AbortSignal,
): Promise<string | null> => {
  if (signal?.aborted) return null;
  if (exclude?.paths?.has(candidate)) return null;
  const identity = await statExecutableFile(candidate);
  if (identity === null) return null;
  if (exclude?.identities?.has(executableIdentityKey(identity))) return null;
  if (!(await isUsableDarwinPython(candidate, signal))) return null;
  cachedDarwinPython = { path: candidate, ...identity };
  return candidate;
};

/**
 * Finds a working Python 3 binary on macOS without invoking `/usr/bin/python3` when Xcode Command
 * Line Tools are absent (which would trigger an interactive macOS install dialog). Validates each
 * candidate in isolated mode (`-I`) including `F_GETPATH` and `os.scandir(fd)` support before
 * caching so incompatible Pythons or broken shims do not hide a working interpreter.
 */
const resolveDarwinPython3 = async (
  exclude?: DarwinPythonExclude,
  signal?: AbortSignal,
): Promise<string | null> => {
  if (signal?.aborted) return null;
  const cached = cachedDarwinPython;
  if (
    cached !== undefined &&
    !exclude?.paths?.has(cached.path) &&
    !exclude?.identities?.has(executableIdentityKey(cached))
  ) {
    const identity = await statExecutableFile(cached.path);
    if (
      identity !== null &&
      !exclude?.identities?.has(executableIdentityKey(identity)) &&
      identity.dev === cached.dev &&
      identity.ino === cached.ino &&
      identity.mtimeMs === cached.mtimeMs
    ) {
      return cached.path;
    }
    if (cachedDarwinPython === cached) cachedDarwinPython = undefined;
  }
  const pathCandidates = (process.env.PATH ?? "")
    .split(NodePath.delimiter)
    .filter((entry) => entry !== "")
    .map((entry) => NodePath.join(entry, "python3"))
    .filter((candidate) => NodePath.resolve(candidate) !== "/usr/bin/python3");
  for (const candidate of new Set([...DARWIN_PYTHON_CANDIDATES, ...pathCandidates])) {
    if (signal?.aborted) return null;
    const selected = await trySelectDarwinPython(candidate, exclude, signal);
    if (selected !== null) return selected;
  }
  const devDirRaw = await execFileBounded(
    "/usr/bin/xcode-select",
    ["-p"],
    DARWIN_VERIFY_TIMEOUT_MS,
    signal,
  );
  const devDir = devDirRaw === null ? null : devDirRaw.trim() || null;
  if (devDir !== null) {
    for (const candidate of [NodePath.join(devDir, "usr/bin/python3"), "/usr/bin/python3"]) {
      if (signal?.aborted) return null;
      const selected = await trySelectDarwinPython(candidate, exclude, signal);
      if (selected !== null) return selected;
    }
  }
  return null;
};

/**
 * Recovers after a chosen macOS Python fails mid-flight (e.g., a version-manager shim whose target
 * vanished or hung without changing the shim inode). Excludes the failed executable by both path
 * and `(dev, ino)` identity so symlink aliases cannot consume the retry, and reports
 * `missingPython` only when no usable interpreter remains.
 */
const recoverDarwinPython3 = async (
  failedPython: string,
  options?: { readonly assumeUnusable?: boolean; readonly signal?: AbortSignal },
): Promise<{ readonly alternate: string | null; readonly missingPython: boolean }> => {
  if (options?.signal?.aborted) {
    return { alternate: null, missingPython: false };
  }
  const excludedIdentities = new Set<string>();
  const currentIdentity = await statExecutableFile(failedPython);
  if (currentIdentity !== null) {
    excludedIdentities.add(executableIdentityKey(currentIdentity));
  }
  if (cachedDarwinPython?.path === failedPython) {
    excludedIdentities.add(executableIdentityKey(cachedDarwinPython));
  }
  const stillUsable =
    options?.assumeUnusable === true
      ? false
      : await isUsableDarwinPython(failedPython, options?.signal);
  if (!stillUsable && cachedDarwinPython?.path === failedPython) {
    cachedDarwinPython = undefined;
  }
  if (options?.signal?.aborted) {
    return { alternate: null, missingPython: false };
  }
  const alternate = await resolveDarwinPython3(
    {
      paths: new Set([failedPython]),
      identities: excludedIdentities,
    },
    options?.signal,
  );
  if (options?.signal?.aborted) {
    return { alternate: null, missingPython: false };
  }
  return { alternate, missingPython: !stillUsable && alternate === null };
};

export const ensureFileProbeRuntime = Effect.fn("Nuko.ensureFileProbeRuntime")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") return;
  if (platform === "darwin") {
    const probe = yield* Effect.promise((signal) => resolveDarwinPython3(undefined, signal)).pipe(
      Effect.map((python) => ({ python, timedOut: false })),
      Effect.timeoutOrElse({
        duration: `${DARWIN_PROBE_TIMEOUT_MS} millis`,
        orElse: () => Effect.succeed({ python: null, timedOut: true }),
      }),
    );
    if (probe.timedOut) {
      return yield* new FileProbeError({
        message:
          "Timed out while verifying Python 3 runtime for macOS descriptor-safe file checks.",
      });
    }
    if (probe.python === null) {
      return yield* new FileProbeError({
        message:
          "File watches and waits on macOS require Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
        unavailable: true,
      });
    }
    return;
  }
  return yield* new FileProbeError({
    message: `Descriptor-verified file probing is unsupported on ${platform}.`,
    unavailable: true,
  });
});

export class FileProbeError extends Schema.TaggedError<FileProbeError>()("NukoFileProbeError", {
  message: Schema.String,
  refused: Schema.optional(Schema.Boolean),
  unavailable: Schema.optional(Schema.Boolean),
}) {}

export interface FileProbeResult {
  readonly path: string;
  readonly exists: boolean;
  readonly size: number | null;
  readonly mtimeMs: number | null;
  readonly sha256: string | null;
}

const expandHomePath = (rawPath: string, home = NodeOS.homedir()): string | null => {
  const trimmed = rawPath.trim();
  if (trimmed === "") return null;
  if (trimmed === "~") return NodePath.resolve(home);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.resolve(home, trimmed.slice(2));
  }
  if (!NodePath.isAbsolute(trimmed)) return null;
  return NodePath.resolve(trimmed);
};

const safeRealpath = async (target: string): Promise<string> => {
  try {
    return await NodeFSP.realpath(target);
  } catch {
    return NodePath.resolve(target);
  }
};

const MAX_SYMLINK_DEPTH = 40;

/**
 * Resolves symlinks on `target` (including dangling symlinks whose target vanished) or on its
 * deepest existing ancestor joined with remaining tail segments, so missing symlink targets report
 * `exists: false` instead of `ELOOP` while still refusing targets inside credential folders.
 */
const resolveThroughAncestors = async (target: string, depth = 0): Promise<string> => {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error("Too many symbolic links while resolving path.");
  }
  const tail: string[] = [];
  let current = target;
  while (true) {
    try {
      const real = await NodeFSP.realpath(current);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        throw new Error("Symbolic link loop while resolving path.", { cause: error });
      }
      try {
        const st = await NodeFSP.lstat(current);
        if (st.isSymbolicLink()) {
          const linkTarget = await NodeFSP.readlink(current);
          const nextBase = NodePath.resolve(NodePath.dirname(current), linkTarget);
          const nextFull =
            tail.length === 0 ? nextBase : NodePath.join(nextBase, ...tail.reverse());
          return await resolveThroughAncestors(nextFull, depth + 1);
        }
      } catch {
        // `current` does not exist; walk up to its parent.
      }
      const parent = NodePath.dirname(current);
      if (parent === current) return target;
      tail.push(NodePath.basename(current));
      current = parent;
    }
  }
};

const checkAgainstRoots = (
  candidate: string,
  homes: ReadonlyArray<string>,
  extraFolders: ReadonlyArray<string>,
): string | undefined => {
  for (const home of homes) {
    const reason = refusedPathReason(candidate, home, extraFolders);
    if (reason !== undefined) return reason;
  }
  return undefined;
};

const buildProtectedRoots = async (
  rawHome: string,
  rawExtras: ReadonlyArray<string>,
): Promise<{
  readonly homes: ReadonlyArray<string>;
  readonly extras: ReadonlyArray<string>;
}> => {
  const canonicalHome = await safeRealpath(rawHome);
  const homes = canonicalHome === rawHome ? [rawHome] : [rawHome, canonicalHome];
  const extrasSet = new Set<string>();
  for (const folder of rawExtras) {
    if (folder === "") continue;
    extrasSet.add(folder);
    extrasSet.add(await safeRealpath(folder));
  }
  return { homes, extras: [...extrasSet] };
};

export const checkSafeFilePath = Effect.fn("Nuko.checkSafeFilePath")(function* (
  rawPath: string,
  options?: {
    readonly home?: string | undefined;
    readonly extraRefusedFolders?: ReadonlyArray<string> | undefined;
  },
) {
  const rawHome = options?.home ?? NodeOS.homedir();
  const rawExtras = options?.extraRefusedFolders ?? [];
  const expanded = expandHomePath(rawPath, rawHome);
  if (expanded === null) {
    return yield* new FileProbeError({
      message: "Path must be absolute or start with ~/.",
      refused: true,
    });
  }
  const { homes, extras } = yield* Effect.promise(() => buildProtectedRoots(rawHome, rawExtras));
  const directReason = checkAgainstRoots(expanded, homes, extras);
  if (directReason !== undefined) {
    return yield* new FileProbeError({
      message: `Refused path: ${directReason}.`,
      refused: true,
    });
  }
  const resolved = yield* Effect.tryPromise({
    try: () => resolveThroughAncestors(expanded),
    catch: (error) =>
      new FileProbeError({
        message: error instanceof Error ? error.message : String(error),
        refused: true,
      }),
  });
  const resolvedReason = checkAgainstRoots(resolved, homes, extras);
  if (resolvedReason !== undefined) {
    return yield* new FileProbeError({
      message: `Refused path: ${resolvedReason}.`,
      refused: true,
    });
  }
  return { expanded, resolved, homes, extras };
});

// Walks every path component from `/` using descriptor-relative `openat(..., O_NOFOLLOW)` so no
// parent-directory symlink swap can redirect the open, emits `F_GETPATH` to Node for protected-root
// verification BEFORE reading a single byte from `fd`, and hashes only after Node replies `read`.
const DARWIN_OPENAT_PROBE = `
import errno, fcntl, hashlib, json, os, stat, sys

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

target = sys.argv[1]
max_bytes = int(sys.argv[2])
parts = [p for p in target.split('/') if p]
if not target.startswith('/') or not parts:
    send({"error": "invalid target"})
    sys.exit(0)

dfd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
try:
    for part in parts[:-1]:
        try:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
        except OSError as e:
            if e.errno == errno.ENOENT:
                send({"exists": False})
                sys.exit(0)
            send({"error": str(e)})
            sys.exit(0)
        os.close(dfd)
        dfd = nxt

    leaf = parts[-1]
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
    try:
        fd = os.open(leaf, flags, dir_fd=dfd)
    except OSError as e:
        if e.errno == errno.ENOENT:
            send({"exists": False})
            sys.exit(0)
        send({"error": str(e)})
        sys.exit(0)
    try:
        # macOS F_GETPATH = 50 returns the kernel-canonical path of the opened descriptor (MAXPATHLEN = 1024).
        fd_path = fcntl.fcntl(fd, 50, b'\\x00' * 1024).split(b'\\x00', 1)[0].decode('utf-8', 'surrogateescape')
        send({"stage": "opened", "fdPath": fd_path})
        verdict = sys.stdin.readline().strip()
        if verdict != "read":
            sys.exit(0)
        st = os.fstat(fd)
        mtime_ms = int(st.st_mtime * 1000)
        if not stat.S_ISREG(st.st_mode):
            send({"stage": "done", "exists": True, "size": st.st_size, "mtimeMs": mtime_ms, "sha256": None})
            sys.exit(0)
        if st.st_size > max_bytes:
            fp = hashlib.sha256(f"large:{st.st_size}:{mtime_ms}".encode('utf-8')).hexdigest()
            send({"stage": "done", "exists": True, "size": st.st_size, "mtimeMs": mtime_ms, "sha256": fp})
            sys.exit(0)
        h = hashlib.sha256()
        total = 0
        while total < max_bytes:
            chunk = os.read(fd, min(65536, max_bytes - total))
            if not chunk:
                break
            h.update(chunk)
            total += len(chunk)
        send({"stage": "done", "exists": True, "size": total, "mtimeMs": mtime_ms, "sha256": h.hexdigest()})
    finally:
        os.close(fd)
finally:
    os.close(dfd)
`;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type DarwinOpenAtAttemptOutcome =
  | { readonly ok: true; readonly result: FileProbeResult }
  | {
      readonly ok: false;
      readonly error: Error;
      readonly launchFailed: boolean;
      readonly startupTimedOut?: boolean;
    };

const runDarwinOpenAtAttempt = async (
  python: string,
  resolved: string,
  expanded: string,
  homes: ReadonlyArray<string>,
  extras: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<DarwinOpenAtAttemptOutcome> =>
  await new Promise<DarwinOpenAtAttemptOutcome>((resolve) => {
    const child = NodeChildProcess.spawn(
      python,
      ["-I", "-c", DARWIN_OPENAT_PROBE, resolved, String(FILE_PROBE_HASH_MAX_BYTES)],
      { detached: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let settled = false;
    let approved = false;
    let receivedProtocolMessage = false;
    let buffer = "";
    let stderr = "";
    const startupSignal = AbortSignal.timeout(DARWIN_STARTUP_TIMEOUT_MS);
    const onAbort = () => {
      child.kill("SIGKILL");
      finish({
        ok: false,
        error: new Error("Descriptor-relative file probe timed out."),
        launchFailed: false,
      });
    };
    const onStartupTimeout = () => {
      if (receivedProtocolMessage || settled) return;
      child.kill("SIGKILL");
      finish({
        ok: false,
        error: new Error("Descriptor-relative file probe timed out before starting."),
        launchFailed: true,
        startupTimedOut: true,
      });
    };
    const finish = (outcome: DarwinOpenAtAttemptOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      startupSignal.removeEventListener("abort", onStartupTimeout);
      terminateChild(child);
      resolve(outcome);
    };
    child.stdin.on("error", (error) => {
      finish({
        ok: false,
        error: new Error(`Descriptor-relative file probe failed: ${error.message}`),
        launchFailed: !receivedProtocolMessage,
      });
    });
    child.stdout.on("error", () => undefined);
    child.stderr.on("error", () => undefined);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    startupSignal.addEventListener("abort", onStartupTimeout, { once: true });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      finish({
        ok: false,
        error: new Error(`Descriptor-relative file probe failed: ${error.message}`),
        launchFailed: true,
      });
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (line === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          child.kill("SIGKILL");
          finish({
            ok: false,
            error: new Error("Descriptor-relative file probe returned malformed output."),
            launchFailed: !receivedProtocolMessage,
          });
          return;
        }
        if (!isPlainRecord(parsed)) {
          child.kill("SIGKILL");
          finish({
            ok: false,
            error: new Error("Descriptor-relative file probe returned unexpected output."),
            launchFailed: !receivedProtocolMessage,
          });
          return;
        }
        const keys = Object.keys(parsed);
        if (!approved) {
          if (keys.length === 1 && typeof parsed.error === "string") {
            receivedProtocolMessage = true;
            child.stdin.end();
            finish({ ok: false, error: new Error(parsed.error), launchFailed: false });
            return;
          }
          if (keys.length === 1 && parsed.exists === false) {
            receivedProtocolMessage = true;
            child.stdin.end();
            finish({
              ok: true,
              result: { path: expanded, exists: false, size: null, mtimeMs: null, sha256: null },
            });
            return;
          }
          if (
            keys.length === 2 &&
            parsed.stage === "opened" &&
            typeof parsed.fdPath === "string" &&
            parsed.fdPath.startsWith("/") &&
            !parsed.fdPath.includes("\0")
          ) {
            receivedProtocolMessage = true;
            const fdReason = checkAgainstRoots(parsed.fdPath, homes, extras);
            if (fdReason !== undefined) {
              // Refuse BEFORE the helper reads a single byte from the descriptor.
              child.stdin.end("deny\n");
              finish({
                ok: false,
                error: new Error(`Refused path: ${fdReason}.`),
                launchFailed: false,
              });
              return;
            }
            approved = true;
            child.stdin.end("read\n");
            continue;
          }
        } else if (
          keys.length === 5 &&
          parsed.stage === "done" &&
          parsed.exists === true &&
          typeof parsed.size === "number" &&
          Number.isFinite(parsed.size) &&
          typeof parsed.mtimeMs === "number" &&
          Number.isFinite(parsed.mtimeMs) &&
          (parsed.sha256 === null || typeof parsed.sha256 === "string")
        ) {
          receivedProtocolMessage = true;
          finish({
            ok: true,
            result: {
              path: expanded,
              exists: true,
              size: parsed.size,
              mtimeMs: parsed.mtimeMs,
              sha256: parsed.sha256,
            },
          });
          return;
        }
        child.kill("SIGKILL");
        finish({
          ok: false,
          error: new Error("Descriptor-relative file probe returned unexpected output."),
          launchFailed: !receivedProtocolMessage,
        });
        return;
      }
    });

    child.on("close", (code) => {
      finish({
        ok: false,
        error: new Error(
          `Descriptor-relative file probe exited unexpectedly (${code ?? "signal"})${
            stderr.trim() === "" ? "" : `: ${stderr.trim()}`
          }.`,
        ),
        launchFailed: !receivedProtocolMessage,
      });
    });
  });

const probeViaDarwinOpenAt = async (
  resolved: string,
  expanded: string,
  homes: ReadonlyArray<string>,
  extras: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<FileProbeResult> => {
  const python = await resolveDarwinPython3(undefined, signal);
  if (signal.aborted) {
    throw new Error("Descriptor-relative file probe timed out.");
  }
  if (python === null) {
    throw new Error(
      "File watches and waits on macOS require Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
    );
  }
  const first = await runDarwinOpenAtAttempt(python, resolved, expanded, homes, extras, signal);
  if (first.ok) return first.result;
  if (!first.launchFailed || signal.aborted) throw first.error;
  const recovery = await recoverDarwinPython3(python, {
    assumeUnusable: first.startupTimedOut === true,
    signal,
  });
  if (signal.aborted) {
    throw new Error("Descriptor-relative file probe timed out.");
  }
  if (recovery.missingPython) {
    throw new Error(
      "File watches and waits on macOS require Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
    );
  }
  if (recovery.alternate !== null) {
    const second = await runDarwinOpenAtAttempt(
      recovery.alternate,
      resolved,
      expanded,
      homes,
      extras,
      signal,
    );
    if (second.ok) return second.result;
    throw second.error;
  }
  throw first.error;
};

const probeViaLinuxProcFd = async (
  resolved: string,
  expanded: string,
  homes: ReadonlyArray<string>,
  extras: ReadonlyArray<string>,
): Promise<FileProbeResult> => {
  const flags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NONBLOCK ?? 0) |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(resolved, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: expanded, exists: false, size: null, mtimeMs: null, sha256: null };
    }
    throw error;
  }
  try {
    // Kernel-authoritative path of the opened descriptor; fail closed if it cannot be verified.
    const fdPath = await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`);
    if (fdPath === "" || fdPath.endsWith(" (deleted)")) {
      throw new Error("Opened file descriptor path could not be verified.");
    }
    const fdReason = checkAgainstRoots(fdPath, homes, extras);
    if (fdReason !== undefined) {
      throw new Error(`Refused path: ${fdReason}.`);
    }
    const fhStats = await handle.stat();
    if (!fhStats.isFile()) {
      return {
        path: expanded,
        exists: true,
        size: fhStats.size,
        mtimeMs: Math.trunc(fhStats.mtimeMs),
        sha256: null,
      };
    }
    if (fhStats.size > FILE_PROBE_HASH_MAX_BYTES) {
      const fingerprint = NodeCrypto.createHash("sha256")
        .update(`large:${fhStats.size}:${Math.trunc(fhStats.mtimeMs)}`)
        .digest("hex");
      return {
        path: expanded,
        exists: true,
        size: fhStats.size,
        mtimeMs: Math.trunc(fhStats.mtimeMs),
        sha256: fingerprint,
      };
    }
    const buffer = Buffer.allocUnsafe(fhStats.size);
    let offset = 0;
    while (offset < fhStats.size) {
      const { bytesRead } = await handle.read(buffer, offset, fhStats.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const sha256 = NodeCrypto.createHash("sha256").update(buffer.subarray(0, offset)).digest("hex");
    return {
      path: expanded,
      exists: true,
      size: offset,
      mtimeMs: Math.trunc(fhStats.mtimeMs),
      sha256,
    };
  } finally {
    await handle.close();
  }
};

// macOS MAXPATHLEN is 1024; Apple's Python 3.9 rejects fcntl buffers over 1024 bytes.
const DARWIN_FD_PATH_SCRIPT = `
import fcntl, json, sys
try:
    raw = fcntl.fcntl(3, 50, bytes(1024))
    fd_path = raw.split(b"\\x00", 1)[0].decode("utf-8", "surrogateescape")
    sys.stdout.write(json.dumps({"fdPath": fd_path}))
except Exception:
    sys.exit(1)
`;

const DARWIN_FD_DIR_SCRIPT = `
import json, os, stat, sys
scan_cap = int(sys.argv[1])
offset = int(sys.argv[2])
page_size = int(sys.argv[3])
dir_fd = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=3)
try:
    names = []
    truncated = False
    with os.scandir(dir_fd) as it:
        for entry in it:
            if len(names) == scan_cap:
                truncated = True
                break
            names.append(entry.name)
    names.sort()
    entries = []
    for name in names[offset : offset + page_size]:
        try:
            st = os.lstat(name, dir_fd=dir_fd)
            mode = st.st_mode
            if stat.S_ISREG(mode):
                entries.append({"name": name, "kind": "file", "size": st.st_size})
            elif stat.S_ISDIR(mode):
                entries.append({"name": name, "kind": "folder"})
            elif stat.S_ISLNK(mode):
                entries.append({"name": name, "kind": "link"})
            else:
                entries.append({"name": name, "kind": "other"})
        except OSError:
            entries.append({"name": name, "kind": "other"})
finally:
    os.close(dir_fd)
sys.stdout.write(json.dumps({"entryCount": len(names), "truncated": truncated, "entries": entries}))
`;

const spawnDarwinFdPython = async (
  python: string,
  fd: number,
  script: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ readonly stdout: string | null; readonly timedOut: boolean }> => {
  if (signal?.aborted) return { stdout: null, timedOut: false };
  return await new Promise<{ readonly stdout: string | null; readonly timedOut: boolean }>(
    (resolve) => {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const child = NodeChildProcess.spawn(python, ["-I", "-c", script, ...args], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore", fd],
      });
      let stdout = "";
      let settled = false;
      const finish = (value: string | null, timedOut: boolean) => {
        if (settled) return;
        settled = true;
        timeoutSignal.removeEventListener("abort", onTimeout);
        signal?.removeEventListener("abort", onAbort);
        terminateChild(child);
        resolve({ stdout: value, timedOut });
      };
      const onTimeout = () => {
        child.kill("SIGKILL");
        finish(null, true);
      };
      const onAbort = () => {
        child.kill("SIGKILL");
        finish(null, false);
      };
      child.stdout?.on("error", () => undefined);
      timeoutSignal.addEventListener("abort", onTimeout, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (settled) return;
        stdout += chunk;
      });
      child.on("error", () => finish(null, false));
      child.on("close", (code) => {
        finish(code === 0 && stdout !== "" ? stdout : null, false);
      });
    },
  );
};

const parseDarwinFdPathOutput = (raw: string | null): string | null => {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return null;
    if (Object.keys(parsed).length !== 1 || typeof parsed.fdPath !== "string") return null;
    const fdPath = parsed.fdPath;
    if (!fdPath.startsWith("/") || fdPath.includes("\0")) return null;
    return fdPath;
  } catch {
    return null;
  }
};

const OpenedDirectoryEntrySchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["file", "folder", "link", "other"]),
  size: Schema.optional(Schema.Number),
});

const OpenedDirectoryPageSchema = Schema.Struct({
  entryCount: Schema.Number,
  truncated: Schema.Boolean,
  entries: Schema.Array(OpenedDirectoryEntrySchema),
});

const decodeOpenedDirectoryPageSync = Schema.decodeUnknownSync(
  Schema.fromJsonString(OpenedDirectoryPageSchema),
);

const parseDarwinOpenedDirectoryPage = (raw: string | null): OpenedDirectoryPage | null => {
  if (raw === null) return null;
  try {
    return decodeOpenedDirectoryPageSync(raw);
  } catch {
    return null;
  }
};

export type OpenedDirectoryEntry = typeof OpenedDirectoryEntrySchema.Type;
export type OpenedDirectoryPage = typeof OpenedDirectoryPageSchema.Type;

export type VerifyOpenedFdPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: "missing_python" | "unverifiable" };

const verifyDarwinFdPath = async (
  fd: number,
  signal: AbortSignal,
): Promise<VerifyOpenedFdPathResult> => {
  const python = await resolveDarwinPython3(undefined, signal);
  if (signal.aborted) return { ok: false, reason: "unverifiable" };
  if (python === null) return { ok: false, reason: "missing_python" };
  const first = await spawnDarwinFdPython(
    python,
    fd,
    DARWIN_FD_PATH_SCRIPT,
    [],
    DARWIN_FD_ATTEMPT_TIMEOUT_MS,
    signal,
  );
  const firstPath = parseDarwinFdPathOutput(first.stdout);
  if (firstPath !== null) return { ok: true, path: firstPath };
  if (signal.aborted) return { ok: false, reason: "unverifiable" };
  const recovery = await recoverDarwinPython3(python, {
    assumeUnusable: first.timedOut,
    signal,
  });
  if (signal.aborted) return { ok: false, reason: "unverifiable" };
  if (recovery.missingPython) return { ok: false, reason: "missing_python" };
  if (recovery.alternate !== null) {
    const second = await spawnDarwinFdPython(
      recovery.alternate,
      fd,
      DARWIN_FD_PATH_SCRIPT,
      [],
      DARWIN_FD_ATTEMPT_TIMEOUT_MS,
      signal,
    );
    const secondPath = parseDarwinFdPathOutput(second.stdout);
    if (secondPath !== null) return { ok: true, path: secondPath };
  }
  return { ok: false, reason: "unverifiable" };
};

type DarwinDirectoryReadOutcome =
  | { readonly ok: true; readonly page: OpenedDirectoryPage }
  | { readonly ok: false; readonly message: string; readonly unavailable?: boolean };

const readDarwinOpenedDirectoryPage = async (
  fd: number,
  scanCap: number,
  offset: number,
  pageSize: number,
  signal: AbortSignal,
): Promise<DarwinDirectoryReadOutcome> => {
  const python = await resolveDarwinPython3(undefined, signal);
  if (signal.aborted) {
    return { ok: false, message: "Could not read opened directory descriptor." };
  }
  if (python === null) {
    return {
      ok: false,
      message:
        "Reading folders on macOS requires Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
      unavailable: true,
    };
  }
  const args = [String(scanCap), String(offset), String(pageSize)];
  const first = await spawnDarwinFdPython(
    python,
    fd,
    DARWIN_FD_DIR_SCRIPT,
    args,
    DARWIN_FD_ATTEMPT_TIMEOUT_MS,
    signal,
  );
  const firstPage = parseDarwinOpenedDirectoryPage(first.stdout);
  if (firstPage !== null) return { ok: true, page: firstPage };
  if (signal.aborted) {
    return { ok: false, message: "Could not read opened directory descriptor." };
  }
  const recovery = await recoverDarwinPython3(python, {
    assumeUnusable: first.timedOut,
    signal,
  });
  if (signal.aborted) {
    return { ok: false, message: "Could not read opened directory descriptor." };
  }
  if (recovery.missingPython) {
    return {
      ok: false,
      message:
        "Reading folders on macOS requires Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
      unavailable: true,
    };
  }
  if (recovery.alternate !== null) {
    const second = await spawnDarwinFdPython(
      recovery.alternate,
      fd,
      DARWIN_FD_DIR_SCRIPT,
      args,
      DARWIN_FD_ATTEMPT_TIMEOUT_MS,
      signal,
    );
    const secondPage = parseDarwinOpenedDirectoryPage(second.stdout);
    if (secondPage !== null) return { ok: true, page: secondPage };
    if (second.stdout !== null) {
      return { ok: false, message: "Invalid directory descriptor listing." };
    }
  }
  if (first.stdout !== null) {
    return { ok: false, message: "Invalid directory descriptor listing." };
  }
  return { ok: false, message: "Could not read opened directory descriptor." };
};

/**
 * Returns the kernel-authoritative path of an already-opened file descriptor so callers can
 * verify protected roots after `open` (eliminating pre-open symlink/rename TOCTOU races).
 */
export const verifyOpenedFdPath = Effect.fn("Nuko.verifyOpenedFdPath")(function* (
  handle: NodeFSP.FileHandle,
  expectedRealPath: string,
) {
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") {
    const path = yield* Effect.tryPromise({
      try: async () => {
        const fdPath = await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`);
        return fdPath === "" || fdPath.endsWith(" (deleted)") ? null : fdPath;
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    return (
      path === null ? { ok: false, reason: "unverifiable" } : { ok: true, path }
    ) satisfies VerifyOpenedFdPathResult;
  }
  if (platform === "darwin") {
    return yield* Effect.promise((signal) => verifyDarwinFdPath(handle.fd, signal)).pipe(
      Effect.timeoutOrElse({
        duration: `${DARWIN_PROBE_TIMEOUT_MS} millis`,
        orElse: () =>
          Effect.succeed({
            ok: false,
            reason: "unverifiable",
          } satisfies VerifyOpenedFdPathResult),
      }),
    );
  }
  if (platform === "win32") {
    const path = yield* Effect.tryPromise({
      try: async () => {
        const currentReal = await NodeFSP.realpath(expectedRealPath);
        const [fdStat, pathStat] = await Promise.all([
          handle.stat({ bigint: true }),
          NodeFSP.lstat(currentReal, { bigint: true }),
        ]);
        return fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino ? currentReal : null;
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    return (
      path === null ? { ok: false, reason: "unverifiable" } : { ok: true, path }
    ) satisfies VerifyOpenedFdPathResult;
  }
  return { ok: false, reason: "unverifiable" } satisfies VerifyOpenedFdPathResult;
});

/**
 * Lists one page of an already-opened, path-verified directory descriptor without re-resolving
 * its pathname (Linux `/proc/self/fd/<fd>`, macOS `os.scandir(3)` + `lstat(..., dir_fd=3)`).
 */
export const readOpenedDirectoryPage = Effect.fn("Nuko.readOpenedDirectoryPage")(function* (
  fd: number,
  scanCap: number,
  offset: number,
  pageSize: number,
) {
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") {
    return yield* Effect.tryPromise({
      try: async (): Promise<OpenedDirectoryPage> => {
        const fdDirPath = `/proc/self/fd/${fd}`;
        const folder = await NodeFSP.opendir(fdDirPath);
        const rawEntries: Array<NodeFS.Dirent> = [];
        let truncated = false;
        try {
          for await (const entry of folder) {
            if (rawEntries.length === scanCap) {
              truncated = true;
              break;
            }
            rawEntries.push(entry);
          }
        } finally {
          await folder.close().catch(() => undefined);
        }
        const sorted = rawEntries.toSorted((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
        const page = sorted.slice(offset, offset + pageSize);
        // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one lstat per entry of a page capped at pageSize, through the directory fd this async function holds open
        const entries: Array<OpenedDirectoryEntry> = await Promise.all(
          page.map(async (entry): Promise<OpenedDirectoryEntry> => {
            if (entry.isFile()) {
              try {
                const stat = await NodeFSP.lstat(NodePath.join(fdDirPath, entry.name));
                return { name: entry.name, kind: "file", size: stat.size };
              } catch {
                return { name: entry.name, kind: "file" };
              }
            }
            return {
              name: entry.name,
              kind: entry.isDirectory() ? "folder" : entry.isSymbolicLink() ? "link" : "other",
            };
          }),
        );
        return { entryCount: sorted.length, truncated, entries };
      },
      catch: (error) =>
        new FileProbeError({
          message: `Could not read opened directory: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
  }
  if (platform === "darwin") {
    const outcome = yield* Effect.promise((signal) =>
      readDarwinOpenedDirectoryPage(fd, scanCap, offset, pageSize, signal),
    ).pipe(
      Effect.timeoutOrElse({
        duration: `${DARWIN_PROBE_TIMEOUT_MS} millis`,
        orElse: () =>
          Effect.succeed<DarwinDirectoryReadOutcome>({
            ok: false,
            message: "Could not read opened directory descriptor.",
          }),
      }),
    );
    if (!outcome.ok) {
      return yield* new FileProbeError({
        message: outcome.message,
        ...(outcome.unavailable === true ? { unavailable: true } : {}),
      });
    }
    return outcome.page;
  }
  return yield* new FileProbeError({
    message: `Descriptor-bound directory listing is unsupported on ${platform}.`,
    unavailable: true,
  });
});

export const probeSafeFile = Effect.fn("Nuko.probeSafeFile")(function* (
  rawPath: string,
  options?: {
    readonly home?: string | undefined;
    readonly extraRefusedFolders?: ReadonlyArray<string> | undefined;
  },
) {
  const { expanded, resolved, homes, extras } = yield* checkSafeFilePath(rawPath, options);
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: async (signal): Promise<FileProbeResult> => {
      if (platform === "linux") {
        return await probeViaLinuxProcFd(resolved, expanded, homes, extras);
      }
      if (platform === "darwin") {
        return await probeViaDarwinOpenAt(resolved, expanded, homes, extras, signal);
      }
      throw new Error(`Descriptor-verified file probing is unsupported on ${platform}.`);
    },
    catch: (error) =>
      new FileProbeError({
        message: `Could not inspect file: ${error instanceof Error ? error.message : String(error)}`,
      }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: `${DARWIN_PROBE_TIMEOUT_MS} millis`,
      orElse: () =>
        Effect.fail(new FileProbeError({ message: "Descriptor-relative file probe timed out." })),
    }),
  );
});
