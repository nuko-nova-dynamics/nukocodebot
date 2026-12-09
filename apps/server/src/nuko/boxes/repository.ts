// @effect-diagnostics nodeBuiltinImport:off -- Reads the caller's checkout with git.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.callback<string | null>((resume) => {
    const child = NodeChildProcess.execFile(
      "git",
      ["-C", cwd, ...args],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => resume(Effect.succeed(error === null ? String(stdout).trim() : null)),
    );
    return Effect.sync(() => {
      if (child.exitCode === null) child.kill();
    });
  });

/**
 * The address a box clones from, or null when it is not a plain HTTPS repository URL. A box has no
 * SSH key: git there signs in to GitHub over HTTPS with the box's own credential (`gh auth
 * git-credential`), so an SSH remote becomes HTTPS, and credentials in the caller's remote (user
 * info, a token query) are dropped rather than written into the box's clone.
 */
export const httpsRemote = (remote: string) => {
  const trimmed = remote.trim();
  const scp = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/.exec(trimmed);
  let url: URL;
  try {
    url = new URL(scp === null ? trimmed : `https://${scp[1]}/${scp[2]}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !/^\/[A-Za-z0-9._~/-]+$/.test(url.pathname)) return null;
  return `https://${url.host}${url.pathname}`;
};

/** The branch of an upstream such as `origin/feature/x`, when it is on `origin`. */
export const originBranch = (upstream: string | null) =>
  upstream !== null && upstream.startsWith("origin/") && upstream.length > "origin/".length
    ? upstream.slice("origin/".length)
    : null;

/** The caller's checkout: its `origin` remote, and the branch it tracks there. */
export const readCheckout = Effect.fn("Nuko.boxReadCheckout")(function* (checkout: string) {
  const remote = yield* git(checkout, ["remote", "get-url", "origin"]);
  if (remote === null || remote === "") return null;
  const remoteUrl = httpsRemote(remote);
  if (remoteUrl === null) return null;
  const upstream = yield* git(checkout, [
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    "@{upstream}",
  ]);
  // Git decides what a branch name may be; the clone command quotes it either way.
  const branch = originBranch(upstream);
  const valid =
    branch !== null &&
    !branch.startsWith("-") &&
    (yield* git(checkout, ["check-ref-format", "--branch", branch])) !== null;
  return { remoteUrl, branch: valid ? branch : null };
});
