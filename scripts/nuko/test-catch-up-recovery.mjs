import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { git, installWindowsNode, job, json } from "./maintenance.ts";

const posix = { skip: NodePath.sep === "\\" };
const newPin = "99.1.2";
const regenerateStep = "Regenerate branding, catalogs and lockfile";

function tempDir(t, prefix) {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, content, mode = 0o644) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, content, { mode });
}
const startedAt = new Date();
// Zones end at UTC-12 and UTC+14. All of 4 to 7 AM must take the same side: a test that moves
// its clock from 4 to 7 AM must stay in one night.
function clockAt(hour, now = startedAt) {
  const utcHour = now.getUTCHours();
  const offset = utcHour - hour - (utcHour > 12 + Math.min(hour, 4) ? 24 : 0);
  return {
    TZ: `Etc/GMT${offset < 0 ? "" : "+"}${offset}`,
    CLOCK_SHIFT_MS: String((5 - now.getUTCMinutes()) * 60_000),
  };
}
async function waitUntil(box, what, isTrue, run) {
  let ended;
  void run.then((result) => (ended = result));
  const limit = Date.now() + 60_000;
  while (!isTrue()) {
    if (ended) throw new Error(`The run ended before ${what}.\n${ended.log}${ended.stderr}`);
    if (Date.now() > limit) {
      box.stopRuns();
      const { stdout, stderr } = await run;
      throw new Error(`Waited 60 seconds, but not yet: ${what}.\n${stdout}${stderr}`);
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}
const fakeFnm = (online, calls) => `#!/bin/bash
echo "$*" >> '${calls}'
echo "Installing Node v$4 (x64)"
if [[ ! -f '${online}' ]]; then echo "error: Can't download the requested binary" >&2; exit 1; fi
bin="$2/node-versions/v$4/installation/bin"
mkdir -p "$bin" "$2/aliases"
printf '#!/bin/bash\\nif [[ "$1" == -p ]]; then echo %s; else exec %q "$@"; fi\\n' "$4" '${process.execPath}' > "$bin/node"
chmod +x "$bin/node"
[[ -L "$2/aliases/default" ]] || ln -s "$2/node-versions/v$4/installation" "$2/aliases/default"
`;
async function night(t, hour = 3) {
  const root = tempDir(t, "nuko-night-");
  const at = (...parts) => NodePath.join(root, ...parts);
  const folder = at("catch-up");

  const work = at("work");
  NodeFS.mkdirSync(work);
  git(work, "init", "-b", "main");
  for (const [key, value] of [
    ["user.name", "Nuko Test"],
    ["user.email", "nuko@example.test"],
    ["commit.gpgSign", "false"],
  ])
    git(work, "config", key, value);
  const commit = (files) => {
    for (const [file, text] of Object.entries(files)) write(NodePath.join(work, file), text);
    git(work, "add", "-A");
    git(work, "commit", "-m", "change");
    return git(work, "rev-parse", "HEAD");
  };
  const manifest = (node) => `${JSON.stringify({ name: "nuko-stub", engines: { node } })}\n`;
  const base = commit({
    "package.json": manifest(process.versions.node),
    "shared.txt": "base\n",
    "apps/server/src/persistence/Migrations.ts": 'export const M = [\n  [1, "init"],\n];\n',
    "scripts/nuko/stub.test.ts": "export {};\n",
    "apps/server/dist/bin.mjs":
      'if (process.argv.includes("issue")) console.log(JSON.stringify({ sessionId: "s", token: "t" }));\n',
  });
  const upstreamTip = commit({ "package.json": manifest(newPin), "shared.txt": "upstream\n" });
  git(work, "reset", "--hard", base);
  const mainTip = commit({ "shared.txt": "nuko\n" });
  for (const [name, tip] of [
    ["origin.git", mainTip],
    ["upstream.git", upstreamTip],
  ]) {
    git(root, "init", "--bare", "-b", "main", name);
    git(work, "push", at(name), `${tip}:refs/heads/main`);
  }
  const repo = at("checkout");
  git(root, "clone", at("origin.git"), repo);
  git(repo, "config", "user.name", "Nuko Test");
  git(repo, "config", "user.email", "nuko@example.test");
  git(repo, "remote", "add", "upstream", at("upstream.git"));
  write(
    NodePath.join(folder, "accepted.json"),
    JSON.stringify({ commit: base, upstream: { main: base } }),
  );

  const online = at("builder-online");
  const fnmCalls = at("fnm.log");
  write(fnmCalls, "");
  write(at("builder-home/.local/share/fnm/fnm"), fakeFnm(online, fnmCalls), 0o755);
  const vpFails = at("builder-vp-fails");
  write(
    at("builder-bin/vp"),
    `#!/bin/bash
if [[ -f '${vpFails}' && "$*" == "$(cat '${vpFails}')"* ]]; then echo "broke in $PWD" >&2; exit 1; fi
if [[ "$1" == i ]]; then echo regenerated > pnpm-lock.yaml; fi
`,
    0o755,
  );
  write(at("bin/vp"), "#!/bin/bash\nexit 99\n", 0o755);
  write(
    at("bin/ssh"),
    `#!/bin/bash
while [[ "$1" == -o ]]; do shift 2; done
unset FNM_DIR XDG_DATA_HOME NODE_OPTIONS
export HOME='${at("builder-home")}' VITE_PLUS_BIN_DIR='${at("builder-bin")}' TMPDIR='${at("full-tmp")}'
export NUKO_BUILD_CACHE='${at("builder-cache")}'
exec bash -c "$2"
`,
    0o755,
  );
  const checksFail = at("checks-fail");
  write(
    at("checks.mjs"),
    `import * as FS from "node:fs";
export async function verifyOnMac({ step }) {
  step("Verify on instabox boxes");
  FS.appendFileSync(${JSON.stringify(at("checks.log"))}, "ran\\n");
  if (FS.existsSync(${JSON.stringify(at("checks-take-an-hour"))})) passAnHour();
  while (FS.existsSync(${JSON.stringify(at("checks-wait"))})) await new Promise((done) => setTimeout(done, 50));
  if (FS.existsSync(${JSON.stringify(at("checks-edit"))})) FS.writeFileSync(FS.readFileSync(${JSON.stringify(at("checks-edit"))}, "utf8") + "/late.txt", "late");
  if (FS.existsSync(${JSON.stringify(at("checks-away"))})) return undefined;
  if (FS.existsSync(${JSON.stringify(checksFail)})) throw new Error(FS.readFileSync(${JSON.stringify(checksFail)}, "utf8"));
  return { passed: true };
}
`,
  );
  write(
    at("github.mjs"),
    `import * as FS from "node:fs";
import { git, run } from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "maintenance.ts")).href)};
export { selectTests } from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "github-verify.ts")).href)};
const log = (line) => FS.appendFileSync(${JSON.stringify(at("github.log"))}, line + "\\n");
const answer = () => FS.existsSync(${JSON.stringify(at("github-says"))}) ? FS.readFileSync(${JSON.stringify(at("github-says"))}, "utf8") : "away";
let number = 0;
export function startOnGitHub({ cwd, commit }) {
  if (answer() === "away") throw new Error("gh is not signed in");
  const ref = "refs/nuko-catch-up/night/" + commit;
  git(cwd, "push", "-q", "origin", commit + ":" + ref);
  log("start " + commit);
  number += 1;
  return { id: number, url: "https://github.example/runs/" + commit.slice(0, 7), commit, tree: git(cwd, "rev-parse", "HEAD^{tree}"), ref, startedAt: new Date().toISOString() };
}
export const readOnGitHub = () => ({ state: answer(), detail: "GitHub says " + answer() });
export function stopOnGitHub(cwd, asked) {
  log("stop " + asked.commit);
  return run(cwd, "git", ["push", "-q", "origin", ":" + asked.ref]).status === 0;
}
export const waitOnGitHub = async () => {
  log("wait");
  while (FS.existsSync(${JSON.stringify(at("github-wait"))})) await new Promise((done) => setTimeout(done, 50));
  return readOnGitHub();
};
`,
  );
  write(
    at("hooks.mjs"),
    `import { registerHooks } from "node:module";
const RealDate = Date;
let shift = Number(process.env.CLOCK_SHIFT_MS ?? 0);
globalThis.passAnHour = () => (shift += 3_600_000);
const now = () => RealDate.now() + shift;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length > 0) super(...args); else super(now()); }
  static now() { return now(); }
};
const only = "sandbox === undefined ? await verifyOnMac(macOptions) : undefined";
registerHooks({
  resolve: (name, context, next) => name === "./mac-verify.ts" && context.parentURL?.endsWith("/catch-up.ts")
    ? { url: ${JSON.stringify(`file://${at("checks.mjs")}`)}, shortCircuit: true }
    : name === "./github-verify.ts" && context.parentURL?.endsWith("/catch-up.ts")
      ? { url: ${JSON.stringify(`file://${at("github.mjs")}`)}, shortCircuit: true }
      : next(name, context),
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/catch-up.ts")) return loaded;
    const source = String(loaded.source);
    if (!source.includes(only)) throw new Error("catch-up.ts no longer has the line this test replaces.");
    return { ...loaded, source: source.replace(only, "await verifyOnMac(macOptions)") };
  },
});
`,
  );

  let started = 0;
  const server = NodeHttp.createServer((request, response) => {
    request.resume();
    response.end(JSON.stringify({ threadId: `agent-${(started += 1)}` }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  write(at("userdata/server-runtime.json"), JSON.stringify({ port: server.address().port }));

  const env = {
    ...process.env,
    HOME: at("home"),
    ...clockAt(hour),
    PATH: `${at("bin")}:${process.env.PATH}`,
    VITE_PLUS_BIN_DIR: at("bin"),
    NUKO_NODE: process.execPath,
    NUKO_BUILD_HOSTS: "builder",
    NODE_OPTIONS: `--import=${at("hooks.mjs")}`,
  };
  delete env.T3CODE_THREAD_ID;
  NodeFS.mkdirSync(at("home"));
  const running = new Set();
  const start = async (command, args, extraEnv = {}) => {
    const child = NodeChildProcess.spawn(command, [...args, "--sandbox", root, "--repo", repo], {
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    running.add(child);
    child.on("close", () => running.delete(child));
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    const status = await new Promise((done) => child.on("close", done));
    const logPath = stdout.split("\n").findLast((line) => line.endsWith(".log"));
    return { status, stdout, stderr, log: logPath ? NodeFS.readFileSync(logPath, "utf8") : "" };
  };
  const timer = (extraEnv) =>
    start("bash", [NodePath.join(import.meta.dirname, "nightly.sh"), "--scheduled"], extraEnv);
  const byHand = () => start("bash", [NodePath.join(import.meta.dirname, "nightly.sh")]);
  const agent = (thread, phase, ...args) =>
    start(process.execPath, [NodePath.join(import.meta.dirname, "catch-up.ts"), phase, ...args], {
      T3CODE_THREAD_ID: thread,
    });
  const last = () => json(NodePath.join(folder, "last.json"));
  const agentEnds = (thread, step, reason) => {
    const { cycle } = json(NodePath.join(folder, "prepared.json"));
    write(
      NodePath.join(folder, "last.json"),
      JSON.stringify({
        id: NodeCrypto.randomUUID(),
        night: cycle.slice(0, 10),
        cycle,
        at: new Date().toISOString(),
        threadId: thread,
        status: "failed",
        step,
        reason,
        logPath: NodePath.join(folder, "verify.log"),
        commit: null,
        upstream: { main: null },
      }),
    );
  };
  const firstAgentStops = async () => {
    const handed = await timer();
    NodeAssert.equal(started, 1, handed.stderr);
    const prepared = await agent("agent-1", "prepare");
    NodeAssert.equal(prepared.status, 0, prepared.stderr);
    const { cwd } = json(NodePath.join(folder, "prepared.json"));
    write(NodePath.join(cwd, "shared.txt"), "nuko and upstream\n");
    git(cwd, "add", "shared.txt");
    const verify = await agent("agent-1", "verify");
    agentEnds("agent-1", regenerateStep, "Neither build host could take the merge.");
    return verify;
  };
  return {
    root,
    at,
    folder,
    timer,
    byHand,
    agent,
    agentEnds,
    last,
    firstAgentStops,
    online,
    checksFail,
    vpFails,
    refuseAgents: () => server.close(),
    stopRuns: () => running.forEach(({ pid }) => process.kill(-pid, "SIGKILL")),
    onlyGitHub: (says) => {
      write(at("checks-away"), "");
      write(at("github-says"), says);
    },
    githubCalls: () =>
      NodeFS.existsSync(at("github.log"))
        ? NodeFS.readFileSync(at("github.log"), "utf8").trim().split("\n")
        : [],
    refsForGitHub: () => git(at("origin.git"), "for-each-ref", "refs/nuko-catch-up"),
    record: () =>
      JSON.parse(git(at("origin.git"), "show", "-s", "--format=%B", "nuko-catch-up-accepted")),
    moveMain: (message = "newer main") => {
      const parent = git(at("origin.git"), "rev-parse", "refs/heads/main");
      const tip = git(work, "commit-tree", `${mainTip}^{tree}`, "-p", parent, "-m", message);
      git(work, "push", at("origin.git"), `${tip}:refs/heads/main`);
      return tip;
    },
    tries: () => json(NodePath.join(folder, "tries.json")).tries,
    isLocked: () => {
      using lock = new NodeSqlite.DatabaseSync(at("maintenance.sqlite"), { timeout: 0 });
      try {
        lock.exec("BEGIN EXCLUSIVE");
        return false;
      } catch {
        return true;
      }
    },
    started: () => started,
    fnmCalls: () => NodeFS.readFileSync(fnmCalls, "utf8").trim().split("\n").filter(Boolean),
    moveClockTo: (at) => Object.assign(env, clockAt(at)),
    mainNow: () => git(at("origin.git"), "rev-parse", "refs/heads/main"),
    published: () => git(at("origin.git"), "rev-parse", "refs/heads/main") !== mainTip,
    shared: () => git(at("origin.git"), "show", "main:shared.txt"),
    lockfile: () => git(at("origin.git"), "show", "main:pnpm-lock.yaml"),
  };
}

async function approveReview(box, thread) {
  const prepared = await box.agent(thread, "prepare");
  NodeAssert.match(prepared.stdout, /"verified":true/);
  const refused = await box.agent(thread, "publish");
  NodeAssert.match(refused.stderr, /no Codex review covers their current contents/);
  const listed = await box.agent(thread, "review");
  const listing = JSON.parse(listed.stdout.slice(0, listed.stdout.lastIndexOf("}") + 1));
  NodeAssert.deepEqual(
    listing.paths.map(({ path }) => path),
    ["shared.txt"],
  );
  const recorded = await box.agent(
    thread,
    "review",
    "--commit",
    listing.commit,
    "--fingerprint",
    listing.fingerprint,
    "--verdict",
    "APPROVE",
    "--round",
    "1",
    "--blockers",
    "0",
    "--shoulds",
    "0",
    "--provider",
    "codex_px",
    "--model",
    "astra",
    "--effort",
    "medium",
  );
  NodeAssert.equal(recorded.status, 0, recorded.stderr);
}

NodeTest.test("4 to 7 AM fall in one night, whatever the time and the zone are now", (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  for (const here of ["UTC", "America/New_York", "Asia/Kolkata"]) {
    process.env.TZ = here;
    for (let utcHour = 0; utcHour < 24; utcHour += 1) {
      const now = new Date(Date.UTC(2026, 11, 25, utcHour, 30));
      const read = (hour) => {
        const { TZ, CLOCK_SHIFT_MS } = clockAt(hour, now);
        const shown = new Date(now.getTime() + Number(CLOCK_SHIFT_MS));
        return shown.toLocaleString("sv-SE", { timeZone: TZ }).split(" ");
      };
      const at = `at ${utcHour}:30 UTC in ${here}`;
      const [night] = read(4);
      for (const hour of [4, 5, 6, 7])
        NodeAssert.deepEqual(read(hour), [night, `0${hour}:05:00`], at);
      NodeAssert.equal(read(3)[1], "03:05:00", at);
    }
  }
});

NodeTest.test(
  "Dec 23: a night that failed on a missing Node is continued by the timer and published",
  posix,
  async (t) => {
    const box = await night(t);
    const verify = await box.firstAgentStops();
    NodeAssert.match(verify.log, new RegExp(`builder \\(.*${newPin.replaceAll(".", "\\.")}`));
    NodeAssert.equal(box.published(), false);
    write(box.online, "");
    const updater = new NodeSqlite.DatabaseSync(box.at("maintenance.sqlite"));
    updater.exec("BEGIN EXCLUSIVE");
    const isWaiting = (name) =>
      name.endsWith(".log") &&
      NodeFS.readFileSync(NodePath.join(box.folder, name), "utf8").includes("Waiting for another");
    const release = setInterval(() => {
      if (!NodeFS.readdirSync(box.folder).some(isWaiting)) return;
      clearInterval(release);
      updater.close();
    }, 50);
    t.after(() => clearInterval(release));
    const resumed = await box.timer();
    NodeAssert.match(resumed.log, /Waiting for another maintenance job to finish/);
    NodeAssert.match(resumed.log, /Applied what builder regenerated/);
    NodeAssert.equal(box.started(), 2, resumed.stderr);
    NodeAssert.equal(box.published(), false);
    NodeAssert.deepEqual(
      NodeFS.readdirSync(box.at("builder-cache")).filter((name) => /^(tmp|regenerate)-/.test(name)),
      [],
    );

    await approveReview(box, "agent-2");
    const published = await box.agent("agent-2", "publish");
    NodeAssert.equal(published.status, 0, published.stderr);
    NodeAssert.equal(box.shared(), "nuko and upstream");
    NodeAssert.equal(box.lockfile(), "regenerated");
    NodeAssert.equal(box.last().status, "ok");

    const later = await box.timer();
    NodeAssert.match(later.log, /^skipped: This cycle's catch-up already finished \(ok\)\.$/m);
    NodeAssert.equal(json(NodePath.join(box.folder, "last-skip.json")).status, "skipped");
    NodeAssert.equal(box.started(), 2);
  },
);

NodeTest.test(
  "a night whose cause stays stops after 6 tries, starts no more agents and says what it needs",
  posix,
  async (t) => {
    const box = await night(t);
    await box.firstAgentStops();
    let runs = 1;
    while (!box.last().gaveUp) {
      runs += 1;
      NodeAssert.ok(runs <= 6, "The timer never stopped.");
      await box.timer();
    }
    NodeAssert.equal(runs, 6);
    const { status, step, reason } = box.last();
    NodeAssert.deepEqual({ status, step }, { status: "failed", step: regenerateStep });
    NodeAssert.match(
      reason,
      /Stopped after 6 tries tonight\. What it needs: .*builder \(Nuko needs Node 99\.1\.2 on .+ and could not install it: error: Can't download/,
    );
    const notices = NodeFS.readdirSync(box.at("maintenance-failures")).map((file) =>
      json(box.at("maintenance-failures", file)),
    );
    NodeAssert.deepEqual(
      notices.map((notice) => [notice.kind, notice.gaveUp]),
      [["catch-up", true]],
    );

    const asked = box.fnmCalls().length;
    const after = await box.timer();
    NodeAssert.match(
      after.log,
      /^skipped: .*already finished \(failed at "Regenerate.*Node 99\.1\.2/m,
    );
    NodeAssert.equal(box.fnmCalls().length, asked);
    NodeAssert.equal(box.started(), 1);
    NodeAssert.equal(box.published(), false);
  },
);

NodeTest.test(
  "a resumed night starts an agent for a new failure, and none for one an agent stopped at",
  posix,
  async (t) => {
    const box = await night(t);
    await box.firstAgentStops();
    write(box.online, "");
    write(box.checksFail, "2 test files failed in 41 s: a.test.ts");
    await box.timer();
    NodeAssert.equal(box.started(), 2);
    NodeAssert.equal(box.last().status, "skipped");

    box.agentEnds("agent-2", "Verify on instabox boxes", "2 test files failed in 40 s: a.test.ts");
    const same = await box.timer();
    NodeAssert.match(same.log, /No agent started: one already stopped at this failure/);
    NodeAssert.equal(box.started(), 2);
    NodeAssert.equal(box.last().status, "failed");

    write(box.checksFail, "1 test file failed in 40 s: b.test.ts");
    await box.timer();
    NodeAssert.equal(box.started(), 3);
    NodeFS.rmSync(box.checksFail);
    NodeAssert.equal((await box.agent("agent-3", "verify")).status, 0);
    const state = json(NodePath.join(box.folder, "prepared.json"));
    const { fingerprint } = state.verdict.hand;
    await box.agent(
      "agent-3",
      "review",
      "--commit",
      state.verdict.commit,
      "--fingerprint",
      fingerprint,
      "--verdict",
      "CHANGES",
      "--round",
      "3",
      "--blockers",
      "1",
      "--shoulds",
      "0",
      "--provider",
      "codex_px",
      "--model",
      "astra",
      "--effort",
      "medium",
    );
    box.agentEnds("agent-3", "Run the catch-up routine", "One blocker is open.");
    const checks = () => NodeFS.readFileSync(box.at("checks.log"), "utf8").length;
    const before = checks();
    const blocked = await box.timer();
    NodeAssert.match(blocked.stderr, /left 1 blockers open/);
    NodeAssert.equal(checks(), before);
    NodeAssert.equal(box.started(), 3);
    NodeAssert.equal(box.published(), false);
  },
);

NodeTest.test(
  "two regeneration failures on one build host are told apart, and the same one is not",
  posix,
  async (t) => {
    const box = await night(t);
    await box.firstAgentStops();
    write(box.online, "");
    write(box.vpFails, "i --no-frozen-lockfile");
    await box.timer();
    NodeAssert.equal(box.started(), 2);
    await box.agent("agent-2", "verify");
    const { step, reason } = json(NodePath.join(box.folder, "attempt.json"));
    NodeAssert.match(
      reason,
      /builder could not regenerate it \(1\): .*vp i --no-frozen-lockfile failed\./,
    );
    box.agentEnds("agent-2", step, reason);
    await box.timer();
    NodeAssert.equal(box.started(), 2);

    write(box.vpFails, "run nuko:rebrand");
    await box.timer();
    NodeAssert.equal(box.started(), 3);
  },
);

NodeTest.test(
  "a publish that fails for the last try's agent ends the night with a notice",
  posix,
  async (t) => {
    const box = await night(t);
    await box.firstAgentStops();
    write(box.online, "");
    const triesFile = NodePath.join(box.folder, "tries.json");
    write(triesFile, JSON.stringify({ ...json(triesFile), tries: 5 }));
    await box.timer();
    NodeAssert.equal(box.started(), 2);
    await approveReview(box, "agent-2");
    write(box.at("origin.git/hooks/pre-receive"), "#!/bin/bash\nexit 1\n", 0o755);
    await box.agent("agent-2", "publish");
    const { status, gaveUp } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    const notices = NodeFS.readdirSync(box.at("maintenance-failures"));
    NodeAssert.equal(json(box.at("maintenance-failures", notices[0])).gaveUp, true);
    NodeAssert.equal(box.published(), false);
  },
);

NodeTest.test(
  "the 7:00 AM run ends the night with a notice when its agent cannot start",
  posix,
  async (t) => {
    const box = await night(t, 7);
    box.refuseAgents();
    await box.timer();
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /Stopped after 1 try tonight\. .*agent could not start: /);
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
  },
);

NodeTest.test(
  "a 6:00 AM run that ends after 7:00 AM without a result ends the night with a notice",
  posix,
  async (t) => {
    for (const [stop, needs] of [
      [
        (box) => write(box.at("checks-away"), ""),
        /No Mac, instabox box or GitHub could run the checks/,
      ],
      [(box) => box.refuseAgents(), /agent could not start: /],
    ]) {
      const box = await night(t, 6);
      await box.firstAgentStops();
      write(box.online, "");
      write(box.at("checks-take-an-hour"), "");
      stop(box);
      await box.timer();
      const { status, gaveUp, reason } = box.last();
      NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
      NodeAssert.match(reason, needs);
      NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
    }
  },
);

async function nightForGitHub(t, says, hour) {
  const box = await night(t, hour);
  await box.firstAgentStops();
  write(box.online, "");
  box.onlyGitHub(says);
  return box;
}

NodeTest.test(
  "with no Mac and no box, GitHub tests the merge, and the record says so",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting");
    const handed = await box.timer();
    NodeAssert.match(handed.log, /^skipped: GitHub tests this merge now/m);
    NodeAssert.equal(box.isLocked(), false);
    NodeAssert.notEqual(box.refsForGitHub(), "");
    const tries = box.tries();
    for (let run = 0; run < 7; run += 1) await box.timer();
    NodeAssert.equal(box.tries(), tries);
    NodeAssert.equal(box.githubCalls().length, 1);
    NodeAssert.equal(box.published(), false);

    box.onlyGitHub("passed");
    await box.timer();
    NodeAssert.equal(box.refsForGitHub(), "");
    NodeAssert.equal(box.started(), 2);
    await approveReview(box, "agent-2");
    const published = await box.agent("agent-2", "publish");
    NodeAssert.equal(published.status, 0, published.stderr);
    NodeAssert.equal(box.shared(), "nuko and upstream");
    const { commit, tested } = box.record();
    NodeAssert.deepEqual(tested, {
      on: "GitHub",
      run: `https://github.example/runs/${commit.slice(0, 7)}`,
    });
  },
);

NodeTest.test(
  "a check that fails on GitHub goes to an agent, and its ref is gone",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting");
    await box.timer();
    box.onlyGitHub("failed");
    const failed = await box.timer();
    NodeAssert.match(failed.log, /Read GitHub's result: GitHub says failed/);
    NodeAssert.equal(box.started(), 2);
    NodeAssert.equal(box.refsForGitHub(), "");
    NodeAssert.equal(box.published(), false);
    const prepared = await box.agent("agent-2", "prepare");
    NodeAssert.match(prepared.stdout, /"failedOnGitHub":"GitHub says failed"/);
  },
);

NodeTest.test(
  "an undecided GitHub run read at 7:00 AM ends the night with a notice",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    box.onlyGitHub("undecided");
    box.moveClockTo(7);
    await box.timer();
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /Mac: .*Boxes: .*GitHub: after 5:00 AM a run would end too late/);
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
  },
);

async function lateAgent(t, says, hour) {
  const box = await night(t, hour);
  write(box.online, "");
  box.onlyGitHub(says);
  await box.timer();
  await box.agent("agent-1", "prepare");
  const { cwd } = json(NodePath.join(box.folder, "prepared.json"));
  write(NodePath.join(cwd, "shared.txt"), "nuko and upstream\n");
  git(cwd, "add", "shared.txt");
  return { box, verified: await box.agent("agent-1", "verify") };
}

NodeTest.test(
  "an agent that no place can help after the last timer run ends the night with a notice",
  posix,
  async (t) => {
    const { box } = await lateAgent(t, "undecided", 7);
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /Mac: .*Boxes: .*GitHub: GitHub says undecided/);
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
  },
);

NodeTest.test(
  "a merge that changed while GitHub tested it counts as a new try, and ends the last one loudly",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    const tries = box.tries();
    const { cwd } = json(NodePath.join(box.folder, "prepared.json"));
    write(NodePath.join(cwd, "late.txt"), "late");
    box.onlyGitHub("passed");
    box.moveClockTo(7);
    await box.timer();
    NodeAssert.equal(box.tries(), tries + 1);
    const { status, gaveUp } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
    NodeAssert.equal(box.published(), false);
  },
);

NodeTest.test(
  "asking the Mac and the boxes past 5:00 AM keeps the merge from GitHub",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    write(box.at("checks-take-an-hour"), "");
    const refused = await box.timer();
    NodeAssert.match(refused.log, /GitHub: after 5:00 AM a run would end too late/);
    NodeAssert.deepEqual(box.githubCalls(), []);
  },
);

NodeTest.test(
  "a GitHub result that the 7:00 AM run cannot reach behind the lock ends the night with a notice",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    box.onlyGitHub("passed");
    box.moveClockTo(7);
    const updater = new NodeSqlite.DatabaseSync(box.at("maintenance.sqlite"));
    updater.exec("BEGIN EXCLUSIVE");
    await box.timer({ NUKO_CATCH_UP_LOCK_WAIT_MS: "300" });
    updater.close();
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /GitHub: the last run could not read .*Another maintenance job/);
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);

    await box.byHand();
    NodeAssert.ok(box.githubCalls().includes("wait"));
    NodeAssert.equal(json(NodePath.join(box.folder, "prepared.json")).verdict.passed, true);
  },
);

NodeTest.test(
  "a night no place could decide ends with a notice when the 7:00 AM run finds the lock taken",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    box.onlyGitHub("undecided");
    box.moveClockTo(6);
    const undecided = await box.timer();
    NodeAssert.match(undecided.log, /^skipped: No Mac, instabox box or GitHub could run/m);
    write(box.at("bin/ssh"), "#!/bin/bash\nexit 255\n", 0o755);
    const unbuilt = await box.timer();
    NodeAssert.match(unbuilt.log, /^skipped: .*This host does not regenerate merges itself/m);
    const lockedOut = async () => {
      const updater = new NodeSqlite.DatabaseSync(box.at("maintenance.sqlite"));
      updater.exec("BEGIN EXCLUSIVE");
      await box.timer({ NUKO_CATCH_UP_LOCK_WAIT_MS: "300" });
      updater.close();
    };
    await lockedOut();
    NodeAssert.notEqual(box.last().gaveUp, true);

    box.moveClockTo(7);
    await lockedOut();
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /Mac: .*Boxes: .*GitHub: .*could not try again: Another maintenance/);
    await lockedOut();
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
  },
);

NodeTest.test(
  "a start by hand that still checks the merge at 7:00 AM sends the notice itself",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    box.onlyGitHub("undecided");
    write(box.at("checks-wait"), "");
    write(box.at("checks-take-an-hour"), "");
    const checks = () => NodeFS.readFileSync(box.at("checks.log"), "utf8").length;
    const before = checks();
    box.moveClockTo(6);
    const byHand = box.byHand();
    await waitUntil(box, "it checked the merge", () => checks() > before, byHand);
    box.moveClockTo(7);
    const { log } = await box.timer({ NUKO_CATCH_UP_LOCK_WAIT_MS: "300" });
    NodeAssert.match(log, /^skipped: Another maintenance job/m);
    NodeAssert.notEqual(box.last().gaveUp, true);
    NodeAssert.equal(NodeFS.existsSync(box.at("maintenance-failures")), false);
    NodeFS.rmSync(box.at("checks-wait"));
    await byHand;
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /Mac: .*Boxes: .*GitHub: GitHub says undecided/);
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
  },
);

NodeTest.test(
  "a 7:00 AM run reports nothing while a start by hand waits for GitHub",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    box.moveClockTo(7);
    write(box.at("github-wait"), "");
    const byHand = box.byHand();
    await waitUntil(box, "it waited for GitHub", () => box.githubCalls().includes("wait"), byHand);
    const { log } = await box.timer({ NUKO_CATCH_UP_LOCK_WAIT_MS: "300" });
    NodeAssert.match(log, /^skipped: Another maintenance job/m);
    NodeAssert.notEqual(box.last().gaveUp, true);
    NodeAssert.equal(NodeFS.existsSync(box.at("maintenance-failures")), false);
    box.onlyGitHub("passed");
    NodeFS.rmSync(box.at("github-wait"));
    await byHand;
    NodeAssert.equal(json(NodePath.join(box.folder, "prepared.json")).verdict.passed, true);
  },
);

NodeTest.test("a sixth try that ends undecided on GitHub starts no seventh", posix, async (t) => {
  const box = await nightForGitHub(t, "waiting");
  await box.timer();
  const triesFile = NodePath.join(box.folder, "tries.json");
  write(triesFile, JSON.stringify({ ...json(triesFile), tries: 6 }));
  box.onlyGitHub("undecided");
  const asked = NodeFS.readFileSync(box.at("checks.log"), "utf8").length;
  await box.timer();
  NodeAssert.equal(NodeFS.readFileSync(box.at("checks.log"), "utf8").length, asked);
  NodeAssert.equal(box.tries(), 6);
  NodeAssert.equal(box.last().gaveUp, true);
  NodeAssert.match(box.last().reason, /^Stopped after 6 tries tonight.*GitHub says undecided/);
});

NodeTest.test(
  "a green merge that main overtook at 7:00 AM, with no place left, ends with a notice",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting", 4);
    await box.timer();
    box.onlyGitHub("passed");
    await box.timer();
    await approveReview(box, "agent-2");
    box.moveMain();
    box.onlyGitHub("waiting");
    await box.agent("agent-2", "publish");
    box.moveMain("again");
    box.onlyGitHub("passed");
    box.moveClockTo(7);
    await box.timer();
    const { status, gaveUp, reason } = box.last();
    NodeAssert.deepEqual({ status, gaveUp }, { status: "failed", gaveUp: true });
    NodeAssert.match(reason, /GitHub: after 5:00 AM a run would end too late/);
    NodeAssert.equal(box.shared(), "nuko");
  },
);

NodeTest.test(
  "an agent whose verify starts too late for the timer waits for GitHub itself",
  posix,
  async (t) => {
    const { box, verified } = await lateAgent(t, "passed", 6);
    NodeAssert.match(verified.stdout, /Verified tree/);
    NodeAssert.equal(box.refsForGitHub(), "");
    const { verdict } = json(NodePath.join(box.folder, "prepared.json"));
    NodeAssert.equal(verdict.passed, true);
    NodeAssert.equal(verdict.tested.on, "GitHub");
  },
);

NodeTest.test(
  "a merge that changes while the places are asked is not handed to GitHub",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "passed");
    write(box.at("checks-edit"), json(NodePath.join(box.folder, "prepared.json")).cwd);
    const changed = await box.timer();
    NodeAssert.match(changed.log, /The worktree changed during verification/);
    NodeAssert.deepEqual(box.githubCalls(), []);
    NodeAssert.equal(box.published(), false);
  },
);

NodeTest.test(
  "two GitHub runs without a decision end the night loudly, with a reason for each place",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "undecided");
    let runs = 0;
    while (!box.last().gaveUp) {
      runs += 1;
      NodeAssert.ok(runs <= 10, "The timer never stopped.");
      await box.timer();
    }
    NodeAssert.equal(box.githubCalls().filter((line) => line.startsWith("start")).length, 2);
    NodeAssert.equal(box.refsForGitHub(), "");
    NodeAssert.match(
      box.last().reason,
      /No Mac, instabox box or GitHub could run the checks.*Mac: .*Boxes: .*GitHub: 2 runs tonight ended without a decision/,
    );
    NodeAssert.equal(NodeFS.readdirSync(box.at("maintenance-failures")).length, 1);
    NodeAssert.equal(box.published(), false);
  },
);

NodeTest.test(
  "GitHub gets no merge after 5:00 AM, and one still running at 7:00 AM ends the night loudly",
  posix,
  async (t) => {
    const late = await nightForGitHub(t, "waiting", 5);
    const refused = await late.timer();
    NodeAssert.match(refused.log, /GitHub: after 5:00 AM a run would end too late/);
    NodeAssert.deepEqual(late.githubCalls(), []);

    const slow = await nightForGitHub(t, "waiting", 4);
    await slow.timer();
    NodeAssert.equal(slow.githubCalls().length, 1);
    slow.moveClockTo(7);
    await slow.timer();
    NodeAssert.equal(slow.last().gaveUp, true);
    NodeAssert.match(slow.last().reason, /Mac: .*Boxes: .*GitHub: no result by 7:00 AM/);
    NodeAssert.equal(slow.refsForGitHub(), "");
    NodeAssert.equal(NodeFS.readdirSync(slow.at("maintenance-failures")).length, 1);
  },
);

NodeTest.test(
  "a main that moved while GitHub tested is merged in and tested again before anything is published",
  posix,
  async (t) => {
    const box = await nightForGitHub(t, "waiting");
    await box.timer();
    box.onlyGitHub("passed");
    await box.timer();
    await approveReview(box, "agent-2");
    const newer = box.moveMain();
    box.onlyGitHub("waiting");
    const handed = await box.agent("agent-2", "publish");
    NodeAssert.match(handed.stderr, /GitHub tests this merge now/);
    NodeAssert.equal(box.githubCalls().filter((line) => line.startsWith("start")).length, 2);
    NodeAssert.equal(box.mainNow(), newer);
    box.onlyGitHub("passed");
    await box.timer();
    NodeAssert.notEqual(box.mainNow(), newer);
    NodeAssert.equal(box.shared(), "nuko and upstream");
  },
);

NodeTest.test(
  "a late timer start leaves a night that gave up alone, and a start by hand continues it",
  posix,
  async (t) => {
    const box = await night(t, 7);
    await box.firstAgentStops();
    await box.timer();
    NodeAssert.equal(box.last().gaveUp, true);
    const asked = box.fnmCalls().length;
    const late = await box.timer();
    NodeAssert.match(late.log, /^skipped: .*already finished \(failed/m);
    NodeAssert.equal(box.fnmCalls().length, asked);

    write(box.online, "");
    await box.byHand();
    NodeAssert.equal(box.started(), 2);
  },
);

NodeTest.test(
  "a catch-up skips with its reason when the lock is not released in time",
  async (t) => {
    const root = tempDir(t, "nuko-lock-");
    const holder = new NodeSqlite.DatabaseSync(NodePath.join(root, "maintenance.sqlite"));
    t.after(() => holder.close());
    holder.exec("BEGIN EXCLUSIVE");
    let result;
    await job(root, "catch-up", async () => NodeAssert.fail("Ran while locked."), {
      lockWaitMs: 300,
      observe: (seen) => (result = seen),
    });
    NodeAssert.equal(result.status, "skipped");
    NodeAssert.match(
      NodeFS.readFileSync(result.logPath, "utf8"),
      /^skipped: Another maintenance job is running, and still was after/m,
    );
  },
);

NodeTest.test(
  "a missing Node is installed at its exact version and the default stays",
  posix,
  (t) => {
    const home = tempDir(t, "nuko-node-");
    const fnmDir = NodePath.join(home, ".local/share/fnm");
    const calls = NodePath.join(home, "calls");
    const online = NodePath.join(home, "online");
    write(online, "");
    write(NodePath.join(fnmDir, "fnm"), fakeFnm(online, calls), 0o755);
    write(
      NodePath.join(home, "bin/mise"),
      `#!/bin/bash
if [[ "$1" == install ]]; then echo "mise $*" >> '${calls}'; touch '${home}/mise-has-it'; exit; fi
[[ -f '${home}/mise-has-it' ]] && echo '${home}/node'
`,
      0o755,
    );
    write(NodePath.join(home, "node"), "#!/bin/bash\necho 96.0.0\n", 0o755);
    const resolve = (version, system, path = process.env.PATH) =>
      NodeChildProcess.spawnSync(
        "bash",
        [
          "-c",
          'source "$1"; OSTYPE=$3; nuko_resolve_node "$2"',
          "nuko",
          NodePath.join(import.meta.dirname, "runtime.sh"),
          version,
          system,
        ],
        { encoding: "utf8", env: { HOME: home, PATH: path } },
      );
    const defaultLink = NodePath.join(fnmDir, "aliases/default");
    const installed = NodePath.join(fnmDir, `node-versions/v${newPin}/installation/bin/node`);
    NodeAssert.equal(resolve(newPin, "linux-gnu").stdout, `${installed}\n`);
    NodeAssert.equal(NodeFS.lstatSync(defaultLink, { throwIfNoEntry: false }), undefined);
    NodeFS.symlinkSync("/usr/local/own-default", defaultLink);
    NodeAssert.match(
      resolve("98.7.6", "linux-gnu").stdout,
      /v98\.7\.6\/installation\/bin\/node\n$/,
    );
    NodeAssert.equal(NodeFS.readlinkSync(defaultLink), "/usr/local/own-default");

    const mac = resolve("96.0.0", "darwin25", `${NodePath.join(home, "bin")}:/usr/bin:/bin`);
    NodeAssert.equal(mac.stdout, `${NodePath.join(home, "node")}\n`);
    NodeAssert.match(NodeFS.readFileSync(calls, "utf8"), /mise install node@96\.0\.0/);

    NodeFS.rmSync(NodePath.join(fnmDir, "fnm"));
    const refused = resolve("97.0.0", "linux-gnu");
    NodeAssert.equal(refused.status, 1);
    NodeAssert.match(
      refused.stderr,
      /Nuko needs Node 97\.0\.0 on \S+ and could not install it: fnm is not installed\.\n$/,
    );
  },
);

NodeTest.test("Windows gets the release's Node only when its SHA-256 matches", posix, (t) => {
  const root = tempDir(t, "nuko-windows-node-");
  const name = `node-v${newPin}-win-x64`;
  const release = NodePath.join(root, "dist", `v${newPin}`);
  write(NodePath.join(root, name, "node.exe"), "node");
  NodeFS.mkdirSync(release, { recursive: true });
  const archive = NodePath.join(release, `${name}.zip`);
  NodeChildProcess.execFileSync("tar", ["-cf", archive, "-C", root, name]);
  const hash = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(archive)).digest("hex");
  const sums = NodePath.join(release, "SHASUMS256.txt");
  const tools = NodePath.join(root, "tools");
  const install = () =>
    installWindowsNode(tools, newPin, "x64", `file://${NodePath.join(root, "dist")}`);
  write(sums, `${"0".repeat(64)}  ${name}.zip\n`);
  NodeAssert.throws(install, /does not match the SHA-256/);
  NodeAssert.deepEqual(NodeFS.readdirSync(tools), []);
  write(sums, `${"1".repeat(64)}  other.zip\n${hash}  ${name}.zip\n`);
  install();
  NodeAssert.deepEqual(NodeFS.readdirSync(tools), [name]);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(tools, name, "node.exe"), "utf8"), "node");
});
