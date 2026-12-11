// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Standalone Nuko test tooling.
// Two disposable Nuko servers on this machine, linked with full access, with local stand-ins for
// Apple's push service and the memory server. Nothing here touches ~/.t3, ~/.nuko/userdata or a
// running Nuko; every process it starts is stopped by its process group.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import type { SupervisorEvent, SupervisorRequest } from "./supervisor.ts";

export const repo = NodePath.resolve(import.meta.dirname, "../../..");
const cli = NodePath.join(repo, "apps/server/src/bin.ts");
const RESERVED_PORTS = new Set([3773, 4773]);

export class AssertionFailure extends Error {
  readonly evidence: unknown;
  constructor(message: string, evidence?: unknown) {
    super(message);
    this.evidence = evidence;
  }
}

/** Resolves with the arguments of the next `event` on `target`. */
const once = (
  target: { once: (event: string, listener: (...args: Array<any>) => void) => unknown },
  event: string,
) => new Promise<Array<any>>((resolve) => target.once(event, (...args) => resolve(args)));

export const sleep = (ms: number) => NodeTimersPromises.setTimeout(ms);

export async function freePort(): Promise<number> {
  for (;;) {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as NodeNet.AddressInfo;
    server.close();
    await once(server, "close");
    if (!RESERVED_PORTS.has(port)) return port;
  }
}

const listeners: Array<NodeHttp.Server | NodeHttp2.Http2Server> = [];

export type Supervisor = Awaited<ReturnType<typeof startSupervisor>>;

/**
 * Starts the supervisor process that owns every server and CLI call of this run (see
 * supervisor.ts). Group ids never leave it; this side only asks it to start or stop things.
 */
export async function startSupervisor(options: {
  readonly deadlineMs: number;
  readonly removeOnStop: Array<string>;
}) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodePath.join(import.meta.dirname, "supervisor.ts")],
    // Its own group: a Ctrl-C in the terminal reaches the runner, which asks it to stop.
    { detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  let next = 0;
  const spawned = new Map<number, (event: SupervisorEvent) => void>();
  const exited = new Map<number, (code: number | null) => void>();
  let stopped: ((groups: Array<number>) => void) | undefined;
  child.on("message", (event: SupervisorEvent) => {
    if (event.type === "stopped") stopped?.(event.groups);
    else if (event.type === "exit") exited.get(event.id)?.(event.code);
    else spawned.get(event.id)?.(event);
  });
  const request = (message: SupervisorRequest) => {
    if (child.connected) child.send(message);
  };
  request({ type: "init", deadlineMs: options.deadlineMs, removeOnStop: options.removeOnStop });
  let stopping: Promise<Array<number>> | undefined;
  return {
    pid: child.pid,
    /** Starts `command` in its own group; output goes to `outputFile`. */
    spawn: async (input: {
      command: string;
      args: Array<string>;
      cwd: string;
      env: Record<string, string>;
      outputFile: string;
      timeoutMs?: number;
    }) => {
      const id = ++next;
      const exit = new Promise<number | null>((resolve) => exited.set(id, resolve));
      const event = await new Promise<SupervisorEvent>((resolve) => {
        spawned.set(id, resolve);
        request({ type: "spawn", id, ...input });
      });
      if (event.type !== "spawned")
        throw new Error(
          event.type === "failed" ? event.reason : "The supervisor did not start it.",
        );
      return { pid: event.pid, exit };
    },
    /** Signals one group the supervisor started; it ignores any other group. */
    signal: (pid: number, signal: NodeJS.Signals) => request({ type: "signal", pid, signal }),
    /** Ends every group the supervisor started, then the supervisor. Safe to call more than once. */
    stop: () => {
      stopping ??= new Promise<Array<number>>((resolve) => {
        stopped = resolve;
        child.once("exit", () => resolve([]));
        if (child.connected) request({ type: "stop" });
        else resolve([]);
      });
      return stopping;
    },
  };
}

/** Closes the stand-ins. */
export function closeListeners() {
  for (const listener of listeners) {
    if ("closeAllConnections" in listener) listener.closeAllConnections();
    listener.close();
  }
}

export interface Push {
  readonly at: string;
  readonly path: string;
  readonly pushType: unknown;
  readonly body: any;
}

/** A loopback HTTP/2 stand-in for APNs. It records each push and answers 200. */
export async function startApnsStandIn() {
  const pushes: Array<Push> = [];
  const server = NodeHttp2.createServer();
  listeners.push(server);
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => (body += chunk));
    stream.on("end", () => {
      let parsed: unknown = body;
      try {
        parsed = JSON.parse(body);
      } catch {}
      pushes.push({
        at: new Date().toISOString(),
        path: String(headers[":path"]),
        pushType: headers["apns-push-type"],
        body: parsed,
      });
      stream.respond({ ":status": 200, "apns-id": NodeCrypto.randomUUID() });
      stream.end();
    });
  });
  server.listen(await freePort(), "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, pushes };
}

export interface MemoryCall {
  readonly at: string;
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

/** A loopback stand-in for the Hindsight memory server. It records each call. */
export async function startMemoryStandIn() {
  const calls: Array<MemoryCall> = [];
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      calls.push({
        at: new Date().toISOString(),
        method: request.method ?? "",
        path: request.url ?? "",
        body: body.slice(0, 2000),
      });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ results: [], memories: [], success: true, items: [] }));
    });
  });
  listeners.push(server);
  server.listen(await freePort(), "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, calls };
}

/**
 * Loaded into the disposable servers only: APNs connections go to the stand-in, never to Apple.
 * The product dials Apple's fixed origin, so the redirect lives in this preload, not in Nuko.
 */
export function writeApnsPreload(file: string) {
  NodeFS.writeFileSync(
    file,
    `import http2 from "node:http2";
import { syncBuiltinESMExports } from "node:module";
const standIn = process.env.NUKO_ACCEPTANCE_APNS_STAND_IN;
const connect = http2.connect;
http2.connect = function (authority, ...rest) {
  const host = new URL(String(authority)).hostname;
  if (host.endsWith("push.apple.com")) {
    if (!standIn) throw new Error("Acceptance servers never reach Apple.");
    return connect.call(this, standIn, ...rest);
  }
  return connect.call(this, authority, ...rest);
};
syncBuiltinESMExports();
`,
  );
}

export interface ServerOptions {
  readonly name: string;
  readonly base: string;
  readonly label: string;
  readonly settings: unknown;
  readonly env: Record<string, string>;
  readonly supervisor: Supervisor;
}

export type Server = Awaited<ReturnType<typeof startServer>>;

export async function startServer(options: ServerOptions) {
  const { base } = options;
  NodeFS.mkdirSync(NodePath.join(base, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(base, "userdata", "settings.json"),
    JSON.stringify(options.settings, null, 2),
  );
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = { ...options.env, T3CODE_ENVIRONMENT_LABEL: options.label };
  const logFile = NodePath.join(base, "server.log");
  const server = await options.supervisor.spawn({
    command: process.execPath,
    args: [cli, "serve", "--base-dir", base, "--host", "127.0.0.1", "--port", String(port)].concat([
      "--no-browser",
      "--dev-url",
      origin,
    ]),
    cwd: repo,
    env,
    outputFile: logFile,
  });
  let serverExited = false;
  void server.exit.then(() => (serverExited = true));
  const descriptor = await waitFor(
    `${options.name} server on ${port}`,
    async () => {
      if (serverExited) throw new AssertionFailure(`${options.name} server exited`, logFile);
      const response = await fetch(`${origin}/.well-known/t3/environment`);
      return response.ok ? ((await response.json()) as { environmentId: string }) : undefined;
    },
    120_000,
  );
  let calls = 0;
  /** A server CLI call, started by the supervisor; its output is read back from a file. */
  const run = async (args: Array<string>, timeoutMs = 120_000) => {
    const outputFile = NodePath.join(base, `cli-${++calls}.out`);
    const call = await options.supervisor.spawn({
      command: process.execPath,
      args: [cli, ...args, "--base-dir", base],
      cwd: repo,
      env,
      outputFile,
      timeoutMs,
    });
    const status = await call.exit;
    const output = NodeFS.readFileSync(outputFile, "utf8");
    NodeFS.rmSync(outputFile, { force: true });
    return { status, output };
  };
  const issued = await run(["auth", "session", "issue", "--token-only"]);
  const token = issued.output.trim().split("\n").at(-1)?.trim() ?? "";
  if (!token) throw new AssertionFailure(`Could not issue a session on ${options.name}`, logFile);
  const { post, rpc, close } = await connect(origin, token);
  const query = <T = any>(sql: string, ...params: Array<NodeSqlite.SQLInputValue>): Array<T> => {
    const db = new NodeSqlite.DatabaseSync(NodePath.join(base, "userdata", "statev2.sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare(sql).all(...params) as Array<T>;
    } finally {
      db.close();
    }
  };
  return {
    name: options.name,
    base,
    origin,
    label: options.label,
    environmentId: descriptor.environmentId,
    logFile,
    pid: server.pid,
    post,
    rpc,
    run,
    query,
    close,
  };
}

const IPHONE_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/** Pairs a stand-in iPhone the way the app does, so the server will register it for push. */
export async function pairPhone(server: Server) {
  const { credential } = await server.post("/api/auth/pairing-token", {
    scopes: ["orchestration:read"],
  });
  const response = await fetch(`${server.origin}/oauth/token`, {
    method: "POST",
    headers: { "user-agent": IPHONE_AGENT },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: "orchestration:read",
    }),
  });
  if (!response.ok)
    throw new Error(`Phone pairing returned ${response.status}: ${await response.text()}`);
  const { access_token: token } = (await response.json()) as { access_token: string };
  return connect(server.origin, token, IPHONE_AGENT);
}

/** An authenticated HTTP and WebSocket RPC client for one session token. */
export async function connect(origin: string, token: string, userAgent?: string) {
  const post = async (path: string, body?: unknown) => {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        ...(userAgent ? { "user-agent": userAgent } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new Error(
        `${path} returned ${response.status}: ${(await response.text()).slice(0, 300)}`,
      );
    return response.json() as Promise<any>;
  };
  const { ticket } = await post("/api/auth/websocket-ticket/rpc");
  const socket = new WebSocket(
    `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
  );
  await Promise.race([
    new Promise((resolve) => socket.addEventListener("open", resolve, { once: true })),
    sleep(10_000).then(() => {
      throw new Error("WebSocket did not open");
    }),
  ]);
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    if (frame._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
  });
  let next = 0;
  const rpc = async (tag: string, payload: unknown): Promise<any> => {
    const id = String(++next);
    const { promise, resolve, reject } = Promise.withResolvers<any>();
    const onMessage = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame._tag !== "Exit" || String(frame.requestId) !== id) return;
      if (frame.exit._tag === "Success") resolve(frame.exit.value);
      else reject(new Error(`${tag}: ${JSON.stringify(frame.exit).slice(0, 600)}`));
    };
    socket.addEventListener("message", onMessage);
    const alarm = setTimeout(() => reject(new Error(`${tag} timed out`)), 60_000);
    socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    try {
      return await promise;
    } finally {
      clearTimeout(alarm);
      socket.removeEventListener("message", onMessage);
    }
  };
  return { post, rpc, close: () => socket.close() };
}

export async function waitFor<T>(
  what: string,
  condition: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs: number,
  intervalMs = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await condition();
      if (result) return result;
    } catch (error) {
      if (error instanceof AssertionFailure) throw error;
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new AssertionFailure(
    `Timed out waiting for ${what}`,
    last instanceof Error ? last.message : last,
  );
}

/** A small git repository a worker can read and change. */
export function makeProject(dir: string, files: Record<string, string>) {
  NodeFS.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files))
    NodeFS.writeFileSync(NodePath.join(dir, name), text);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git(
    "-c",
    "user.name=Nuko acceptance",
    "-c",
    "user.email=acceptance@invalid",
    "commit",
    "-qm",
    "fixture",
  );
}

/** A throwaway P-256 key, so the push service starts; Apple never sees it. */
export function writeApnsKey(file: string) {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  NodeFS.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
  });
}

/** Runs on `server` that have not ended. */
export const activeRuns = (server: Server) =>
  server.query<{ thread: string; run: string }>(
    `SELECT thread_id AS thread, run_id AS run FROM orchestration_v2_projection_runs
     WHERE completed_at IS NULL`,
  );

/**
 * Stops every active run on both servers, again and again, until two checks in a row find none:
 * a dispatch that lands after one sweep is caught by the next.
 */
export async function drainRuns(servers: ReadonlyArray<Server>, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let quietChecks = 0;
  while (Date.now() < deadline) {
    const active = servers.flatMap((server) =>
      [...new Set(activeRuns(server).map((run) => run.thread))].map((thread) => ({
        server,
        thread,
      })),
    );
    if (active.length === 0) {
      if (++quietChecks >= 2) return true;
    } else {
      quietChecks = 0;
      for (const { server, thread } of active)
        await server
          .rpc("orchestration.dispatchCommand", {
            type: "thread.stop",
            commandId: NodeCrypto.randomUUID(),
            threadId: thread,
            reason: "Acceptance scenario ended",
          })
          .catch(() => undefined);
    }
    await sleep(3_000);
  }
  return false;
}

/** Read-only system locations a worker command may read. Writes must stay in the run folder. */
const SYSTEM_READ_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/opt/homebrew",
  "/dev",
  "/etc",
  "/private/etc",
  "/System",
];

/** `path` with every existing part resolved through symlinks, so `..` and links cannot hide. */
export function resolveReal(path: string) {
  const absolute = NodePath.resolve(path);
  let existing = absolute;
  const rest: Array<string> = [];
  while (!NodeFS.existsSync(existing)) {
    const parent = NodePath.dirname(existing);
    if (parent === existing) break;
    rest.unshift(NodePath.basename(existing));
    existing = parent;
  }
  return NodePath.join(NodeFS.realpathSync(existing), ...rest);
}

const within = (path: string, root: string) =>
  path === root || path.startsWith(`${root}${NodePath.sep}`);

/** Path-like words in a shell command: anything with a slash, or starting with `~` or `.`. */
export const commandPaths = (command: string) =>
  [...command.matchAll(/(?:^|[\s"'=(<>])((?:~|\.{1,2}|[\w.@+-]*\/)[^\s"'`;|&)<>]*)/g)]
    .map((match) => match[1]!)
    .filter((word) => word.includes("/") || word.startsWith("~") || word.startsWith(".."));

/**
 * Commands and file changes on either server since `since` that reach outside `root`. Each path
 * is resolved against its thread's working directory and through symlinks. File changes must stay
 * inside `root`; commands may also read the system paths above. This reads the recorded turn
 * items, so it cannot see a path a command builds at run time.
 */
export function outsideFixture(servers: ReadonlyArray<Server>, since: string, root: string) {
  const home = process.env.HOME ?? "";
  const realRoot = resolveReal(root);
  const systemPaths = SYSTEM_READ_PATHS.filter((path) => NodeFS.existsSync(path)).map(resolveReal);
  const found: Array<{ server: string; thread: string; type: string; path: string; text: string }> =
    [];
  for (const server of servers) {
    const workspaces = new Map(
      server
        .query<{ thread: string; dir: string | null }>(
          `SELECT t.thread_id AS thread,
                  COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS dir
           FROM orchestration_v2_projection_threads t
           LEFT JOIN projection_projects p ON p.project_id = t.project_id`,
        )
        .map((row) => [row.thread, row.dir ?? root]),
    );
    for (const row of server.query<{ thread: string; type: string; p: string }>(
      `SELECT thread_id AS thread, type, payload_json AS p FROM orchestration_v2_projection_turn_items
       WHERE type IN ('command_execution', 'file_change') AND updated_at >= ?`,
      since,
    )) {
      const cwd = workspaces.get(row.thread) ?? root;
      const item = JSON.parse(row.p) as {
        input?: string;
        changes?: Array<{ path: string; oldPath?: string }>;
      };
      const writes = row.type === "file_change";
      const paths = writes
        ? (item.changes ?? []).flatMap((change) => [change.path, change.oldPath ?? ""])
        : commandPaths(String(item.input ?? ""));
      for (const raw of paths) {
        if (raw === "") continue;
        const expanded = raw.startsWith("~") ? `${home}${raw.slice(1)}` : raw;
        const real = resolveReal(NodePath.resolve(cwd, expanded));
        const allowed =
          within(real, realRoot) || (!writes && systemPaths.some((path) => within(real, path)));
        if (!allowed)
          found.push({
            server: server.name,
            thread: row.thread,
            type: row.type,
            path: raw,
            text: String(item.input ?? ""),
          });
      }
    }
  }
  return found;
}

/** Records the run folder's identity at creation, for `removeRunFolder`. */
const RUN_MARKER = ".nuko-run-identity";

export function folderIdentity(path: string) {
  const stat = NodeFS.lstatSync(path);
  if (!stat.isDirectory()) throw new Error(`The run folder is not a directory: ${path}`);
  const marker = NodeCrypto.randomBytes(32).toString("hex");
  NodeFS.writeFileSync(NodePath.join(path, RUN_MARKER), marker, { flag: "wx", mode: 0o600 });
  return { dev: stat.dev, ino: stat.ino, marker };
}

/**
 * Deletes the run folder only if no part of its path is a symlink and it is still the folder
 * created for this run (same device, inode and random marker).
 */
export function removeRunFolder(path: string, identity: ReturnType<typeof folderIdentity>) {
  const parts = NodePath.resolve(path).split(NodePath.sep).filter(Boolean);
  let current: string = NodePath.sep;
  for (const part of parts) {
    current = NodePath.join(current, part);
    if (NodeFS.lstatSync(current).isSymbolicLink())
      throw new Error(`Refusing to remove ${path}: ${current} is a symlink.`);
  }
  const now = NodeFS.lstatSync(path);
  const markerPath = NodePath.join(path, RUN_MARKER);
  const marker = NodeFS.lstatSync(markerPath, { throwIfNoEntry: false });
  if (
    !now.isDirectory() ||
    now.dev !== identity.dev ||
    now.ino !== identity.ino ||
    !marker?.isFile() ||
    marker.size !== identity.marker.length ||
    NodeFS.readFileSync(markerPath, "utf8") !== identity.marker
  )
    throw new Error(`Refusing to remove ${path}: it is not the folder this run created.`);
  NodeFS.rmSync(path, { recursive: true, force: false });
}
