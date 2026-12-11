// oxlint-disable effecttsgo/node-builtin-import -- Resolves server secret and browser-profile roots dynamically.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { serverProtectedFolders } from "./refusedPaths.ts";

const realOrSelf = async (target: string): Promise<string> => {
  try {
    return await NodeFSP.realpath(target);
  } catch {
    return NodePath.resolve(target);
  }
};

const collectSymlinkTargets = async (
  directory: string,
  out: Set<string>,
  depth: number,
): Promise<void> => {
  let entries;
  try {
    entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = NodePath.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      out.add(child);
      out.add(await realOrSelf(child));
      if (depth > 0) {
        await collectSymlinkTargets(await realOrSelf(child), out, depth - 1);
      }
    } else if (depth > 0 && entry.isDirectory()) {
      await collectSymlinkTargets(child, out, depth - 1);
    }
  }
};

/**
 * Resolves server-owned secret and browser-session folders, including canonical targets of any
 * relocated (symlinked) `server-browser` profiles so File Read, Wait, Watch, and goal verification
 * checks refuse them even when symlinked onto another volume after server startup.
 */
export const resolveServerProtectedFolders = async (config: {
  readonly secretsDir?: unknown;
  readonly stateDir?: unknown;
}): Promise<ReadonlyArray<string>> => {
  const roots = new Set<string>();
  for (const folder of serverProtectedFolders(config)) {
    roots.add(folder);
    roots.add(await realOrSelf(folder));
  }
  if (typeof config.stateDir === "string" && config.stateDir !== "") {
    const browserRoot = NodePath.join(config.stateDir, "server-browser");
    const canonicalBrowser = await realOrSelf(browserRoot);
    roots.add(browserRoot);
    roots.add(canonicalBrowser);
    // Depth 2 covers server-browser/* (e.g. profiles), profiles/<profileId>, and profiles/<profileId>/Default.
    await collectSymlinkTargets(canonicalBrowser, roots, 2);
  }
  return [...roots];
};
