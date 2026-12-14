// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- Standalone Nuko test tooling.
// Live acceptance: two disposable Nuko servers linked with full access, a test chief Bot, and a
// real model taking the Bot's and the workers' turns. See scripts/nuko/README.md.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  AssertionFailure,
  activeRuns,
  closeListeners,
  drainRuns,
  folderIdentity,
  makeProject,
  outsideFixture,
  pairPhone,
  removeRunFolder,
  type Server,
  sleep,
  startApnsStandIn,
  startMemoryStandIn,
  startServer,
  startSupervisor,
  waitFor,
  writeApnsKey,
  writeApnsPreload,
} from "./acceptance/harness.ts";
import { type Context, projectFiles, records, scenarios } from "./acceptance/scenarios.ts";
import {
  envValue,
  liveModels,
  minimalEnvironment,
  pickInstance,
  readMachineSettings,
  relayInstance,
  requireLocalRelay,
} from "./providerSettings.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    instance: { type: "string" },
    model: { type: "string" },
    scenario: { type: "string", multiple: true },
    "budget-minutes": { type: "string", default: "120" },
    "max-turns": { type: "string", default: "60" },
    "max-model-calls": { type: "string", default: "400" },
    keep: { type: "boolean", default: false },
    // Runs real agents with the owner's access on workers they start on the other server.
    "full-access-workers": { type: "boolean", default: false },
    // Test only: divides every open-work timer on both servers (60 makes 10 minutes 10 seconds).
    "open-work-time-scale": { type: "string" },
  },
});

const positive = (name: string, value: string | undefined) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    throw new Error(`--${name} must be a positive number.`);
  return number;
};
const budgetMinutes = positive("budget-minutes", values["budget-minutes"]);
const maxTurns = positive("max-turns", values["max-turns"]);
const maxModelCalls = positive("max-model-calls", values["max-model-calls"]);
const timeScale = values["open-work-time-scale"];
if (timeScale !== undefined) positive("open-work-time-scale", timeScale);

// A scenario that needs the time scale runs only when asked for by name, with the flag.
const selected = values.scenario
  ? values.scenario.map((id) => {
      const scenario = scenarios.find((candidate) => candidate.id === id);
      if (scenario === undefined) throw new Error(`No scenario ${id}.`);
      if (scenario.needsOpenWorkTimeScale && timeScale === undefined)
        throw new Error(`${id} needs --open-work-time-scale (for example 60).`);
      return scenario;
    })
  : scenarios.filter((scenario) => !scenario.needsOpenWorkTimeScale);

const machine = readMachineSettings();
const { id: instanceId, instance } = pickInstance(machine, "claudeAgent", values.instance);
const baseUrl = envValue(instance, "ANTHROPIC_BASE_URL");
if (baseUrl === undefined)
  throw new Error(`Provider instance ${instanceId} sets no ANTHROPIC_BASE_URL (a local relay).`);
requireLocalRelay(baseUrl);
const live = await liveModels(baseUrl);
const hidden = new Set(machine.hiddenModels[instanceId] ?? []);
const preferred = (machine.modelOrder[instanceId] ?? []).filter(
  (model) => live.has(model) && !hidden.has(model),
);
const model = values.model ?? preferred[0];
if (model === undefined || !live.has(model))
  throw new Error(
    `No live model for ${instanceId}; pass --model (the relay serves ${[...live].join(", ")}).`,
  );
const titleModel = envValue(instance, "ANTHROPIC_DEFAULT_HAIKU_MODEL") ?? model;

// A private folder per run: created exclusively, under a parent that is really ~/.nuko/acceptance.
const nukoRoot = NodeFS.realpathSync(NodePath.join(NodeOS.homedir(), ".nuko"));
const parent = NodePath.join(nukoRoot, "acceptance");
NodeFS.mkdirSync(parent, { recursive: true, mode: 0o700 });
if (NodeFS.lstatSync(parent).isSymbolicLink() || NodeFS.realpathSync(parent) !== parent)
  throw new Error(`${parent} is not a plain folder.`);
const runId = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
const runDir = NodePath.join(parent, runId);
NodeFS.mkdirSync(runDir, { mode: 0o700 });
const runDirIdentity = folderIdentity(runDir);
NodeFS.mkdirSync(NodePath.join(runDir, "evidence"), { mode: 0o700 });
const startedAt = Date.now();
const budgetEnds = startedAt + budgetMinutes * 60_000;
console.log(`Run ${runId}: ${instanceId} ${model}, data in ${runDir}`);

// Copies that must not outlive the run, whichever way it ends.
const settingsFiles = ["home", "remote"].map((name) =>
  NodePath.join(runDir, name, "userdata", "settings.json"),
);
const apnsKey = NodePath.join(runDir, "apns-test-key.p8");
const secretCopies = [...settingsFiles, apnsKey];
// The supervisor owns every process of the run and ends them all 10 minutes past the budget, on
// its own clock, even if this process is suspended.
const supervisor = await startSupervisor({
  deadlineMs: budgetEnds + 10 * 60_000,
  removeOnStop: secretCopies,
});

let servers: Array<Server> = [];
const phones: Array<{ close: () => void }> = [];
/** The one shutdown path: a normal end, a signal, the hard cap and the model-call cap. */
const cleanup = async () => {
  for (const client of [...servers, ...phones]) client.close();
  const stopped = await supervisor.stop();
  closeListeners();
  for (const file of secretCopies) NodeFS.rmSync(file, { force: true });
  return stopped;
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    console.log(`\n${signal}: stopping the servers.`);
    void cleanup().then(() => process.exit(130));
  });
const hardCap = setTimeout(
  () => {
    console.log("\nRun budget passed its hard cap: stopping everything.");
    void cleanup().then(() => process.exit(1));
  },
  budgetMinutes * 60_000 + 10 * 60_000,
);
hardCap.unref();

const apns = await startApnsStandIn();
const memory = await startMemoryStandIn();
const preload = NodePath.join(runDir, "apns-preload.mjs");
writeApnsPreload(preload);
writeApnsKey(apnsKey);
const bundleId = "com.nukonova.acceptance";
// A short allowlist from the launching shell: no tokens or keys it exports reach the agents.
const env: Record<string, string> = {
  ...minimalEnvironment(process.env),
  NODE_OPTIONS: `--import ${preload}`,
  NUKO_ACCEPTANCE_APNS_STAND_IN: apns.origin,
  NUKO_APNS_KEY_PATH: apnsKey,
  NUKO_APNS_KEY_ID: "ACCEPTKEY1",
  NUKO_APNS_TEAM_ID: "ACCEPTTEAM",
  NUKO_APNS_BUNDLE_ID: bundleId,
  NUKO_APNS_ENVIRONMENT: "sandbox",
  NUKO_HINDSIGHT_URL: memory.url,
  NUKO_HINDSIGHT_SHARED_BANK: "acceptance-shared",
  NUKO_HINDSIGHT_BANK_PREFIX: "acceptance-",
  ...(timeScale === undefined ? {} : { NUKO_OPEN_WORK_TIME_SCALE: timeScale }),
};

const settingsFor = (base: string) => ({
  linkedEnvironmentsEnabled: true,
  providerInstances: {
    // Only the relay route's fields, with its own empty Claude Code home: no keychain login.
    [instanceId]: relayInstance(instance, NodePath.join(base, "claude-home")),
    claudeAgent: { driver: "claudeAgent", enabled: false },
    codex: { driver: "codex", enabled: false },
  },
  defaultModelSelection: { instanceId, model },
  textGenerationModelSelection: { instanceId, model: titleModel },
});

const results: Array<{
  id: string;
  pass: boolean | "skipped";
  seconds: number;
  why?: string;
  where?: string;
}> = [];

/** Rejects once `ms` pass, so a scenario or setup that stops checking its limits still ends. */
const withWatchdog = <T>(work: Promise<T>, ms: number, what: string) =>
  Promise.race([
    work,
    sleep(ms).then(() => {
      throw new AssertionFailure(`${what} passed its wall-clock limit`);
    }),
  ]);

// Approximate: counted from the transcripts every 5 seconds and at the end of each Bot turn, so
// requests already in flight when it is reached still finish.
let modelCalls = { at: 0, calls: 0 };
const modelCallsNow = (fresh = false) => {
  if (fresh || Date.now() - modelCalls.at > 5_000)
    modelCalls = { at: Date.now(), calls: usage().calls };
  return modelCalls.calls;
};
let capReached = false;

try {
  const homeBase = NodePath.join(runDir, "home");
  const remoteBase = NodePath.join(runDir, "remote");
  const homeProject = { dir: NodePath.join(runDir, "projects", "home-garden"), title: "Garden" };
  const remoteProject = {
    dir: NodePath.join(runDir, "projects", "remote-garden"),
    title: "Garden",
  };
  const setup = async () => {
    const [home, remote] = await Promise.all([
      startServer({
        name: "home",
        base: homeBase,
        label: "acceptance-home",
        settings: settingsFor(homeBase),
        env,
        supervisor,
      }),
      startServer({
        name: "remote",
        base: remoteBase,
        label: "garden-mini",
        settings: settingsFor(remoteBase),
        env,
        supervisor,
      }),
    ]);
    servers = [home, remote];
    for (const [server, project] of [
      [home, homeProject],
      [remote, remoteProject],
    ] as const) {
      makeProject(project.dir, projectFiles);
      const added = await server.run(["project", "add", project.dir, "--title", project.title]);
      if (added.status !== 0) throw new Error(`project add on ${server.name}: ${added.output}`);
    }
    const { credential } = await remote.post("/api/auth/pairing-token", {
      purpose: "peer-link",
      access: "full-access",
    });
    await home.rpc("peerLinks.link", {
      url: remote.origin,
      access: "full-access",
      pairingCode: credential,
    });
    const { threadId } = await home.rpc("bot.create", {
      title: "Acceptance chief",
      // An empty Bot opens by asking what to look after; this one has a job already.
      instructions: `Look after the Garden project on every machine.\n${
        values["full-access-workers"] ? "Launch workers on other machines with full access.\n" : ""
      }`,
      modelSelection: { instanceId, model },
    });
    await home.rpc("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: NodeCrypto.randomUUID(),
      threadId,
      nukoBotChain: { chief: true },
    });
    const phone = await pairPhone(home);
    phones.push(phone);
    await phone.rpc("nuko.push.register", {
      token: NodeCrypto.randomBytes(32).toString("hex"),
      bundleId,
      environment: "sandbox",
    });
    return { home, remote, botThreadId: String(threadId) };
  };
  const { home, remote, botThreadId } = await withWatchdog(setup(), 5 * 60_000, "Setup");

  const watchesSeen: Array<{ at: string; watches: Array<any> }> = [];
  let lastWatches = "";
  const sampler = setInterval(() => {
    try {
      const all = NodeFS.readFileSync(NodePath.join(homeBase, "bots", "watches.json"), "utf8");
      if (all === lastWatches) return;
      lastWatches = all;
      watchesSeen.push({
        at: new Date().toISOString(),
        watches: JSON.parse(all)[botThreadId] ?? [],
      });
    } catch {}
  }, 500);

  const memo = new Map<string, unknown>();
  const passed = new Set<string>();
  const runStart = new Date().toISOString();
  for (const scenario of selected) {
    const started = Date.now();
    const since = new Date(started).toISOString();
    const missing = (scenario.needs ?? []).filter((id) => !passed.has(id));
    const spent =
      Date.now() > budgetEnds ||
      totalTurns(runStart) >= maxTurns ||
      modelCallsNow(true) >= maxModelCalls;
    if (missing.length > 0 || spent) {
      results.push({
        id: scenario.id,
        pass: "skipped",
        seconds: 0,
        why: spent ? "run budget spent" : `needs ${missing.join(", ")}`,
      });
      continue;
    }
    const deadline = Math.min(started + scenario.timeLimitMs, budgetEnds);
    // Once a scenario ends or times out, its remaining steps stop at their next check.
    let ended = false;
    const ctx: Context = {
      home,
      remote,
      botThreadId,
      homeProject,
      remoteProject,
      pushes: apns.pushes,
      memoryCalls: memory.calls,
      watchesSeen,
      memo,
      deadline,
      checkLimits: () => {
        if (ended) throw new AssertionFailure("The scenario already ended");
        if (Date.now() > deadline) throw new AssertionFailure("Scenario time limit reached");
        const turns = totalTurns(since);
        if (turns > scenario.turnLimit)
          throw new AssertionFailure(`Turn limit reached (${turns} of ${scenario.turnLimit})`);
        if (totalTurns(runStart) > maxTurns) throw new AssertionFailure("Run turn budget spent");
        if (modelCallsNow() >= maxModelCalls) {
          capReached = true;
          throw new AssertionFailure(`Run model-call cap reached (${maxModelCalls})`);
        }
      },
      say: async (text) => {
        ctx.checkLimits();
        // As the app sends it: the person's own message, not an agent's.
        const messageId = NodeCrypto.randomUUID();
        await home.rpc("orchestration.dispatchCommand", {
          type: "message.dispatch",
          commandId: NodeCrypto.randomUUID(),
          threadId: botThreadId,
          messageId,
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        return waitFor(
          "the Bot's turn for the owner's message",
          () => {
            ctx.checkLimits();
            const run = home.query(
              `SELECT run_id AS id, status, requested_at AS at, completed_at AS done
               FROM orchestration_v2_projection_runs
               WHERE thread_id = ? AND json_extract(payload_json, '$.userMessageId') = ?`,
              botThreadId,
              messageId,
            )[0];
            if (run?.status === "failed") throw new AssertionFailure("The Bot's turn failed", run);
            if (!run?.done) return undefined;
            // The end of a turn: count model calls now, not on the next 5-second tick.
            modelCallsNow(true);
            ctx.checkLimits();
            return { messageId, runId: String(run.id), at: String(run.at) };
          },
          Math.max(deadline - Date.now(), 1_000),
          2_000,
        );
      },
    };
    console.log(`\n${scenario.id}: ${scenario.title}`);
    let failure: unknown;
    try {
      await withWatchdog(scenario.run(ctx), deadline - started + 30_000, scenario.id);
    } catch (error) {
      failure = error;
    }
    ended = true;
    const seconds = () => Math.round((Date.now() - started) / 1000);
    if (capReached) {
      // Both servers stop at once; only requests already in flight still finish.
      await cleanup();
      results.push({
        id: scenario.id,
        pass: false,
        seconds: seconds(),
        why: `Model-call cap reached (${maxModelCalls}); both servers stopped`,
      });
      break;
    }
    // Stop what this scenario started until nothing runs, then check what was touched.
    const quiet = await drainRuns([home, remote]);
    if (failure === undefined && !quiet)
      failure = new AssertionFailure("Runs were still active after the scenario", {
        home: activeRuns(home),
        remote: activeRuns(remote),
      });
    if (failure === undefined) {
      const outside = outsideFixture([home, remote], since, runDir);
      if (outside.length > 0)
        failure = new AssertionFailure("A worker reached a path outside the fixture", outside);
    }
    if (failure === undefined) {
      passed.add(scenario.id);
      results.push({ id: scenario.id, pass: true, seconds: seconds() });
      continue;
    }
    const where = NodePath.join(runDir, "evidence", `${scenario.id}.json`);
    const r = records(ctx);
    NodeFS.writeFileSync(
      where,
      JSON.stringify(
        {
          error: failure instanceof Error ? failure.message : String(failure),
          evidence: failure instanceof AssertionFailure ? failure.evidence : undefined,
          botMessages: r.bot.messages(since),
          homeThreads: r.threads(home, since),
          remoteThreads: r.threads(remote, since).map((thread) => ({
            ...thread,
            messages: r.messages(remote, thread.id),
          })),
          watchesSeen: watchesSeen.filter((seen) => seen.at >= since),
          pushes: apns.pushes.filter((push) => push.at >= since),
          memoryCalls: memory.calls.filter((call) => call.at >= since).length,
        },
        null,
        2,
      ),
    );
    results.push({
      id: scenario.id,
      pass: false,
      seconds: seconds(),
      why: failure instanceof Error ? failure.message : String(failure),
      where,
    });
    if (!quiet) {
      // Something would not stop; later scenarios could not start clean.
      console.log("Active runs would not stop; ending the run.");
      break;
    }
  }
  clearInterval(sampler);
  const turns = totalTurns(runStart);
  console.log(
    `\nProvider runs: ${turns} (${instanceId} ${model}). Memory calls to the stand-in: ${memory.calls.length}. Pushes to the stand-in: ${apns.pushes.length}.`,
  );
} catch (error) {
  results.push({
    id: "setup",
    pass: false,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    why: error instanceof Error ? error.message : String(error),
    where: runDir,
  });
} finally {
  const stopped = await cleanup();
  clearTimeout(hardCap);
  console.log(`Stopped process groups ${stopped.join(", ")}.`);
}

/** Token use from the Claude Code transcripts the disposable servers wrote. */
function usage() {
  const sum = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const files = NodeFS.readdirSync(runDir, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.includes("claude-home") && file.endsWith(".jsonl"),
  );
  for (const file of files)
    for (const line of NodeFS.readFileSync(NodePath.join(runDir, file), "utf8").split("\n")) {
      if (!line.includes('"usage"')) continue;
      const tokens = (JSON.parse(line) as { message?: { usage?: Record<string, number> } }).message
        ?.usage;
      if (!tokens) continue;
      sum.calls++;
      sum.input += tokens.input_tokens ?? 0;
      sum.output += tokens.output_tokens ?? 0;
      sum.cacheRead += tokens.cache_read_input_tokens ?? 0;
      sum.cacheWrite += tokens.cache_creation_input_tokens ?? 0;
    }
  return sum;
}

function totalTurns(since: string) {
  return servers.reduce(
    (sum, server) =>
      sum +
      Number(
        server.query(
          `SELECT count(*) AS n FROM orchestration_v2_projection_runs WHERE requested_at >= ?`,
          since,
        )[0]?.n ?? 0,
      ),
    0,
  );
}

console.log(
  "\n| Scenario | Result | Seconds | Failed assertion | Evidence |\n| --- | --- | --- | --- | --- |",
);
for (const row of results)
  console.log(
    `| ${row.id} | ${row.pass === true ? "pass" : row.pass === false ? "FAIL" : "skipped"} | ${row.seconds} | ${row.why ?? ""} | ${row.where ?? ""} |`,
  );
const used = usage();
const overshoot = used.calls - maxModelCalls;
console.log(
  `\nModel use: ${used.calls} model calls (cap ${maxModelCalls}, approximate: requests in flight finish${overshoot > 0 ? `; overshot by ${overshoot}` : ""}), input ${used.input}, output ${used.output}, cache read ${used.cacheRead}, cache write ${used.cacheWrite} tokens.`,
);
const ok = results.length > 0 && results.every((row) => row.pass === true);
if (ok && !values.keep) {
  removeRunFolder(runDir, runDirIdentity);
  console.log(`All passed; removed ${runDir}.`);
} else console.log(`Kept ${runDir} (settings copies removed).`);
process.exit(ok ? 0 : 1);
