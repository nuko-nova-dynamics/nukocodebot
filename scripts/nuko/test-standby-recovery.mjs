import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import { dropMemoryEnv } from "../../packages/shared/src/memoryEnv.ts";
import * as NodeURL from "node:url";

// Run on the project's pinned Node: node scripts/nuko/test-standby-recovery.mjs
const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-standby-recovery-"));
const repo = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
const cli = NodePath.join(repo, "apps/server/src/bin.ts");
const children = [];
const sockets = [];
const listeners = [];
const actualPorts = [];
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  });
}
const fixtureModel = "p7-proof-text";
const prompts = [];
const memory = await listen((request, response) => {
  response.setHeader("content-type", "application/json");
  if (request.url.includes("chat/completions")) {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const prompt = JSON.parse(Buffer.concat(chunks).toString("utf8")).messages[0].content;
      prompts.push(prompt);
      const summary = prompt.includes("answering Alex from standby")
        ? "The saved answer is seven."
        : "The chat remembers that the answer is seven.";
      response.end(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary }) } }] }),
      );
    });
    return;
  }
  response.end(
    JSON.stringify({ results: [{ id: "memory-proof", text: "The shared memory says seven." }] }),
  );
});
const inherited = { ...process.env };
dropMemoryEnv(inherited);
const env = {
  ...inherited,
  NUKO_HINDSIGHT_URL: `http://127.0.0.1:${memory.address().port}/`,
  NUKO_HINDSIGHT_SHARED_BANK: "shared",
  NUKO_HINDSIGHT_BANK_PREFIX: "proof-",
  T3CODE_LOG_LEVEL: "Warn",
};

async function listen(handler) {
  const instance = NodeHttp.createServer(handler);
  listeners.push(instance);
  instance.listen(0, "127.0.0.1");
  await NodeEvents.once(instance, "listening");
  return instance;
}
async function reservePort() {
  const server = await listen((_req, res) => res.end());
  const { port } = server.address();
  server.close();
  return port;
}
async function until(condition, duration = 30000) {
  const deadline = Date.now() + duration;
  let last;
  while (Date.now() < deadline) {
    try {
      const result = await condition();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await NodeTimersPromises.setTimeout(250);
  }
  throw new Error("Proof did not reach the expected condition", { cause: last });
}
async function start(name, previous) {
  const base = previous?.base ?? (await NodeFSP.mkdtemp(NodePath.join(scratch, name + "-")));
  if (!previous) {
    await NodeFSP.mkdir(NodePath.join(base, "userdata"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(base, "userdata", "settings.json"),
      JSON.stringify({
        linkedEnvironmentsEnabled: true,
        nukoOwner: { name: "Alex", pronouns: "he" },
        textGenerationModelSelection: { instanceId: fixtureModel, model: fixtureModel },
        textGenerators: {
          [fixtureModel]: {
            kind: "openaiCompatible",
            baseUrl: `http://127.0.0.1:${memory.address().port}/v1`,
            apiKey: "local-fixture-key",
            enabled: true,
          },
        },
      }),
    );
  }
  const port = previous ? Number(new URL(previous.origin).port) : await reservePort();
  actualPorts.push(port);
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      cli,
      "serve",
      "--base-dir",
      base,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
      "--dev-url",
      `http://127.0.0.1:${port}`,
    ],
    { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(child);
  const creation = { pid: child.pid, port };
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  const origin = `http://127.0.0.1:${port}`;
  try {
    const descriptor = await until(async () => {
      if (child.exitCode !== null) throw new Error("Server exited");
      const response = await fetch(origin + "/.well-known/t3/environment");
      return response.ok ? await response.json() : undefined;
    }, 25000);
    const token = NodeChildProcess.execFileSync(
      process.execPath,
      [cli, "auth", "session", "issue", "--base-dir", base, "--token-only"],
      { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const post = async (path, body) => {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok)
        throw new Error(
          `${path} returned ${response.status}: ${(await response.text()).slice(0, 300)}`,
        );
      return response.json();
    };
    const { ticket } = await post("/api/auth/websocket-ticket/rpc");
    const socket = new WebSocket(
      origin.replace(/^http/, "ws") +
        "/ws?orchestrationProtocol=2&wsTicket=" +
        encodeURIComponent(ticket),
    );
    sockets.push(socket);
    await Promise.race([
      NodeEvents.once(socket, "open"),
      NodeTimersPromises.setTimeout(5000).then(() => {
        throw new Error("WS did not open");
      }),
    ]);
    let next = 0;
    const rpc = async (tag, payload) => {
      const id = String(++next);
      const { promise, resolve, reject } = Promise.withResolvers();
      const callback = (event) => {
        const frame = JSON.parse(event.data);
        if (frame._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
        if (frame._tag !== "Exit" || String(frame.requestId) !== id) return;
        if (frame.exit._tag === "Success") resolve(frame.exit.value);
        else reject(new Error(`${tag}: ${JSON.stringify(frame.exit)}`));
      };
      socket.addEventListener("message", callback);
      const alarm = setTimeout(() => reject(new Error(`${tag} timed out`)), 45000);
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      try {
        return await promise;
      } finally {
        clearTimeout(alarm);
        socket.removeEventListener("message", callback);
      }
    };
    return { base, origin, descriptor, post, rpc, child };
  } catch (error) {
    console.error("Startup failed", creation, log.slice(-8000));
    throw error;
  }
}
async function makeProxy(target) {
  let mode = "open";
  let oneConfirm = false;
  let blockedHandBacks = 0;
  const server = await listen((req, res) => {
    const parts = [];
    req.on("data", (part) => parts.push(part));
    req.on("end", () => {
      const bytes = Buffer.concat(parts);
      const copy = req.url.includes("/api/nuko/standby/copy/v1");
      const operation = copy ? JSON.parse(bytes.toString()).op : null;
      if (mode === "bad-gateway") {
        res.writeHead(502).end("Bad Gateway");
        return;
      }
      if (
        mode === "offline" ||
        (mode === "one-confirm" && copy && (operation !== "confirm" || oneConfirm))
      ) {
        if (operation === "handBack") blockedHandBacks++;
        res.destroy();
        return;
      }
      if (mode === "one-confirm" && operation === "confirm") oneConfirm = true;
      const upstream = NodeHttp.request(
        new URL(req.url, target.origin),
        { method: req.method, headers: req.headers },
        (upstreamResponse) => {
          res.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
          upstreamResponse.pipe(res);
        },
      );
      upstream.on("error", () => res.destroy());
      upstream.end(bytes);
    });
  });
  return {
    url: "http://127.0.0.1:" + server.address().port,
    setMode(value) {
      mode = value;
    },
    get blockedHandBacks() {
      return blockedHandBacks;
    },
  };
}
async function link(source, target, url = target.origin) {
  const { credential } = await target.post("/api/auth/pairing-token", {
    purpose: "peer-link",
    access: "read-only",
  });
  return source.rpc("peerLinks.link", { url, access: "read-only", pairingCode: credential });
}
try {
  const [home, standby] = await Promise.all([start("home"), start("standby")]);
  const h = home.descriptor.environmentId;
  const s = standby.descriptor.environmentId;
  NodeAssert.notEqual(h, s);
  console.log("Two independent Nuko servers are up", actualPorts);
  const homeRoute = await makeProxy(home);
  const standbyRoute = await makeProxy(standby);
  await link(home, standby, standbyRoute.url);
  const { threadId } = await home.rpc("bot.create", {
    title: "P7 smoke bot",
    instructions: "",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    nukoChain: { title: "Verification" },
  });
  const botThreadId = threadId;
  await home.rpc("bot.files.write", { threadId, contents: "Home instructions used in P7 proof." });
  const choose = { botThreadId, standbyEnvironmentId: s, serviceInstalled: true };
  await link(standby, home, homeRoute.url);
  const chosen = await home.rpc("nuko.standby.set", choose);
  NodeAssert.equal(chosen.status, "not-ready");
  NodeAssert.equal(chosen.approval, "pending");
  NodeAssert.equal(chosen.reason, null);
  NodeAssert.equal(chosen.copyReady, true);
  NodeAssert.ok(chosen.enrollmentId);
  NodeAssert.ok(chosen.approvalCheckedAt);
  NodeAssert.equal(chosen.homeEnvironmentId, h);
  NodeAssert.equal(chosen.standbyEnvironmentId, s);
  NodeAssert.ok(chosen.lastCopiedAt);
  const db = new NodeSqlite.DatabaseSync(
    NodePath.join(standby.base, "userdata", "statev2.sqlite"),
    { readOnly: true },
  );
  const ref = { homeEnvironmentId: h, botThreadId };
  NodeAssert.equal((await standby.rpc("nuko.standby.chat.list", {})).copies.length, 0);
  const pending = (await standby.rpc("nuko.standby.enrollments.list", {})).enrollments[0];
  const message = { ...ref, messageId: NodeCrypto.randomUUID(), text: "What is the saved answer?" };
  await NodeAssert.rejects(standby.rpc("nuko.standby.chat.send", message), /no usable copy/i);
  const approval = await standby.rpc("nuko.standby.enrollments.decide", {
    ...ref,
    enrollmentId: pending.enrollmentId,
    approved: true,
  });
  NodeAssert.equal(approval.status, "approved");
  // Home hears the approval in the standby's answer to its next copy check, once a minute.
  const ready = await until(async () => {
    const status = await home.rpc("nuko.standby.get", { botThreadId });
    return status.status === "ready" && status.approval === "approved" ? status : false;
  }, 75000);
  NodeAssert.equal(ready.reason, null);
  NodeAssert.equal(ready.enrollmentId, chosen.enrollmentId);
  NodeAssert.ok(Date.parse(ready.approvalCheckedAt) > Date.parse(approval.decidedAt));
  console.log("Verified home reports the standby ready only after the standby approves it.");
  await NodeAssert.rejects(standby.rpc("nuko.standby.chat.send", message), /waiting/i);
  NodeAssert.equal((await home.rpc("nuko.standby.chat.get", ref)).state, "home");
  homeRoute.setMode("bad-gateway");
  standbyRoute.setMode("offline");
  const homeExited = NodeEvents.once(home.child, "exit");
  home.child.kill("SIGTERM");
  await homeExited;
  const initialWait = await standby.rpc("nuko.standby.chat.get", ref);
  NodeAssert.equal(initialWait.state, "waiting");
  await until(async () => {
    const view = await standby.rpc("nuko.standby.chat.get", ref);
    NodeAssert.notEqual(view.state, "unavailable", view.reason);
    return view.state === "ready";
  }, 52000);
  console.log("Verified the standby becomes ready behind an HTTP 502 after the admission window.");
  const receipts = await Promise.all([
    standby.rpc("nuko.standby.chat.send", message),
    standby.rpc("nuko.standby.chat.send", message),
  ]);
  NodeAssert.ok(receipts.every((receipt) => receipt.messageId === message.messageId));
  const answered = await until(async () => {
    const view = await standby.rpc("nuko.standby.chat.get", ref);
    const exchange = view.exchanges[0];
    if (exchange?.status === "failed") throw new Error("The standby model failed");
    return exchange?.status === "answered" ? view : false;
  });
  NodeAssert.equal(answered.exchanges.length, 1);
  NodeAssert.equal(answered.exchanges[0].reply, "The saved answer is seven.");
  NodeAssert.equal(answered.exchanges[0].memoryUnavailable, false);
  NodeAssert.ok(
    prompts.some(
      (prompt) =>
        prompt.includes("Home instructions used in P7 proof.") &&
        prompt.includes("The shared memory says seven."),
    ),
  );
  const restarted = await start("home", home);
  NodeAssert.equal((await restarted.rpc("nuko.standby.chat.get", ref)).state, "home");
  homeRoute.setMode("one-confirm");
  await until(() => homeRoute.blockedHandBacks > 0, 25000);
  const records = () =>
    db.prepare("SELECT hand_back_id, sealed FROM nuko_standby_chat ORDER BY rowid").all();
  const [sealed] = records();
  NodeAssert.equal(sealed.sealed, 1);
  homeRoute.setMode("offline");
  await until(
    async () => (await standby.rpc("nuko.standby.chat.get", ref)).state === "serving",
    55000,
  );
  const second = {
    ...message,
    messageId: NodeCrypto.randomUUID(),
    text: "A second message after home went quiet again.",
  };
  await standby.rpc("nuko.standby.chat.send", second);
  const sealedAndOpen = records();
  NodeAssert.equal(sealedAndOpen.length, 2);
  NodeAssert.equal(sealedAndOpen[0].hand_back_id, sealed.hand_back_id);
  NodeAssert.equal(sealedAndOpen[0].sealed, 1);
  NodeAssert.equal(sealedAndOpen[1].sealed, 0);
  NodeAssert.notEqual(sealedAndOpen[1].hand_back_id, sealed.hand_back_id);
  console.log(
    "Verified a failed hand-back leaves the old journal sealed and a new outage gets a fresh journal.",
  );
  const homeDb = new NodeSqlite.DatabaseSync(
    NodePath.join(home.base, "userdata", "statev2.sqlite"),
    {
      readOnly: true,
    },
  );
  const session = () =>
    homeDb.prepare("SELECT reverse_session_id FROM nuko_standby_home WHERE bot = ?").get(threadId)
      .reverse_session_id;
  const oldSession = session();
  homeRoute.setMode("open");
  standbyRoute.setMode("open");
  await Promise.all([
    link(standby, restarted, homeRoute.url),
    link(restarted, standby, standbyRoute.url),
  ]);
  const returned = await until(async () => {
    const view = await restarted.rpc("nuko.standby.chat.get", ref);
    return view.exchanges.length === 2 && session() !== oldSession ? view : false;
  }, 40000);
  NodeAssert.deepEqual(
    returned.exchanges.map((x) => x.messageId),
    [message.messageId, second.messageId],
  );
  NodeAssert.equal(returned.exchanges[0].reply, "The saved answer is seven.");
  const receipt = await standby.rpc("nuko.standby.chat.send", message);
  NodeAssert.deepEqual(receipt, { status: "returned", messageId: message.messageId });
  NodeAssert.equal((await restarted.rpc("nuko.standby.chat.get", ref)).exchanges.length, 2);
  console.log(
    "Verified both journals returned once in order after re-pairing both links; retry returns a delivered receipt.",
  );
  homeDb.close();
  const revoked = await standby.rpc("nuko.standby.enrollments.decide", {
    ...ref,
    enrollmentId: pending.enrollmentId,
    approved: false,
  });
  NodeAssert.equal(revoked.status, "declined");
  NodeAssert.equal((await standby.rpc("nuko.standby.chat.list", {})).copies.length, 0);
  await NodeAssert.rejects(
    standby.rpc("nuko.standby.chat.send", { ...message, messageId: NodeCrypto.randomUUID() }),
    /no usable copy/i,
  );
  await link(restarted, standby, standbyRoute.url);
  const disarmed = await restarted.rpc("nuko.standby.set", {
    ...choose,
    standbyEnvironmentId: null,
  });
  NodeAssert.equal(disarmed.status, "none");
  NodeAssert.equal(
    db.prepare("SELECT 1 FROM nuko_standby_copy WHERE enrollment_id = ?").get(pending.enrollmentId),
    undefined,
  );
  console.log("Verified home can retire the old copy after replacing its link credential.");
  db.close();
} finally {
  for (const ws of sockets) ws.close();
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      await Promise.race([NodeEvents.once(child, "exit"), NodeTimersPromises.setTimeout(8000)]);
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = NodeEvents.once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  for (const listener of listeners) {
    listener.closeAllConnections();
    listener.close();
  }
  console.log(
    "Stopped server PIDs",
    children.map(({ pid }) => pid),
  );
  await NodeFSP.rm(scratch, { recursive: true, force: true });
}
