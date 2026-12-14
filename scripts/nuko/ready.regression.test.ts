// oxlint-disable effecttsgo/node-builtin-import -- Runs a local HTTP server that answers as a starting Nuko server does.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it } from "vite-plus/test";

import { ready } from "./maintenance.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0)) step();
});

type Phase = "starting" | "ready" | "gone";

async function startingServer(phase: (time: number) => Phase) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-ready-"));
  NodeFS.mkdirSync(NodePath.join(root, "userdata"));
  cleanup.push(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  let time = 0;
  const server = NodeHttp.createServer((request, response) => {
    const now = phase(time);
    if (now === "gone") {
      request.socket.destroy();
      return;
    }
    if (now === "ready") {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    response
      .writeHead(503, { "content-type": "application/json" })
      .end(JSON.stringify({ status: "starting", migration: { current: 1, total: 5 } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  const runtime = NodePath.join(root, "userdata", "server-runtime.json");
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
      if (phase(time) === "ready" && !NodeFS.existsSync(runtime))
        NodeFS.writeFileSync(
          runtime,
          JSON.stringify({ pid: 4242, port, startedAt: "2026-12-14T00:00:00.000Z" }),
        );
    },
  };
  return { root, port, clock, elapsed: () => time };
}

// Regression for #110
it("#110 waits for a server that reports migrations for longer than the idle window", async () => {
  const server = await startingServer((time) => (time < 120_000 ? "starting" : "ready"));
  await ready(server.root, (runtime) => runtime.pid === 4242, {
    port: server.port,
    ...server.clock,
  });
  expect(server.elapsed()).toBeGreaterThanOrEqual(120_000);
});

// Regression for #110
it("#110 fails a server that stops answering once the idle window passes", async () => {
  const server = await startingServer((time) => (time < 60_000 ? "starting" : "gone"));
  await expect(
    ready(server.root, () => true, { port: server.port, ...server.clock }),
  ).rejects.toThrow("The Nuko server did not become ready.");
  expect(server.elapsed()).toBeGreaterThan(60_000 + 44_000);
  expect(server.elapsed()).toBeLessThan(60_000 + 46_000);
});

// Regression for #110
it("#110 fails a server that keeps reporting progress past the hard limit", async () => {
  const server = await startingServer(() => "starting");
  await expect(
    ready(server.root, () => true, { port: server.port, limitMs: 180_000, ...server.clock }),
  ).rejects.toThrow("The Nuko server did not become ready.");
  expect(server.elapsed()).toBeGreaterThanOrEqual(180_000);
  expect(server.elapsed()).toBeLessThan(181_000);
});
