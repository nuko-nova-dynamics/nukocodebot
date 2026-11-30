// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off - Local ACP fixture for linked worker move proofs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

export const workerMoveAgentPath = import.meta.filename;

const root = process.argv[2]!;
const id = NodeCrypto.randomUUID();
const model = "p40-fixture";
type Pair = { name: string; value: string };
interface Server {
  name: string;
  url?: string;
  headers?: Pair[];
  env?: Pair[];
}
interface Session {
  cwd: string;
  mcpServers: Server[];
  role?: string;
  cancelled?: boolean;
}
let session: Session;
const write = (file: string, value: unknown) => {
  NodeFS.writeFileSync(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
  NodeFS.renameSync(file + ".tmp", file);
};
const file = (name: string) => NodePath.join(root, name);
const send = (response: object) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\n");

async function call(name: string, args: unknown) {
  const mcp = session.mcpServers.find((server) => server.name === "t3-code");
  if (mcp === undefined) throw new Error("No fixture MCP endpoint.");
  const env = Object.fromEntries(mcp.env?.map((entry) => [entry.name, entry.value]) ?? []);
  const endpoint = mcp.url ?? env.T3_ACP_MCP_ENDPOINT!;
  if (!["localhost", "127.0.0.1"].includes(new URL(endpoint).hostname))
    throw new Error("Expected loopback MCP.");
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    authorization:
      env.T3_ACP_MCP_AUTHORIZATION ??
      mcp.headers?.find((entry) => entry.name.toLowerCase() === "authorization")?.value ??
      "",
  };
  const post = async (object: object) =>
    fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...object }),
      signal: AbortSignal.timeout(100_000),
    });
  const parse = async (response: Response) => {
    const text = await response.text();
    return JSON.parse(
      text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6) ?? text,
    );
  };
  const init = await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "p40-fixture", version: "1" },
    },
  });
  if (!init.ok) throw new Error(`Fixture MCP initialize returned HTTP ${init.status}.`);
  const initialized = await parse(init);
  const mcpId = init.headers.get("mcp-session-id");
  if (mcpId !== null) headers["mcp-session-id"] = mcpId;
  headers["mcp-protocol-version"] = initialized.result.protocolVersion;
  await (await post({ method: "notifications/initialized" })).text();
  const response = await post({ id: 2, method: "tools/call", params: { name, arguments: args } });
  if (!response.ok) throw new Error(`Fixture MCP call returned HTTP ${response.status}.`);
  const { result, error } = await parse(response);
  if (error !== undefined) return { error };
  return {
    isError: result.isError ?? false,
    value:
      result.structuredContent ??
      result.content?.map(({ text }: { text: string }) => JSON.parse(text))[0],
  };
}

async function serveBot() {
  write(file("bot.ready"), { id });
  const command = file("bot.command");
  while (!session.cancelled && !NodeFS.existsSync(file("bot.release"))) {
    if (NodeFS.existsSync(command)) {
      const request = JSON.parse(NodeFS.readFileSync(command, "utf8"));
      NodeFS.unlinkSync(command);
      try {
        write(file(request.id), await call(request.tool, request.args));
      } catch (error) {
        write(file(request.id), { fixtureError: String(error) });
      }
    }
    await NodeTimersPromises.setTimeout(40);
  }
}

interface Params {
  sessionId?: string;
  cwd: string;
  mcpServers?: Server[];
  prompt?: Array<{ type: string; text?: string }>;
}
async function handle(method: string, params: Params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { embeddedContext: true } },
        authMethods: [],
        agentInfo: { name: "p40-fixture", version: "1" },
      };
    case "session/new":
      session = { cwd: params.cwd, mcpServers: params.mcpServers ?? [] };
      return {
        sessionId: id,
        models: {
          currentModelId: model,
          availableModels: [{ modelId: model, name: "Move fixture" }],
        },
      };
    case "session/prompt": {
      const text =
        params.prompt?.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ??
        "";
      if (text.includes("Stored conversation (quoted history):")) {
        write(file("destination.ready"), { id, cwd: session.cwd, text });
        while (!session.cancelled && !NodeFS.existsSync(file("destination.release")))
          await NodeTimersPromises.setTimeout(40);
      } else if (text.includes("P40_HOLD_WORKER")) {
        write(file("active.ready"), { id, cwd: session.cwd });
        while (!session.cancelled && !NodeFS.existsSync(file("active.release")))
          await NodeTimersPromises.setTimeout(40);
      } else if (text.includes("P40 worker original request.")) {
        write(file("worker.ready"), { id, cwd: session.cwd });
      } else if (text.includes("P40_CHIEF_CONTROL")) {
        await serveBot();
      }
      if (session.cancelled) return { stopReason: "cancelled" };
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "P40 fixture saved the work." },
          },
        },
      });
      return { stopReason: "end_turn" };
    }
    case "session/close":
    case "session/cancel":
      session.cancelled = true;
      return {};
    case "session/set_model":
    case "session/set_mode":
    case "authenticate":
      return {};
    default:
      throw new Error(`Unknown fixture method ${method}`);
  }
}

if (import.meta.main) {
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    if (typeof request.method !== "string") return;
    void handle(request.method, request.params ?? {}).then(
      (result) => {
        if (request.id != null) send({ id: request.id, result });
      },
      (error) => {
        if (request.id != null)
          send({ id: request.id, error: { code: -32603, message: String(error) } });
      },
    );
  });
}
