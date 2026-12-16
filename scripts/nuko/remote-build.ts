// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error, effecttsgo/global-date -- Standalone maintenance entry points run before dependencies are installed.
// Builds Nuko on another machine (NUKO_BUILD_HOSTS) and installs the copy here after checking it,
// and regenerates catch-up merges there, so a machine that runs Bots never runs a build or an
// install. The build host side is remote-build.sh.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { manifestHash } from "./build-manifest.ts";
import {
  Skip,
  buildHostWaitFile,
  builtFiles,
  easternTime,
  json,
  maskSecrets,
} from "./maintenance.ts";

/** No build host could build for this machine, so it waits instead of building itself. */
export class NoBuildHost extends Error {}

type Spawned = NodeChildProcess.SpawnSyncReturns<string>;
/** How a build host is reached: SSH and rsync, or a stand-in in tests. */
export type BuildTransport = {
  /** Runs `script` with bash on `host`, with `args` as its arguments. */
  build: (host: string, script: string, args: readonly string[]) => Spawned;
  /** Makes `target` a copy of `source` on `host`, hard-linking files unchanged from `linkDest`. */
  copy: (host: string, source: string, target: string, linkDest: string | undefined) => Spawned;
};

const sshOptions = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=15",
  "-o",
  "ServerAliveInterval=30",
  "-o",
  "ServerAliveCountMax=4",
];
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
// A cold build takes minutes; a host that stalls longer gives way to the next one.
const spawnOptions = (input?: string) => ({
  ...(input === undefined ? {} : { input }),
  encoding: "utf8" as const,
  maxBuffer: 64 * 1024 * 1024,
  timeout: 30 * 60_000,
});

export const sshTransport: BuildTransport = {
  build: (host, script, args) =>
    NodeChildProcess.spawnSync(
      "ssh",
      [...sshOptions, host, `bash -s -- ${args.map(shellQuote).join(" ")}`],
      spawnOptions(script),
    ),
  copy: (host, source, target, linkDest) =>
    NodeChildProcess.spawnSync(
      "rsync",
      [
        "-a",
        "--delete",
        "--exclude=/.git",
        ...(linkDest === undefined ? [] : [`--link-dest=${linkDest}`]),
        "-e",
        ["ssh", ...sshOptions].join(" "),
        `${host}:${source}/`,
        `${target}/`,
      ],
      spawnOptions(),
    ),
};

/** runtime.sh, build-manifest.ts and remote-build.sh as one script for `bash -s`. */
export function remoteBuildScript(folder = import.meta.dirname) {
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(folder, file), "utf8");
  const manifest = read("build-manifest.ts");
  const end = "NUKO_BUILD_MANIFEST_END";
  if (manifest.split("\n").includes(end)) throw new Error(`build-manifest.ts holds ${end}.`);
  return [
    read("runtime.sh"),
    `manifest_source=$(cat <<'${end}'\n${manifest}\n${end}\n)`,
    read("remote-build.sh"),
  ].join("\n");
}

const lastLines = (text: string, count = 20) =>
  maskSecrets(text.trimEnd().split("\n").slice(-count).join("\n"));

/**
 * Fills `candidate`, a checkout of `commit`, with a build made on the first of `hosts` that can
 * make one, and checks the copy against the hash the host reported. This machine never builds:
 * when no host answers it throws NoBuildHost. Files unchanged from `active` become hard links to
 * it, so an update copies only what changed. Returns the host that built it.
 */
export function remoteBuild(options: {
  hosts: readonly string[];
  candidate: string;
  commit: string;
  origin: string;
  active: string | undefined;
  note: (message: string) => void;
  transport?: BuildTransport;
}) {
  const { hosts, candidate, commit, origin, active, note } = options;
  const transport = options.transport ?? sshTransport;
  const { engines } = json<{ engines: { node: string } }>(NodePath.join(candidate, "package.json"));
  if (!/^\d+\.\d+\.\d+$/.test(engines.node))
    throw new Error("The checkout must pin an exact Node version.");
  const platform = `${NodeOS.type()} ${NodeOS.machine()}`;
  const script = remoteBuildScript();
  const failed: string[] = [];
  const unavailable: string[] = [];
  for (const host of hosts) {
    note(`Asking ${host} for the build of ${commit}.`);
    const result = transport.build(host, script, [commit, origin, platform, engines.node]);
    if (result.stderr?.trim()) note(lastLines(result.stderr));
    const reason = (result.stderr ?? "").trim().split("\n").at(-1)?.trim() || "no output";
    // ssh exits 255 when it cannot connect; the script exits 3 when the host cannot build for us.
    if (result.error || result.status === 255 || result.status === 3) {
      unavailable.push(`${host} (${result.error ? result.error.message : maskSecrets(reason)})`);
      continue;
    }
    const built = /^nuko-build ([a-f0-9]{64}) (.+)$/m.exec(result.stdout ?? "");
    if (result.status !== 0 || !built) {
      failed.push(`${host} could not build it (${result.status ?? result.signal}).`);
      continue;
    }
    const [, hash, folder] = built as unknown as [string, string, string];
    // rsync's quick check can link a changed file that kept its size and time; a copy without
    // links settles it.
    const attempts = active === undefined ? [undefined] : [active, undefined];
    let copied: "ok" | "stopped" | "mismatch" = "mismatch";
    for (const linkDest of attempts) {
      note(`Copying the build from ${host}:${folder}${linkDest ? "" : " without links"}.`);
      // rsync changes an existing file in place, and a file left by an earlier attempt can be a
      // hard link into the running build; only Git's record of the checkout stays.
      for (const entry of NodeFS.readdirSync(candidate)) {
        if (entry !== ".git") NodeFS.rmSync(NodePath.join(candidate, entry), { recursive: true });
      }
      const copy = transport.copy(host, folder, candidate, linkDest);
      if (copy.status !== 0) {
        if (copy.stderr?.trim()) note(lastLines(copy.stderr));
        unavailable.push(`${host} (the copy stopped: ${copy.status ?? copy.signal})`);
        copied = "stopped";
        break;
      }
      note("Checking the copy against the build host's hash.");
      let info: unknown;
      try {
        info = json(NodePath.join(candidate, ".nuko-build", "info.json"));
      } catch {
        // Checked below with the rest of the copy.
      }
      if (
        typeof info === "object" &&
        info !== null &&
        "commit" in info &&
        info.commit === commit &&
        manifestHash(candidate) === hash &&
        builtFiles.every((file) => NodeFS.existsSync(NodePath.join(candidate, file)))
      ) {
        copied = "ok";
        break;
      }
    }
    if (copied === "stopped") continue;
    if (copied === "mismatch") {
      failed.push(`The build copied from ${host} does not match the hash it reported.`);
      continue;
    }
    note(`Installed files match ${host}'s build (manifest ${hash}).`);
    return host;
  }
  if (failed.length > 0) throw new Error(failed.concat(unavailable).join(" "));
  throw new NoBuildHost(`No build host could build Nuko: ${unavailable.join(", ")}.`);
}

/**
 * Regenerates a catch-up merge in `cwd` on the first of `hosts` that can: the build host applies
 * the change from `base` (a commit `origin` has) to HEAD, runs `commands` (Vite+ arguments) and
 * sends back what they changed, which goes into `cwd`'s index. This machine never installs or runs
 * them: when no host answers it throws NoBuildHost. Returns the host.
 */
export function remoteRegenerate(options: {
  hosts: readonly string[];
  cwd: string;
  base: string;
  origin: string;
  commands: ReadonlyArray<readonly string[]>;
  note: (message: string) => void;
  transport?: BuildTransport;
}) {
  const { hosts, cwd, base, origin, commands, note } = options;
  const transport = options.transport ?? sshTransport;
  const { engines } = json<{ engines: { node: string } }>(NodePath.join(cwd, "package.json"));
  if (!/^\d+\.\d+\.\d+$/.test(engines.node))
    throw new Error("The checkout must pin an exact Node version.");
  const git = (args: string[], input?: string | Buffer) =>
    NodeChildProcess.spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      ...(input === undefined ? {} : { input }),
    });
  // The agent's fixes after a failed check can still be unstaged.
  const staged = git(["add", "-A"]);
  if (staged.status !== 0) throw new Error(`git add: ${staged.stderr.trim()}`);
  // Bytes, not a string: a text file can hold bytes (NUL, invalid UTF-8) that decoding or bash
  // would change, and then the change no longer applies on the build host. It travels as base64.
  const diff = NodeChildProcess.spawnSync("git", ["diff", "--cached", "--binary", base, "--"], {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (diff.status !== 0) throw new Error(`git diff ${base}: ${diff.stderr.toString().trim()}`);
  const encoded = diff.stdout.toString("base64").replace(/.{76}/g, "$&\n");
  const end = `NUKO_PATCH_END_${NodeCrypto.randomBytes(8).toString("hex")}`;
  const script = [
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "runtime.sh"), "utf8"),
    // Exit 3 means the host cannot build for us, so a failed command exits 1.
    `regenerate_commands() {\n${commands.map((args) => `  nice -n 10 vp ${args.map(shellQuote).join(" ")} || exit 1`).join("\n")}\n}`,
    `patch_file=$(mktemp) || exit 3\nbase64 -d > "$patch_file" <<'${end}' || exit 3\n${encoded}\n${end}`,
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "remote-build.sh"), "utf8"),
  ].join("\n");
  const platform = `${NodeOS.type()} ${NodeOS.machine()}`;
  const failed: string[] = [];
  const unavailable: string[] = [];
  for (const host of hosts) {
    note(`Asking ${host} to regenerate the merge.`);
    const result = transport.build(host, script, [
      "regenerate",
      base,
      origin,
      platform,
      engines.node,
    ]);
    if (result.stderr?.trim()) note(lastLines(result.stderr));
    const reason = (result.stderr ?? "").trim().split("\n").at(-1)?.trim() || "no output";
    if (result.error || result.status === 255 || result.status === 3) {
      unavailable.push(`${host} (${result.error ? result.error.message : maskSecrets(reason)})`);
      continue;
    }
    const marker = "nuko-regenerated\n";
    const at = (result.stdout ?? "").indexOf(marker);
    if (result.status !== 0 || at === -1) {
      failed.push(`${host} could not regenerate it (${result.status ?? result.signal}).`);
      continue;
    }
    const regenerated = Buffer.from(result.stdout.slice(at + marker.length), "base64");
    if (regenerated.length > 0) {
      const applied = git(["apply", "--index", "--binary", "-"], regenerated);
      if (applied.status !== 0)
        throw new Error(`The change ${host} regenerated does not apply: ${applied.stderr.trim()}`);
    }
    note(`Applied what ${host} regenerated.`);
    return host;
  }
  if (failed.length > 0) throw new Error(failed.concat(unavailable).join(" "));
  throw new NoBuildHost(`No build host could regenerate the merge: ${unavailable.join(", ")}.`);
}

/** How long an update waits for a build host before it reports a failure. */
export const BUILD_HOST_PATIENCE_MS = 2 * 60 * 60_000;

/**
 * What a run does when no build host answered: skip, so the next 10-minute run asks again, until
 * the hosts have been away for BUILD_HOST_PATIENCE_MS; then fail, which sends the failure notice.
 * The outage starts when the first such run began asking (`asked`) and survives restarts in the
 * update folder.
 */
export function waitForBuildHost(root: string, error: NoBuildHost, asked: Date, now = new Date()) {
  const file = buildHostWaitFile(root);
  let since = Number.NaN;
  try {
    since = Date.parse(NodeFS.readFileSync(file, "utf8").trim());
  } catch {
    // No earlier run waited.
  }
  if (!Number.isFinite(since) || since > asked.getTime()) {
    since = asked.getTime();
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(file, `${asked.toISOString()}\n`, { mode: 0o600 });
  }
  if (now.getTime() - since < BUILD_HOST_PATIENCE_MS)
    return new Skip(`${error.message} This machine does not build Nuko; the next run asks again.`);
  return new Error(
    `${error.message} No build host has answered since ${easternTime(new Date(since))}. This machine does not build Nuko; it asks again when main changes, the next day, or on Update.`,
  );
}
