// @effect-diagnostics nodeBuiltinImport:off - Descriptor-relative O_NOFOLLOW file probes and kernel fd path verification.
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
const DARWIN_PYTHON_CANDIDATES = [
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
  "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
] as const;

let cachedDarwinPython: string | undefined;

/**
 * Finds a real Python 3 binary on macOS without invoking `/usr/bin/python3` when Xcode Command
 * Line Tools are absent (which would trigger an interactive macOS install dialog). Only caches
 * hits (re-verified on use), never misses, so installing Python works without a server restart.
 */
const resolveDarwinPython3 = async (): Promise<string | null> => {
  const cached = cachedDarwinPython;
  if (cached !== undefined) {
    try {
      await NodeFSP.access(cached, NodeFS.constants.X_OK);
      return cached;
    } catch {
      if (cachedDarwinPython === cached) cachedDarwinPython = undefined;
    }
  }
  for (const candidate of DARWIN_PYTHON_CANDIDATES) {
    try {
      await NodeFSP.access(candidate, NodeFS.constants.X_OK);
      cachedDarwinPython = candidate;
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  const devDir = await new Promise<string | null>((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/xcode-select",
      ["-p"],
      { timeout: 2_000, maxBuffer: 4 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolve(null);
          return;
        }
        const trimmed = stdout.trim();
        resolve(trimmed === "" ? null : trimmed);
      },
    );
  });
  if (devDir !== null) {
    for (const candidate of [NodePath.join(devDir, "usr/bin/python3"), "/usr/bin/python3"]) {
      try {
        await NodeFSP.access(candidate, NodeFS.constants.X_OK);
        cachedDarwinPython = candidate;
        return candidate;
      } catch {
        // Try next candidate.
      }
    }
  }
  return null;
};

export const ensureFileProbeRuntime = Effect.fn("Nuko.ensureFileProbeRuntime")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") return;
  if (platform === "darwin") {
    const python = yield* Effect.promise(() => resolveDarwinPython3());
    if (python === null) {
      return yield* new FileProbeError({
        message:
          "File watches and waits on macOS require Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
      });
    }
    return;
  }
  return yield* new FileProbeError({
    message: `Descriptor-verified file probing is unsupported on ${platform}.`,
  });
});

export class FileProbeError extends Schema.TaggedError<FileProbeError>()("NukoFileProbeError", {
  message: Schema.String,
  refused: Schema.optional(Schema.Boolean),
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

const probeViaDarwinOpenAt = async (
  resolved: string,
  expanded: string,
  homes: ReadonlyArray<string>,
  extras: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<FileProbeResult> => {
  const python = await resolveDarwinPython3();
  if (python === null) {
    throw new Error(
      "File watches and waits on macOS require Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
    );
  }
  return await new Promise<FileProbeResult>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      python,
      ["-c", DARWIN_OPENAT_PROBE, resolved, String(FILE_PROBE_HASH_MAX_BYTES)],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let settled = false;
    let approved = false;
    let buffer = "";
    let stderr = "";
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("Descriptor-relative file probe timed out.")));
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      finish(() => reject(new Error(`Descriptor-relative file probe failed: ${error.message}`)));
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
        let parsed: {
          readonly stage?: string;
          readonly error?: string;
          readonly exists?: boolean;
          readonly fdPath?: string;
          readonly size?: number;
          readonly mtimeMs?: number;
          readonly sha256?: string | null;
        };
        try {
          parsed = JSON.parse(line) as typeof parsed;
        } catch {
          child.kill("SIGKILL");
          finish(() =>
            reject(new Error("Descriptor-relative file probe returned malformed output.")),
          );
          return;
        }
        if (parsed.error !== undefined) {
          child.stdin.end();
          finish(() => reject(new Error(parsed.error)));
          return;
        }
        if (parsed.exists === false) {
          child.stdin.end();
          finish(() =>
            resolve({ path: expanded, exists: false, size: null, mtimeMs: null, sha256: null }),
          );
          return;
        }
        if (parsed.stage === "opened") {
          if (typeof parsed.fdPath !== "string" || parsed.fdPath === "") {
            child.stdin.end("deny\n");
            finish(() => reject(new Error("Could not verify opened file descriptor path.")));
            return;
          }
          const fdReason = checkAgainstRoots(parsed.fdPath, homes, extras);
          if (fdReason !== undefined) {
            // Refuse BEFORE the helper reads a single byte from the descriptor.
            child.stdin.end("deny\n");
            finish(() => reject(new Error(`Refused path: ${fdReason}.`)));
            return;
          }
          approved = true;
          child.stdin.end("read\n");
          continue;
        }
        if (parsed.stage === "done" && approved) {
          finish(() =>
            resolve({
              path: expanded,
              exists: true,
              size: parsed.size ?? null,
              mtimeMs: parsed.mtimeMs ?? null,
              sha256: parsed.sha256 ?? null,
            }),
          );
          return;
        }
      }
    });

    child.on("close", (code) => {
      finish(() =>
        reject(
          new Error(
            `Descriptor-relative file probe exited unexpectedly (${code ?? "signal"})${
              stderr.trim() === "" ? "" : `: ${stderr.trim()}`
            }.`,
          ),
        ),
      );
    });
  });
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
