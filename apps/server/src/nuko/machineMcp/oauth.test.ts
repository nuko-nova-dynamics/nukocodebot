// oxlint-disable effecttsgo/node-builtin-import -- A fake OAuth server and MCP server on loopback, and a temporary token folder.
// oxlint-disable effecttsgo/global-fetch -- Plays the browser that follows the sign-in redirect.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";

import type { NukoMachineMcpServer } from "./discovery.ts";
import { NukoMcpOAuthStore } from "./oauth.ts";
import { NukoMachineMcpPool } from "./sessions.ts";

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-mcp-oauth-"));
const issued = new Set<string>();
let tokenCount = 0;
let expireNext = false;
let refreshGrants = 0;
let registrations = 0;
let echoRefreshToken = false;
// A rotating authorization server: each authorization code and refresh token works once.
const redeemedCodes = new Set<string>();
const refreshTokens = new Set<string>();
const body = (request: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => resolve(text));
  });
const json = (response: NodeHttp.ServerResponse, status: number, value: unknown) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

// One loopback server plays both the authorization server and the OAuth-protected MCP server.
const http = NodeHttp.createServer(async (request, response) => {
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const url = new URL(request.url ?? "/", base);
  if (url.pathname === "/custom-sse-metadata")
    return json(response, 200, { resource: `${base}/sse`, authorization_servers: [base] });
  if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
    if (url.pathname.endsWith("/sse")) return json(response, 404, {});
    return json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
  }
  if (url.pathname.startsWith("/.well-known/oauth-authorization-server"))
    return json(response, 200, {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  if (url.pathname === "/register") registrations++;
  if (url.pathname === "/register")
    return json(response, 201, { ...JSON.parse(await body(request)), client_id: "nuko-client" });
  if (url.pathname === "/token") {
    const form = new URLSearchParams(await body(request));
    if (form.get("grant_type") === "authorization_code") {
      const code = form.get("code") ?? "";
      if (redeemedCodes.has(code)) return json(response, 400, { error: "invalid_grant" });
      redeemedCodes.add(code);
    }
    if (form.get("grant_type") === "refresh_token") {
      refreshGrants++;
      const presented = form.get("refresh_token") ?? "";
      if (echoRefreshToken)
        return json(response, 500, {
          error: "server_error",
          error_description: `could not refresh ${presented}`,
        });
      if (!refreshTokens.delete(presented)) return json(response, 400, { error: "invalid_grant" });
    }
    const access = `access-${++tokenCount}-value`;
    const refresh = `refresh-${tokenCount}-${form.get("grant_type")}`;
    issued.add(access);
    refreshTokens.add(refresh);
    return json(response, 200, {
      access_token: access,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refresh,
    });
  }
  if (url.pathname === "/sse") {
    if (request.method !== "GET") return response.writeHead(405).end();
    response.writeHead(401, {
      "www-authenticate": `Bearer resource_metadata="${base}/custom-sse-metadata"`,
    });
    return response.end();
  }
  if (url.pathname !== "/mcp") return json(response, 404, {});
  const bearer = request.headers.authorization?.slice("Bearer ".length) ?? "";
  if (!issued.has(bearer)) {
    response.writeHead(401, {
      "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    });
    return response.end();
  }
  const message = JSON.parse((await body(request)) || "{}");
  if (message.id === undefined) return response.writeHead(202).end();
  if (message.method === "tools/call" && expireNext) {
    expireNext = false;
    issued.delete(bearer);
    response.writeHead(401, {
      "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    });
    return response.end();
  }
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "notes", version: "1" },
        }
      : message.method === "tools/list"
        ? { tools: [{ name: "whoami", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "signed in as Julio" }] };
  return json(response, 200, { jsonrpc: "2.0", id: message.id, result });
});
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const port = (http.address() as { port: number }).port;

const store = new NukoMcpOAuthStore(NodePath.join(folder, "oauth"));
const pool = new NukoMachineMcpPool({
  environment: () => ({}),
  home: folder,
  scheduleIdle: () => () => undefined,
  oauth: store,
});
const server: NukoMachineMcpServer = {
  name: "notes",
  source: "test",
  transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
};

afterAll(async () => {
  await pool.closeAll();
  http.close();
  NodeFS.rmSync(folder, { recursive: true, force: true });
});

it("signs in once on this machine, keeps the grant here and refreshes it when it expires", async () => {
  const before = await pool.tools(server).catch((error) => error);
  expect(before.kind).toBe("needs-sign-in");
  expect(before.message).toContain("signIn");

  const link = new URL((await pool.startSignIn(server))!);
  expect(link.pathname).toBe("/authorize");
  // Julio approves: the authorization server sends the browser to Nuko's loopback callback.
  const callback = new URL(link.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "approved-code");
  callback.searchParams.set("state", link.searchParams.get("state")!);
  const landed = await fetch(callback);
  expect(landed.status).toBe(200);
  expect(pool.signedIn(server)).toBe(true);

  const first = await pool.call(server, "whoami", {}, 10_000);
  expect(first.content).toEqual([{ type: "text", text: "signed in as Julio" }]);

  // The access token expires: the SDK refreshes it here with the stored refresh token.
  expireNext = true;
  const refreshed = await pool.call(server, "whoami", {}, 10_000);
  expect(refreshed.content).toEqual([{ type: "text", text: "signed in as Julio" }]);
  const files = NodeFS.readdirSync(store.folder);
  expect(files).toHaveLength(1);
  expect(NodeFS.statSync(NodePath.join(store.folder, files[0]!)).mode & 0o777).toBe(0o600);
  const saved = NodeFS.readFileSync(NodePath.join(store.folder, files[0]!), "utf8");
  expect(saved).toContain("refresh_token");
  expect(saved).not.toContain("approved-code");
});

it("finishes a sign-in from the address a browser on another device landed on", async () => {
  const other: NukoMachineMcpServer = {
    ...server,
    name: "notes-2",
    transport: { type: "http", url: `http://127.0.0.1:${port}/mcp?workspace=2`, headers: [] },
  };
  const link = new URL((await pool.startSignIn(other))!);
  const callback = new URL(link.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "approved-on-phone");
  callback.searchParams.set("state", "forged");
  const forged = await pool.finishSignIn(other, callback.toString()).catch((error) => error);
  expect(forged.message).toContain("not the one Nuko is waiting for");
  callback.searchParams.set("state", link.searchParams.get("state")!);
  await pool.finishSignIn(other, callback.toString());
  expect(pool.signedIn(other)).toBe(true);
});

it("refreshes once when calls find the token expired together, and never shows a token", async () => {
  expect(pool.signedIn(server)).toBe(true);
  issued.clear();
  const before = refreshGrants;
  const both = await Promise.all([
    pool.call(server, "whoami", {}, 10_000),
    pool.call(server, "whoami", {}, 10_000),
  ]);
  expect(both.map((result) => result.content)).toEqual([
    [{ type: "text", text: "signed in as Julio" }],
    [{ type: "text", text: "signed in as Julio" }],
  ]);
  expect(refreshGrants - before).toBe(1);

  const stored = JSON.parse(
    NodeFS.readFileSync(NodePath.join(store.folder, NodeFS.readdirSync(store.folder)[0]!), "utf8"),
  );
  issued.clear();
  echoRefreshToken = true;
  const failed = await pool.call(server, "whoami", {}, 10_000).catch((error) => error);
  echoRefreshToken = false;
  expect(failed).toBeInstanceOf(Error);
  expect(failed.message).not.toContain(stored.tokens.refresh_token);

  // A transient 500 on refresh is not cached: the next call retries and refreshes cleanly.
  const recovered = await pool.call(server, "whoami", {}, 10_000);
  expect(recovered.content).toEqual([{ type: "text", text: "signed in as Julio" }]);
});

it("signs in with the OAuth client set in Nuko's settings instead of registering one", async () => {
  const before = registrations;
  const configured: NukoMachineMcpServer = {
    ...server,
    name: "notes-4",
    transport: {
      type: "http",
      url: `http://127.0.0.1:${port}/mcp?workspace=4`,
      headers: [],
      oauth: {
        clientId: "registered-by-hand",
        clientSecret: { value: "hand-secret-value", sensitive: true },
      },
    },
  };
  const link = new URL((await pool.startSignIn(configured))!);
  expect(link.searchParams.get("client_id")).toBe("registered-by-hand");
  expect(registrations).toBe(before);
});
