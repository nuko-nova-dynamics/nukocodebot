import type * as Effect from "effect/Effect";

import type { InstaboxClientShape, InstaboxError } from "./instabox.ts";

/** A single-quoted shell word. */
export const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * `script` in a login shell. `instabox ssh <box> -- <command>` runs a non-login shell, which lacks
 * the box's Secrets: GH_TOKEN, and the git and gh credentials that use it, are set only by the
 * login profile (`/etc/profile.d/zz-instabox-secrets.sh`).
 */
export const loginShell = (script: string) => `bash -lc ${shellWord(script)}`;

/** What a command on the box printed, and how it exited. */
export interface BoxShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The one way Nuko runs a command on a box: over `instabox ssh`, in a login shell, so every
 * command has the box's credentials. The lint rule `t3code/no-raw-box-commands` reports any other
 * `instabox.ssh` or `instabox.exec` call under `apps/server/src/nuko`.
 */
export const runOnBox = (
  instabox: InstaboxClientShape,
  boxId: string,
  script: string,
  timeoutMs?: number,
): Effect.Effect<BoxShellResult, InstaboxError> =>
  instabox.ssh(boxId, loginShell(script), timeoutMs);
