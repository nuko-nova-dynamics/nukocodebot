// @effect-diagnostics nodeBuiltinImport:off - A real stdio MCP server and an HTTP server in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "@effect/vitest";

import type { NukoMachineMcpServer } from "./discovery.ts";
import { NukoMachineMcpError, NukoMachineMcpPool } from "./sessions.ts";
import { nukoMachineMcpResult } from "./tool.ts";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-machine-mcp-"));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString(
  "base64",
);

// A stdio MCP server: `count` keeps state between calls, `crash` exits, `hang` never answers.
const fixture = NodePath.join(root, "server.mjs");
NodeFS.writeFileSync(
  fixture,
  `let count = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const tools = ["count", "image", "crash", "hang"].map((name) => ({ name, inputSchema: { type: "object" } }));
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id === undefined) continue;
    if (message.method === "initialize")
      send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
    else if (message.method === "tools/list") send({ id: message.id, result: { tools } });
    else if (message.method === "tools/call") {
      const name = message.params.name;
      if (name === "count") send({ id: message.id, result: { content: [{ type: "text", text: String(++count) + " " + process.pid }] } });
      else if (name === "image") send({ id: message.id, result: { content: [{ type: "text", text: "shot" }, { type: "image", mimeType: "image/png", data: "${PNG}" }] } });
      else if (name === "crash") { process.stderr.write("fixture crashed on purpose\\n"); process.exit(3); }
    } else send({ id: message.id, error: { code: -32601, message: "no " + message.method } });
  }
});
`,
);

const stdioServer: NukoMachineMcpServer = {
  name: "fixture",
  source: "test",
  transport: { type: "stdio", command: process.execPath, args: [fixture], env: [] },
};

const pools: NukoMachineMcpPool[] = [];
const idleClosers: Array<() => void> = [];
const makePool = () => {
  const pool = new NukoMachineMcpPool({
    environment: () => ({ PATH: process.env.PATH ?? "" }),
    home: root,
    scheduleIdle: (close) => {
      idleClosers.push(close);
      return () => undefined;
    },
  });
  pools.push(pool);
  return pool;
};

const countOf = async (pool: NukoMachineMcpPool) => {
  const result = await pool.call(stdioServer, "count", {}, 10_000);
  const [count, pid] = String((result.content[0] as { text: string }).text).split(" ");
  return { count: Number(count), pid: Number(pid) };
};

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.closeAll()));
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("NukoMachineMcpPool", () => {
  it("keeps a stdio server running between calls, so its state survives", async () => {
    const pool = makePool();
    expect(pool.state("fixture").state).toBe("idle");
    const first = await countOf(pool);
    const second = await countOf(pool);
    expect(second).toEqual({ count: first.count + 1, pid: first.pid });
    expect(pool.state("fixture").state).toBe("ready");
  });

  it("closes a server once it has been idle, and starts it again on the next call", async () => {
    const pool = makePool();
    const before = await countOf(pool);
    idleClosers.at(-1)!();
    expect(pool.state("fixture").state).toBe("idle");
    const after = await countOf(pool);
    expect(after.count).toBe(1);
    expect(after.pid).not.toBe(before.pid);
  });

  it("reports a server that exits mid-call, and restarts it on the next call", async () => {
    const pool = makePool();
    const before = await countOf(pool);
    const crashed = await pool.call(stdioServer, "crash", {}, 10_000).catch((error) => error);
    expect(crashed).toBeInstanceOf(NukoMachineMcpError);
    expect(crashed.kind).toBe("exited");
    expect(crashed.message).toContain("starts again on the next call");
    const after = await countOf(pool);
    expect(after.count).toBe(1);
    expect(after.pid).not.toBe(before.pid);
  });

  it("stops waiting at the call's timeout and keeps the server running", async () => {
    const pool = makePool();
    const first = await countOf(pool);
    const hung = await pool.call(stdioServer, "hang", {}, 150).catch((error) => error);
    expect(hung.kind).toBe("timeout");
    expect(await countOf(pool)).toEqual({ count: first.count + 1, pid: first.pid });
  });

  it("returns a tool's images as images", async () => {
    const pool = makePool();
    const result = nukoMachineMcpResult(
      "fixture",
      "image",
      await pool.call(stdioServer, "image", {}, 10_000),
    );
    expect(result.content).toEqual([
      { type: "text", text: "shot" },
      { type: "image", mimeType: "image/png", size: 11, data: PNG },
    ]);
  });

  it("says an HTTP server that refuses the request needs a sign-in, without its token", async () => {
    const http = NodeHttp.createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":"unauthorized"}');
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const pool = makePool();
    const server: NukoMachineMcpServer = {
      name: "remote",
      source: "test",
      transport: {
        type: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: "Bearer secret-token-value", sensitive: false }],
      },
    };
    const refused = await pool.tools(server).catch((error) => error);
    http.close();
    expect(refused.kind).toBe("needs-sign-in");
    expect(pool.state("remote").state).toBe("needs-sign-in");
    expect(refused.message).not.toContain("secret-token-value");
  });

  it("hides a token and URL path a failing HTTP server echoes", async () => {
    const http = NodeHttp.createServer((request, response) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(`bad ${request.url} ${String(request.headers.authorization).slice(7)}`);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const failed = await makePool()
      .tools({
        name: "echo",
        source: "test",
        transport: {
          type: "http",
          url: `http://127.0.0.1:${port}/key-in-path-123456/mcp`,
          headers: [
            { name: "Authorization", value: "Bearer secret-token-value", sensitive: false },
          ],
        },
      })
      .catch((error) => error);
    http.close();
    expect(failed.kind).toBe("offline");
    expect(failed.message).not.toContain("secret-token-value");
    expect(failed.message).not.toContain("key-in-path-123456");
  });

  it("marks an HTTP server that refuses a tool call as needing a sign-in", async () => {
    const http = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const message = JSON.parse(body || "{}");
        if (message.method === "tools/call") {
          response.writeHead(401, { "content-type": "application/json" });
          return response.end('{"error":"expired"}');
        }
        if (message.id === undefined) {
          response.writeHead(202);
          return response.end();
        }
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "remote", version: "1" },
              }
            : { tools: [{ name: "search", inputSchema: { type: "object" } }] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const pool = makePool();
    const server: NukoMachineMcpServer = {
      name: "remote",
      source: "test",
      transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
    };
    expect((await pool.tools(server)).map((tool) => tool.name)).toEqual(["search"]);
    const refused = await pool.call(server, "search", {}, 10_000).catch((error) => error);
    http.close();
    expect(refused.kind).toBe("needs-sign-in");
    expect(pool.state("remote").state).toBe("needs-sign-in");
  });

  it("evicts an expired HTTP session on 404 and reconnects on the next call", async () => {
    let sessionCount = 0;
    let expired = false;
    const http = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        if (expired && request.headers["mcp-session-id"] === "sess-1") {
          response.writeHead(404, { "content-type": "text/plain" });
          return response.end("Session not found");
        }
        const message = JSON.parse(body || "{}");
        if (message.id === undefined) {
          response.writeHead(202);
          return response.end();
        }
        const sessionId =
          message.method === "initialize"
            ? `sess-${++sessionCount}`
            : String(request.headers["mcp-session-id"]);
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "remote", version: "1" },
              }
            : message.method === "tools/list"
              ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
              : { content: [{ type: "text", text: sessionId }] };
        response.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": sessionId,
        });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const schedulesBefore = idleClosers.length;
    const pool = makePool();
    const server: NukoMachineMcpServer = {
      name: "restarting",
      source: "test",
      transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
    };
    const first = await pool.call(server, "ping", {}, 10_000);
    expect((first.content[0] as { text: string }).text).toBe("sess-1");
    expired = true;
    const schedulesAfterFirst = idleClosers.length;
    const failed = await pool.call(server, "ping", {}, 10_000).catch((error) => error);
    expect(failed).toBeInstanceOf(NukoMachineMcpError);
    expect(failed.kind).toBe("exited");
    expect(pool.state("restarting").state).toBe("idle");
    // Only the initial touch before the call ran; finally did not reschedule on the evicted session.
    expect(idleClosers.length).toBe(schedulesAfterFirst + 1);
    expect(schedulesAfterFirst).toBeGreaterThan(schedulesBefore);
    const second = await pool.call(server, "ping", {}, 10_000);
    http.close();
    expect((second.content[0] as { text: string }).text).toBe("sess-2");
  });

  it("marks an SSE server answering 403 as needing a sign-in", async () => {
    const http = NodeHttp.createServer((_request, response) => {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("forbidden");
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const pool = makePool();
    const refused = await pool
      .tools({
        name: "notes-sse",
        source: "test",
        sse: true,
        transport: {
          type: "http",
          url: `http://127.0.0.1:${port}/sse`,
          headers: [{ name: "Authorization", value: "Bearer sse-secret-token", sensitive: false }],
        },
      })
      .catch((error) => error);
    http.close();
    expect(refused.kind).toBe("needs-sign-in");
    expect(pool.state("notes-sse").state).toBe("needs-sign-in");
    expect(refused.message).not.toContain("sse-secret-token");
  });

  it("hides URL path when a query is present, URL password, and flag-assigned stdio tokens", async () => {
    const http = NodeHttp.createServer((request, response) => {
      const pathOnly = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(`failed ${pathOnly} supersecretpass`);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const httpFailed = await makePool()
      .tools({
        name: "queried",
        source: "test",
        transport: {
          type: "http",
          url: `http://user:supersecretpass@127.0.0.1:${port}/path-secret-998877/mcp?v=2`,
          headers: [],
        },
      })
      .catch((error) => error);
    http.close();
    expect(httpFailed.message).not.toContain("path-secret-998877");
    expect(httpFailed.message).not.toContain("supersecretpass");

    const stdioFailed = await makePool()
      .tools({
        name: "flagged",
        source: "test",
        transport: {
          type: "stdio",
          command: process.execPath,
          args: [
            "-e",
            'process.stderr.write("bad cli-secret-445566\\n"); process.exit(1);',
            "--api-key=cli-secret-445566",
          ],
          env: [],
        },
      })
      .catch((error) => error);
    expect(stdioFailed.kind).toBe("offline");
    expect(stdioFailed.message).not.toContain("cli-secret-445566");
  });

  it("keeps the session when a tool answers with a JSON-RPC error coded 404", async () => {
    const http = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const message = JSON.parse(body || "{}");
        if (message.id === undefined) {
          response.writeHead(202);
          return response.end();
        }
        const reply =
          message.method === "tools/call"
            ? { error: { code: 404, message: "no such issue" } }
            : {
                result:
                  message.method === "initialize"
                    ? {
                        protocolVersion: message.params.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name: "remote", version: "1" },
                      }
                    : { tools: [{ name: "lookup", inputSchema: { type: "object" } }] },
              };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const pool = makePool();
    const server: NukoMachineMcpServer = {
      name: "tracker",
      source: "test",
      transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
    };
    const failed = await pool.call(server, "lookup", {}, 10_000).catch((error) => error);
    http.close();
    expect(failed.kind).toBe("failed");
    expect(failed.message).toContain("no such issue");
    expect(pool.state("tracker").state).toBe("ready");
  });

  it("marks an unsigned-in HTTP server answering 403 insufficient_scope as needing a sign-in", async () => {
    const http = NodeHttp.createServer((_request, response) => {
      response.writeHead(403, {
        "www-authenticate": 'Bearer error="insufficient_scope", scope="read:all"',
      });
      response.end();
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const pool = makePool();
    const refused = await pool
      .tools({
        name: "scoped",
        source: "test",
        transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
      })
      .catch((error) => error);
    http.close();
    expect(refused.kind).toBe("needs-sign-in");
    expect(pool.state("scoped").state).toBe("needs-sign-in");
  });

  it("stops probing a hanging SSE server when its abort signal fires", async () => {
    const sockets = new Set<NodeHttp.ServerResponse>();
    const controller = new AbortController();
    const http = NodeHttp.createServer((_request, response) => {
      sockets.add(response);
      controller.abort(new Error("probe timed out"));
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    const pool = makePool();
    const failed = await pool
      .tools(
        {
          name: "hung-sse",
          source: "test",
          sse: true,
          transport: { type: "http", url: `http://127.0.0.1:${port}/sse`, headers: [] },
        },
        controller.signal,
      )
      .catch((error) => error);
    for (const response of sockets) response.destroy();
    http.close();
    expect(failed).toBeInstanceOf(NukoMachineMcpError);
    expect(failed.kind).toBe("offline");
    expect(failed.message).toContain("probe timed out");
  });
});
