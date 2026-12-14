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

function home() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-ready-"));
  NodeFS.mkdirSync(NodePath.join(root, "userdata"));
  cleanup.push(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function migratingServer(root: string, migrateMs: number) {
  const begun = Date.now();
  const server = NodeHttp.createServer((_request, response) => {
    const elapsed = Date.now() - begun;
    if (elapsed >= migrateMs) {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    const current = Math.min(5, 1 + Math.floor(elapsed / (migrateMs / 5)));
    response
      .writeHead(503, { "content-type": "application/json" })
      .end(JSON.stringify({ status: "starting", migration: { current, total: 5 } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const publish = setTimeout(
    () =>
      NodeFS.writeFileSync(
        NodePath.join(root, "userdata", "server-runtime.json"),
        JSON.stringify({ pid: 4242, port, startedAt: new Date().toISOString() }),
      ),
    migrateMs,
  );
  cleanup.push(() => {
    clearTimeout(publish);
    server.close();
  });
  return port;
}

async function silentPort() {
  const server = NodeHttp.createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

// Regression for #110
it("#110 waits for a server that reports migrations for longer than the idle window", async () => {
  const root = home();
  const port = await migratingServer(root, 1_500);
  const begun = Date.now();
  await ready(root, (runtime) => runtime.pid === 4242, { port, idleMs: 600, limitMs: 10_000 });
  expect(Date.now() - begun).toBeGreaterThanOrEqual(1_500);
});

// Regression for #110
it("#110 fails a server that never answers once the idle window passes", async () => {
  const root = home();
  const port = await silentPort();
  const begun = Date.now();
  await expect(ready(root, () => true, { port, idleMs: 600, limitMs: 10_000 })).rejects.toThrow(
    "The Nuko server did not become ready.",
  );
  expect(Date.now() - begun).toBeLessThan(5_000);
});

// Regression for #110
it("#110 fails a server that keeps reporting progress past the hard ceiling", async () => {
  const root = home();
  const port = await migratingServer(root, 60_000);
  const begun = Date.now();
  await expect(ready(root, () => true, { port, idleMs: 600, limitMs: 1_500 })).rejects.toThrow(
    "The Nuko server did not become ready.",
  );
  expect(Date.now() - begun).toBeLessThan(5_000);
});
