// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off globalTimers:off globalFetch:off - Standalone Nuko test tooling.
// Two-build proof for the SQLite migration bridge: the updater installs the upstream catch-up
// build, the catch-up stops after some migration, and the updater rolls back to this (bridge)
// build. The bridge must start on that database and accept writes, and the catch-up must keep
// those writes, and find them by message search, when it starts again.
//
//   node scripts/nuko/acceptance/migrationBridgeProof.ts --catch-up /tmp/nuko-catchup-proof [--keep]
//
// Every server runs from source on a base dir under one temp root, with HOME pointed into that
// root. Every real provider is disabled; the one enabled provider is a local stub that exits at
// once, so no turn can reach a model. Messages are written with `defer_start`, which records the
// message and a preparing run without starting a provider turn. Only process groups this script
// started are signalled.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { minimalEnvironment } from "../providerSettings.ts";
import {
  connect,
  folderIdentity,
  freePort,
  removeRunFolder,
  repo as bridgeCheckout,
  sleep,
  waitFor,
} from "./harness.ts";

type LedgerRow = { readonly id: number; readonly name: string; readonly created_at?: string };

const NUKO_SUFFIX: ReadonlyArray<LedgerRow> = [
  { id: 127, name: "ManualContinuationLookup" },
  { id: 128, name: "DropUnusedNukoAuditTables" },
];
const UPSTREAM_SUFFIX: ReadonlyArray<LedgerRow> = [
  { id: 127, name: "ScheduledRunPromptIndex" },
  { id: 128, name: "RunRestartContinuationIndex" },
  { id: 129, name: "PendingSettleScripts" },
  { id: 130, name: "CleanMessageSearchIndex" },
  { id: 131, name: "WorkflowRunResultPreviews" },
];
const SHARED_THROUGH = 126;
const BOUNDARIES = ["released", 127, 128, 129, 130, 131] as const;
type Boundary = (typeof BOUNDARIES)[number];

/**
 * The servers refuse a message for a disabled provider, so the one enabled provider is a local
 * ACP command that exits at once: even if a turn started, nothing could reach a model.
 */
const MODEL_SELECTION = { instanceId: "proofStub", model: "proof-stub" };
const SETTINGS = {
  providerInstances: {
    proofStub: {
      driver: "acpRegistry",
      displayName: "Migration bridge proof stub",
      config: {
        source: "local",
        commandPath: process.execPath,
        commandArgs: ["--eval", "process.exit(1)"],
      },
    },
    codex: { driver: "codex", enabled: false },
    claudeAgent: { driver: "claudeAgent", enabled: false },
    antigravity: { driver: "antigravity", enabled: false },
    devReplay: { driver: "acpRegistry", enabled: false },
  },
};

const { values: flags } = NodeUtil.parseArgs({
  options: { "catch-up": { type: "string" }, keep: { type: "boolean", default: false } },
});
const catchUpCheckout = flags["catch-up"] && NodePath.resolve(flags["catch-up"]);
if (
  !catchUpCheckout ||
  !NodeFS.existsSync(NodePath.join(catchUpCheckout, "apps/server/src/bin.ts"))
)
  throw new Error("Pass --catch-up <checkout of the upstream catch-up build>.");

interface Build {
  readonly name: "bridge" | "catch-up";
  readonly checkout: string;
}
const bridge: Build = { name: "bridge", checkout: bridgeCheckout };
const catchUp: Build = { name: "catch-up", checkout: catchUpCheckout };
const cliOf = (build: Build) => NodePath.join(build.checkout, "apps/server/src/bin.ts");

const root = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-migration-bridge-")),
);
const identity = folderIdentity(root);
const fixtureHome = NodePath.join(root, "home");
NodeFS.mkdirSync(fixtureHome);
const env = {
  ...minimalEnvironment(process.env),
  HOME: fixtureHome,
  GIT_CONFIG_NOSYSTEM: "1",
  DO_NOT_TRACK: "1",
};

/** Process groups this script started and has not seen exit; the only groups it signals. */
const liveGroups = new Set<number>();
const killGroup = (pid: number, signal: NodeJS.Signals) => {
  if (!liveGroups.has(pid)) return;
  try {
    process.kill(-pid, signal);
  } catch {}
};
process.on("exit", () => {
  for (const pid of liveGroups) killGroup(pid, "SIGKILL");
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    for (const pid of liveGroups) killGroup(pid, "SIGKILL");
    process.exit(130);
  });

// A runner killed outright (SIGKILL) or crashed runs no handler above. This reaper, in its own
// group, sees the IPC channel close and ends every group the runner registered.
const REAPER = `
const NodeFS = require("node:fs");
const [root, keep] = process.argv.slice(1);
const groups = new Set();
process.on("message", (message) => {
  if (message.add) groups.add(message.add);
  if (message.remove) groups.delete(message.remove);
});
process.on("disconnect", () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  if (groups.size > 0 && keep !== "keep") NodeFS.rmSync(root, { recursive: true, force: true });
  process.exit(0);
});
`;
const reaper = NodeChildProcess.spawn(
  process.execPath,
  ["--eval", REAPER, root, flags.keep ? "keep" : "remove"],
  { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
);
reaper.unref();
reaper.channel?.unref();
const tellReaper = (message: { add?: number; remove?: number }) => {
  if (reaper.connected) reaper.send(message);
};

function spawnGroup(command: string, args: Array<string>, cwd: string, outputFile: string) {
  const output = NodeFS.openSync(outputFile, "a", 0o600);
  const child = NodeChildProcess.spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", output, output],
    detached: true,
  });
  NodeFS.closeSync(output);
  const pid = child.pid;
  if (pid === undefined) throw new Error(`Could not start ${command} ${args.join(" ")}`);
  liveGroups.add(pid);
  tellReaper({ add: pid });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => {
      // Members can outlive the leader; end them while the group id is still ours.
      killGroup(pid, "SIGKILL");
      liveGroups.delete(pid);
      tellReaper({ remove: pid });
      resolve({ code, signal });
    }),
  );
  return { pid, exit };
}

/** Runs a node script to completion in its own group and returns its output. */
async function runNode(args: Array<string>, cwd: string, outputFile: string, timeoutMs = 120_000) {
  const child = spawnGroup(process.execPath, args, cwd, outputFile);
  const timer = setTimeout(() => killGroup(child.pid, "SIGKILL"), timeoutMs);
  const { code, signal } = await child.exit;
  clearTimeout(timer);
  return { code, signal, output: NodeFS.readFileSync(outputFile, "utf8") };
}

const tail = (file: string, lines = 25) =>
  NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n")
    : "(no log)";

type Server = Awaited<ReturnType<typeof startServer>>;

async function startServer(build: Build, base: string, label: string) {
  NodeFS.mkdirSync(NodePath.join(base, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(base, "userdata", "settings.json"),
    JSON.stringify(SETTINGS, null, 2),
  );
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const logFile = NodePath.join(base, `${label}.log`);
  const server = spawnGroup(
    process.execPath,
    [
      cliOf(build),
      "serve",
      "--base-dir",
      base,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ].concat(["--no-browser"]),
    build.checkout,
    logFile,
  );
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  void server.exit.then((result) => (exited = result));
  const stop = async () => {
    if (exited) return { ...exited, forced: false };
    killGroup(server.pid, "SIGTERM");
    const forced = await Promise.race([
      server.exit.then(() => false),
      sleep(30_000).then(() => true),
    ]);
    if (forced) killGroup(server.pid, "SIGKILL");
    return { ...(await server.exit), forced };
  };
  try {
    await waitFor(
      `${build.name} server on ${port}`,
      async () => {
        if (exited) throw new Error(`${build.name} server exited (${JSON.stringify(exited)})`);
        const response = await fetch(`${origin}/.well-known/t3/environment`);
        return response.ok;
      },
      180_000,
      500,
    );
    const issued = await runNode(
      [cliOf(build), "auth", "session", "issue", "--token-only", "--base-dir", base],
      build.checkout,
      NodePath.join(base, `${label}-session.out`),
    );
    const token = issued.output.trim().split("\n").at(-1)?.trim() ?? "";
    if (issued.code !== 0 || !token) throw new Error(`auth session issue failed: ${issued.output}`);
    const client = await connect(origin, token);
    return {
      build,
      base,
      logFile,
      rpc: client.rpc,
      stop: async () => {
        client.close();
        return stop();
      },
    };
  } catch (error) {
    await stop();
    throw new Error(`${errorText(error)}\n--- ${label}.log ---\n${tail(logFile)}`, {
      cause: error,
    });
  }
}

const dispatch = (server: Server, command: Record<string, unknown>) =>
  server.rpc("orchestration.dispatchCommand", { commandId: NodeCrypto.randomUUID(), ...command });

interface Written {
  readonly threadId: string;
  readonly messageId: string;
  readonly token: string;
  readonly text: string;
}

/** A new thread with one user message, recorded without starting a provider turn. */
async function writeMessage(server: Server, projectId: string, label: string): Promise<Written> {
  const threadId = NodeCrypto.randomUUID();
  const messageId = NodeCrypto.randomUUID();
  const token = `mbp${label}${NodeCrypto.randomBytes(6).toString("hex")}`;
  await dispatch(server, {
    type: "thread.create",
    threadId,
    projectId,
    title: `Migration bridge proof ${label}`,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const text = `Proof message ${token} written by the ${server.build.name} build.`;
  await dispatch(server, {
    type: "message.dispatch",
    threadId,
    messageId,
    text,
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  return { threadId, messageId, token, text };
}

/** The message as the server's thread read path returns it, or undefined. */
async function readMessage(server: Server, written: Written) {
  const projection = await server.rpc("orchestration.getThreadProjection", {
    threadId: written.threadId,
  });
  const messages: Array<{ id: string; text?: string }> = projection?.messages ?? [];
  // The whole body, so a truncated or rewritten message does not pass on its token alone.
  return messages.find(
    (message) => message.id === written.messageId && message.text === written.text,
  );
}

/** Whether the server's message search finds the message by its token. */
async function searchFinds(server: Server, written: Written) {
  const result = await server.rpc("orchestration.searchThreads", {
    query: written.token,
    limit: 20,
  });
  const matches: Array<{ threadId: string; messageId?: string; source: string }> =
    result?.matches ?? [];
  return matches.some(
    (match) =>
      match.threadId === written.threadId &&
      match.source === "user" &&
      (match.messageId === undefined || match.messageId === written.messageId),
  );
}

const dbFile = (base: string) => NodePath.join(base, "userdata", "statev2.sqlite");

function readLedger(base: string): Array<LedgerRow> {
  const db = new NodeSqlite.DatabaseSync(dbFile(base), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT migration_id AS id, name, created_at FROM effect_sql_migrations ORDER BY migration_id",
      )
      .all() as Array<LedgerRow>;
  } finally {
    db.close();
  }
}

const formatLater = (ledger: ReadonlyArray<LedgerRow>) =>
  ledger
    .filter((row) => row.id > SHARED_THROUGH)
    .map((row) => `${row.id}_${row.name}`)
    .join(", ") || "(nothing after 126)";

/** Undefined when `ledger` is the seed's shared 1..126 followed exactly by `later`. */
function ledgerMismatch(
  ledger: ReadonlyArray<LedgerRow>,
  shared: ReadonlyArray<LedgerRow>,
  later: ReadonlyArray<LedgerRow>,
) {
  const expected = [...shared, ...later];
  const same =
    ledger.length === expected.length &&
    ledger.every(
      (row, index) => row.id === expected[index]!.id && row.name === expected[index]!.name,
    );
  return same
    ? undefined
    : `expected 1..126 + [${formatLater(later) === "(nothing after 126)" ? "" : formatLater(later)}], found ${ledger.length} rows ending ${formatLater(ledger)}`;
}

const MIGRATE_SCRIPT = `
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
const { runMigrations } = await import(process.cwd() + "/src/persistence/Migrations.ts");
const [file, through] = [process.argv[1], Number(process.argv[2])];
const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The pragmas the server sets before it migrates.
  yield* sql\`PRAGMA busy_timeout = 5000;\`;
  yield* sql\`PRAGMA foreign_keys = ON;\`;
  yield* sql\`PRAGMA journal_mode = WAL;\`;
  yield* sql\`PRAGMA synchronous = NORMAL;\`;
  return yield* runMigrations({ toMigrationInclusive: through });
});
const executed = await Effect.runPromise(
  program.pipe(Effect.provide(NodeSqliteClient.layer({ filename: file }))),
);
console.log("MIGRATED " + JSON.stringify(executed.map(([id, name]) => id + "_" + name)));
`;

/** Runs the catch-up build's own migrator on `base` up to `through`, from its apps/server. */
async function migrateWithCatchUp(base: string, through: number) {
  const result = await runNode(
    ["--input-type=module", "--eval", MIGRATE_SCRIPT, dbFile(base), String(through)],
    NodePath.join(catchUp.checkout, "apps/server"),
    NodePath.join(base, `catch-up-migrate-${through}.log`),
  );
  if (result.code !== 0)
    throw new Error(
      `catch-up migrator exited ${result.code ?? result.signal}:\n${result.output.slice(-3000)}`,
    );
  return /MIGRATED (.*)/.exec(result.output)?.[1] ?? "[]";
}

type StepName =
  | "migrated"
  | "bridgeStarted"
  | "ledgerUnchanged"
  | "messageWritten"
  | "catchUpStarted"
  | "messageSurvived"
  | "messageSearchable";
const STEP_COLUMNS: ReadonlyArray<[StepName, string]> = [
  ["migrated", "catch-up migrated"],
  ["bridgeStarted", "bridge started"],
  ["ledgerUnchanged", "ledger unchanged by bridge"],
  ["messageWritten", "message written"],
  ["catchUpStarted", "catch-up started"],
  ["messageSurvived", "message survived"],
  ["messageSearchable", "message searchable"],
];
interface Step {
  readonly status: "pass" | "FAIL" | "note" | "skip";
  readonly reason: string;
}
type Row = { boundary: string } & Partial<Record<StepName, Step>>;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function seedHome(seedBase: string) {
  const server = await startServer(bridge, seedBase, "seed-bridge");
  try {
    const project = NodePath.join(root, "project");
    NodeFS.mkdirSync(project, { recursive: true });
    const added = await runNode(
      [
        cliOf(bridge),
        "project",
        "add",
        project,
        "--title",
        "Migration bridge proof",
        "--base-dir",
        seedBase,
      ],
      bridge.checkout,
      NodePath.join(seedBase, "project-add.out"),
    );
    if (added.code !== 0) throw new Error(`project add failed: ${added.output}`);
    const db = new NodeSqlite.DatabaseSync(dbFile(seedBase), { readOnly: true });
    const projectId = (
      db.prepare("SELECT project_id FROM projection_projects LIMIT 1").get() as {
        project_id: string;
      }
    ).project_id;
    db.close();
    const seed = await writeMessage(server, projectId, "seed");
    if (
      !(await waitFor("seed message on the bridge", () => readMessage(server, seed), 20_000, 250))
    )
      throw new Error("The bridge did not return the seed message.");
    return { projectId, seed };
  } finally {
    const stopped = await server.stop();
    if (stopped.forced) console.warn("The seed bridge server needed SIGKILL to stop.");
  }
}

async function proveBoundary(
  boundary: Boundary,
  seedBase: string,
  shared: ReadonlyArray<LedgerRow>,
  projectId: string,
  seed: Written,
): Promise<Row> {
  const row: Row = { boundary: String(boundary) };
  const base = NodePath.join(root, `boundary-${boundary}`);
  NodeFS.cpSync(seedBase, base, {
    recursive: true,
    filter: (source) => !/\.(log|out)$/.test(source),
  });
  const through = boundary === "released" ? SHARED_THROUGH : boundary;
  const upstreamThrough = UPSTREAM_SUFFIX.filter((entry) => entry.id <= through);

  // b. The catch-up's own migrator, up to the boundary.
  try {
    const executed = await migrateWithCatchUp(base, through);
    const mismatch = ledgerMismatch(readLedger(base), shared, upstreamThrough);
    row.migrated = mismatch
      ? { status: "FAIL", reason: mismatch }
      : {
          status: "pass",
          reason: `ran ${executed === "[]" ? "nothing" : executed}; ledger ${formatLater(readLedger(base))}`,
        };
  } catch (error) {
    row.migrated = { status: "FAIL", reason: errorText(error) };
  }
  if (row.migrated.status === "FAIL") return row;
  const before = readLedger(base);

  // c, d. The real bridge server on it, then a write through its RPC.
  let written: Written | undefined;
  let server: Server | undefined;
  try {
    server = await startServer(bridge, base, "bridge");
    row.bridgeStarted = { status: "pass", reason: "ready and accepted an authenticated socket" };
  } catch (error) {
    row.bridgeStarted = { status: "FAIL", reason: errorText(error) };
    return row;
  }
  try {
    written = await writeMessage(server, projectId, String(boundary));
    const message = written;
    await waitFor("message on the bridge", () => readMessage(server!, message), 20_000, 250);
    const found = await searchFinds(server, message).catch(() => false);
    row.messageWritten = {
      status: "pass",
      reason: `thread ${message.threadId}; bridge getThreadProjection returned it; bridge searchThreads ${found ? "found" : "did not find"} it`,
    };
  } catch (error) {
    row.messageWritten = { status: "FAIL", reason: errorText(error) };
  }
  const stopped = await server.stop();
  const after = readLedger(base);
  if (boundary === "released") {
    const mismatch = ledgerMismatch(after, shared, NUKO_SUFFIX);
    row.ledgerUnchanged = mismatch
      ? { status: "FAIL", reason: `released: ${mismatch}` }
      : {
          status: "note",
          reason: `released: the bridge re-recorded ${formatLater(after)} (its normal path)`,
        };
  } else {
    // Every row as it was, created_at included: a row deleted and re-recorded is a change.
    const key = (entry: LedgerRow) => `${entry.id}:${entry.name}:${entry.created_at ?? ""}`;
    const unchanged =
      after.length === before.length &&
      after.every((entry, index) => key(entry) === key(before[index]!));
    row.ledgerUnchanged = unchanged
      ? { status: "pass", reason: `still ${formatLater(after)}, created_at unchanged` }
      : {
          status: "FAIL",
          reason: `before ${formatLater(before)}, after ${formatLater(after)} (rows or created_at differ)`,
        };
  }
  if (stopped.forced)
    row.bridgeStarted = {
      ...row.bridgeStarted,
      reason: `${row.bridgeStarted.reason}; needed SIGKILL to stop`,
    };
  if (!written || row.messageWritten?.status !== "pass") return row;

  // e. The catch-up server on the same base dir.
  let catchUpServer: Server;
  try {
    catchUpServer = await startServer(catchUp, base, "catch-up");
  } catch (error) {
    row.catchUpStarted = { status: "FAIL", reason: errorText(error) };
    return row;
  }
  try {
    const mismatch = ledgerMismatch(readLedger(base), shared, UPSTREAM_SUFFIX);
    row.catchUpStarted = mismatch
      ? { status: "FAIL", reason: `started, but ${mismatch}` }
      : { status: "pass", reason: `ledger ${formatLater(readLedger(base))}` };
    const missing: Array<string> = [];
    for (const [name, message] of [
      ["seed", seed],
      [String(boundary), written],
    ] as const)
      if (!(await readMessage(catchUpServer, message).catch(() => undefined))) missing.push(name);
    row.messageSurvived = missing.length
      ? { status: "FAIL", reason: `catch-up read path is missing: ${missing.join(", ")}` }
      : { status: "pass", reason: "seed and boundary messages returned by getThreadProjection" };
    const unfound: Array<string> = [];
    for (const [name, message] of [
      ["seed", seed],
      [String(boundary), written],
    ] as const)
      if (!(await searchFinds(catchUpServer, message).catch(() => false))) unfound.push(name);
    row.messageSearchable = unfound.length
      ? { status: "FAIL", reason: `searchThreads does not find: ${unfound.join(", ")}` }
      : { status: "pass", reason: "searchThreads found seed and boundary messages" };
  } catch (error) {
    row.messageSurvived ??= { status: "FAIL", reason: errorText(error) };
  } finally {
    const result = await catchUpServer.stop();
    if (result.forced && row.catchUpStarted)
      row.catchUpStarted = {
        ...row.catchUpStarted,
        reason: `${row.catchUpStarted.reason}; needed SIGKILL to stop`,
      };
  }
  return row;
}

function printTable(rows: ReadonlyArray<Row>) {
  const header = ["boundary", ...STEP_COLUMNS.map(([, title]) => title)];
  const cells = rows.map((row) => [
    row.boundary,
    ...STEP_COLUMNS.map(([key]) => row[key]?.status ?? "skip"),
  ]);
  const widths = header.map((title, index) =>
    Math.max(title.length, ...cells.map((line) => line[index]!.length)),
  );
  const line = (values: ReadonlyArray<string>) =>
    `| ${values.map((value, index) => value.padEnd(widths[index]!)).join(" | ")} |`;
  console.log(line(header));
  console.log(`|${widths.map((width) => "-".repeat(width + 2)).join("|")}|`);
  for (const values of cells) console.log(line(values));
  console.log("");
  for (const row of rows)
    for (const [key, title] of STEP_COLUMNS) {
      const step = row[key];
      if (step) console.log(`${row.boundary} / ${title}: ${step.status} - ${step.reason}`);
    }
}

async function main() {
  console.log(`Run folder: ${root}`);
  console.log(`Bridge: ${bridge.checkout}\nCatch-up: ${catchUp.checkout}\n`);
  const seedBase = NodePath.join(root, "seed");
  const { projectId, seed } = await seedHome(seedBase);
  const seedLedger = readLedger(seedBase);
  const shared = seedLedger.filter((row) => row.id <= SHARED_THROUGH);
  const contiguous =
    shared.length === SHARED_THROUGH && shared.every((row, index) => row.id === index + 1);
  const seedMismatch = contiguous
    ? ledgerMismatch(seedLedger, shared, NUKO_SUFFIX)
    : "ids 1..126 are not contiguous";
  if (seedMismatch) throw new Error(`Seed ledger is not the bridge's: ${seedMismatch}`);
  console.log(
    `Seed: thread ${seed.threadId}, token ${seed.token}, ledger ${formatLater(seedLedger)}\n`,
  );
  const rows: Array<Row> = [];
  for (const boundary of BOUNDARIES) {
    console.log(`Boundary ${boundary}...`);
    rows.push(await proveBoundary(boundary, seedBase, shared, projectId, seed));
  }
  console.log("");
  printTable(rows);
  return rows.every((row) =>
    STEP_COLUMNS.every(([key]) => row[key]?.status !== "FAIL" && row[key]),
  );
}

let passed = false;
try {
  passed = await main();
} catch (error) {
  console.error(`Proof stopped: ${errorText(error)}`);
} finally {
  for (const pid of liveGroups) killGroup(pid, "SIGKILL");
  if (flags.keep) console.log(`\nKept ${root}`);
  else removeRunFolder(root, identity);
}
console.log(passed ? "\nPASS" : "\nFAIL");
process.exit(passed ? 0 : 1);
