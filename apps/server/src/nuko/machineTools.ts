// oxlint-disable effecttsgo/node-builtin-import -- Locates files, reads logind state, and asks two macOS helpers their read-only permission status.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { LINKED_COMMAND, linkedBotCallRefusal } from "./linkedCommandAuthorization.ts";
import { nukoLoginPathSnapshot } from "./loginPath.ts";

/** The executables looked for on each machine a Bot asks about. */
const NUKO_MACHINE_TOOLS = [
  "ardia",
  "agent-browser",
  "cua-driver",
  "peekaboo",
  "codex",
  "gh",
  "op",
  "vercel",
  "xcodebuild",
  "adb",
] as const;

const MacOSPermission = Schema.Literals(["granted", "missing", "unknown"]);
type MacOSPermissions = {
  readonly screenRecording: typeof MacOSPermission.Type;
  readonly accessibility: typeof MacOSPermission.Type;
};

export const NukoBotTools = Schema.Struct({
  os: Schema.String,
  use: Schema.optionalKey(Schema.String),
  desktopSession: Schema.Boolean,
  unseenDisplays: Schema.optionalKey(Schema.Array(Schema.String)),
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      instructions: Schema.optionalKey(Schema.String),
      macOSPermissions: Schema.optionalKey(
        Schema.Struct({
          screenRecording: MacOSPermission,
          accessibility: MacOSPermission,
        }).annotate({
          description:
            "What this macOS helper reports for itself, read without starting it or showing a dialog. missing: its screen capture or input fails here. unknown: it could not say without starting something.",
        }),
      ),
    }),
  ),
}).annotate({
  description:
    "Executables found on this machine, not proof of permission or readiness. desktopSession: a person is signed in at its screen (macOS: this user owns the console; Linux: an active local graphical login on a seat). unseenDisplays: displays this user owns that nobody is known to see, such as Xvfb; a browser runs there unseen. instructions: the tool's skill file here.",
});
export type NukoBotTools = typeof NukoBotTools.Type;

/** A login session as loginctl reports it. */
export interface NukoLoginSession {
  readonly type: string;
  readonly active: boolean;
  readonly seat: string;
  readonly remote: boolean;
  readonly display: string;
}

/** Where the probe looks for a desktop; tests give folders and sessions of their own. */
interface DesktopProbe {
  readonly console: string;
  readonly runtimeDirectory: string | undefined;
  readonly x11Directory: string;
  readonly sessions: (uid: number) => Promise<ReadonlyArray<NukoLoginSession>>;
}

const loginctl = (args: ReadonlyArray<string>) =>
  new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(
      "loginctl",
      args,
      { timeout: 2_000, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" } },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  });

/** `loginctl show-session` output: one block of Key=value lines per session. */
export const parseLoginSessions = (shown: string): ReadonlyArray<NukoLoginSession> =>
  shown
    .split(/\n\s*\n/u)
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const fields = new Map(
        block.split("\n").map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)] as const;
        }),
      );
      return {
        type: fields.get("Type") ?? "",
        active: fields.get("Active") === "yes",
        seat: fields.get("Seat") ?? "",
        remote: fields.get("Remote") !== "no",
        display: fields.get("Display") ?? "",
      };
    });

/** This user's sessions, read from logind; none when loginctl is missing or fails. */
const loginSessions = async (uid: number): Promise<ReadonlyArray<NukoLoginSession>> => {
  const ids = (await loginctl(["show-user", String(uid), "-p", "Sessions", "--value"]))
    ?.trim()
    .split(/\s+/u)
    .filter((id) => /^[A-Za-z0-9]+$/u.test(id));
  if (ids === undefined || ids.length === 0) return [];
  const shown = await loginctl([
    "show-session",
    ...ids,
    "-p",
    "Type",
    "-p",
    "Active",
    "-p",
    "Seat",
    "-p",
    "Remote",
    "-p",
    "Display",
  ]);
  return parseLoginSessions(shown ?? "");
};

export const NukoDesktopProbe = Context.Reference<DesktopProbe>("t3/nuko/NukoDesktopProbe", {
  defaultValue: () => ({
    console: "/dev/console",
    runtimeDirectory: undefined,
    x11Directory: "/tmp/.X11-unix",
    sessions: loginSessions,
  }),
});

const executableOn = async (path: string, name: string) => {
  for (const folder of path.split(":")) {
    if (!NodePath.isAbsolute(folder)) continue;
    const candidate = NodePath.join(folder, name);
    try {
      await NodeFSP.access(candidate, NodeFS.constants.X_OK);
      if ((await NodeFSP.stat(candidate)).isFile()) return candidate;
    } catch {
      // Not here; the next folder may have it.
    }
  }
  return undefined;
};

const readOutput = (file: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(
      file,
      args,
      { timeout: 5_000, maxBuffer: 256 * 1024, env },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  });

const readJson = async (file: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => {
  const output = await readOutput(file, args, env);
  try {
    return output === undefined ? undefined : (JSON.parse(output) as unknown);
  } catch {
    return undefined;
  }
};

const permission = (granted: unknown) =>
  granted === true ? "granted" : granted === false ? "missing" : "unknown";

const macOSPermissions = async (
  name: string,
  path: string,
  env: NodeJS.ProcessEnv,
): Promise<MacOSPermissions> => {
  if (name === "cua-driver") {
    const status = await readJson(path, ["call", "check_permissions", '{"prompt":false}'], env);
    const fields = (typeof status === "object" && status !== null ? status : {}) as {
      screen_recording?: unknown;
      accessibility?: unknown;
    };
    return {
      screenRecording: permission(fields.screen_recording),
      accessibility: permission(fields.accessibility),
    };
  }
  const status = await readJson(path, ["permissions", "status", "--json", "--no-remote"], env);
  const entries = (status as { data?: { permissions?: unknown } } | undefined)?.data?.permissions;
  const granted = (wanted: string) =>
    Array.isArray(entries)
      ? (entries as ReadonlyArray<{ name?: unknown; isGranted?: unknown } | null>).find(
          (entry) => entry?.name === wanted,
        )?.isGranted
      : undefined;
  return {
    screenRecording: permission(granted("Screen Recording")),
    accessibility: permission(granted("Accessibility")),
  };
};

const isFile = (path: string) =>
  NodeFSP.stat(path).then(
    (stat) => stat.isFile(),
    () => false,
  );

/** The names of the display sockets in `folder` that this user owns. */
const ownedSockets = async (folder: string, prefix: string, uid: number) => {
  const names = await NodeFSP.readdir(folder).catch(() => [] as Array<string>);
  const owned = await Promise.all(
    names
      .filter((name) => name.startsWith(prefix))
      .map(async (name) => {
        const stat = await NodeFSP.stat(NodePath.join(folder, name)).catch(() => undefined);
        return stat?.isSocket() === true && stat.uid === uid ? [name] : [];
      }),
  );
  return owned.flat().toSorted();
};

/**
 * Whether a person is at this machine's screen, and which displays nobody is known to see. On
 * Linux only logind's active local graphical seat session counts; an Xvfb display the same user
 * owns is unseen. Reads state only.
 */
const desktop = async (platform: NodeJS.Platform, probe: DesktopProbe) => {
  const uid = process.getuid?.();
  if (uid === undefined) return { desktopSession: false };
  if (platform === "darwin") {
    const stat = await NodeFSP.stat(probe.console).catch(() => undefined);
    return { desktopSession: stat?.uid === uid };
  }
  const seated = (await probe.sessions(uid)).filter(
    (session) =>
      (session.type === "x11" || session.type === "wayland") &&
      session.active &&
      session.seat !== "" &&
      !session.remote,
  );
  const seen = new Set(seated.map((session) => session.display).filter((name) => name !== ""));
  const x11 = (await ownedSockets(probe.x11Directory, "X", uid)).map((name) => `:${name.slice(1)}`);
  const wayland = seated.some((session) => session.type === "wayland")
    ? []
    : await ownedSockets(probe.runtimeDirectory ?? `/run/user/${uid}`, "wayland-", uid);
  const unseen = [...x11.filter((name) => !seen.has(name)), ...wayland];
  return {
    desktopSession: seated.length > 0,
    ...(unseen.length === 0 ? {} : { unseenDisplays: unseen }),
  };
};

const probeHere = Effect.fn("Nuko.probeMachineTools")(function* () {
  // One snapshot: the tools listed are the ones found on the PATH a command gets until it expires.
  const snapshot = yield* nukoLoginPathSnapshot();
  if (snapshot.tools !== undefined) return snapshot.tools;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const probe = yield* NukoDesktopProbe;
  const helperEnv = { ...(yield* HostProcess.Environment), PATH: snapshot.path };
  const tools = yield* Effect.promise(async (): Promise<NukoBotTools> => {
    // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- a fixed short list of tool names, each probed by this async function's file checks
    const found = await Promise.all(
      NUKO_MACHINE_TOOLS.map(async (name) => {
        const located = await executableOn(snapshot.path, name);
        if (located === undefined) return [];
        const skill = NodePath.join(home, ".claude", "skills", name, "SKILL.md");
        return [
          {
            name,
            path: located,
            ...((await isFile(skill)) ? { instructions: skill } : {}),
            ...(platform === "darwin" && (name === "cua-driver" || name === "peekaboo")
              ? { macOSPermissions: await macOSPermissions(name, located, helperEnv) }
              : {}),
          },
        ];
      }),
    );
    return { os: platform, ...(await desktop(platform, probe)), tools: found.flat() };
  });
  snapshot.tools = tools;
  return tools;
});

const BOT_TOOLS_USE =
  "Before you first use a tool that lists an instructions path, read that file. Prefer a macOS helper whose macOSPermissions are granted. Look at the result (a snapshot, or a screenshot with t3_bot_file_read) before you report it.";

/**
 * `botTools` for t3_environment_read: given to a Bot here, and to a Bot's call forwarded over a
 * link that may run its commands, so what it lists is what t3_bot_run can start.
 */
export const nukoEnvironmentBotTools = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const forBot =
    scope.thread === undefined
      ? linkedBotCallRefusal(scope, LINKED_COMMAND) === undefined
      : scope.thread.bot === true && scope.thread.subagent !== true;
  if (!forBot || (yield* HostProcess.Platform) === "win32") return {};
  return { botTools: { ...(yield* probeHere()), use: BOT_TOOLS_USE } };
});
