// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone maintenance tooling that runs with Node built-ins only, also on a build host.
// The manifest of a built checkout: every file's content and executable bit, and every symlink's
// target, outside .git and .nuko-build. A build host prints its hash; the machine that installs
// the build hashes its copy the same way and installs it only if the two agree.
//
//   node build-manifest.ts <dir>     prints the hash of <dir>'s manifest
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Paths at the checkout's root that belong to Git or to the build's records. */
const skipped = new Set([".git", ".nuko-build"]);

function hashFile(file: string, buffer: Buffer) {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(file, "r");
  try {
    for (;;) {
      const read = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
}

/** One JSON line per file and symlink, sorted by path. */
export function buildManifest(root: string) {
  const lines: string[] = [];
  const buffer = Buffer.allocUnsafe(1 << 20);
  const walk = (relative: string) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(root, relative), {
      withFileTypes: true,
    })) {
      if (relative === "" && skipped.has(entry.name)) continue;
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const full = NodePath.join(root, path);
      if (entry.isSymbolicLink()) {
        lines.push(JSON.stringify(["l", path, NodeFS.readlinkSync(full)]));
      } else if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile()) {
        const executable = (NodeFS.lstatSync(full).mode & 0o111) !== 0 ? "x" : "-";
        lines.push(JSON.stringify(["f", path, executable, hashFile(full, buffer)]));
      } else {
        throw new Error(`The build holds ${path}, which is not a file, folder or symlink.`);
      }
    }
  };
  walk("");
  // Code-unit order, the same on every machine.
  lines.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** The hash a build host reports and the installing machine checks. */
export const manifestHash = (dir: string) =>
  NodeCrypto.createHash("sha256").update(buildManifest(dir)).digest("hex");

if (import.meta.main) {
  const [dir] = process.argv.slice(2);
  if (!dir) throw new Error("Use: node build-manifest.ts <dir>");
  console.log(manifestHash(dir));
}
