import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergePathEntries } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";
import type { NukoBotTools } from "./machineTools.ts";

/** A login shell costs up to its 5-second deadline, so one read serves every call for a while. */
const LOGIN_PATH_CACHE_MS = 5 * 60_000;

/** One read of the login PATH, and the tool inventory found on it, sharing one expiry. */
interface LoginPathSnapshot {
  readonly at: number;
  readonly path: string;
  tools?: NukoBotTools;
}

export const NukoLoginPathCache = Context.Reference<{ value?: LoginPathSnapshot }>(
  "t3/nuko/NukoLoginPathCache",
  { defaultValue: () => ({}) },
);

const directSpawner = NodeChildProcessSpawner.layer.pipe(Layer.provide(NodeServices.layer));

/**
 * The PATH a Bot's command and machine probe use: the person's login shell PATH first, then the
 * server's own, so a tool their shell finds (a launchd or systemd service reads no profile) is
 * found here too. A shell that cannot be read leaves the server's PATH.
 */
export const nukoLoginPathSnapshot = Effect.fn("Nuko.loginPath")(function* () {
  const cache = yield* NukoLoginPathCache;
  const now = yield* Clock.currentTimeMillis;
  if (cache.value !== undefined && now - cache.value.at < LOGIN_PATH_CACHE_MS) {
    return cache.value;
  }
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const read = readLoginShellVariables(["PATH"]);
  const shell = yield* Option.isSome(spawner)
    ? read.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value))
    : read.pipe(Effect.provide(directSpawner));
  const path = mergePathEntries(shell.PATH, environment.PATH, platform) ?? environment.PATH ?? "";
  cache.value = { at: now, path };
  return cache.value;
});

export const nukoLoginPath = () =>
  nukoLoginPathSnapshot().pipe(Effect.map((snapshot) => snapshot.path));
