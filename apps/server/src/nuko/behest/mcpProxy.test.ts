// @effect-diagnostics nodeBuiltinImport:off - Verifies the token the way Behest does, with Node's crypto.
import * as NodeCrypto from "node:crypto";

import {
  MessageId,
  type OrchestrationV2ConversationMessage,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  BEHEST_MCP_PROXY_PATH,
  nukoForgetBehestAgentIds,
  nukoProxyBehest,
  routeLayer,
} from "./mcpProxy.ts";
import { OWNER_INSTRUCTION_LIFETIME_MS, ownerInstructionKeyFromSeed } from "./ownerInstruction.ts";
import { nukoBindProviderTurn, nukoDrainBotCalls, nukoRunLive } from "../botCallsInFlight.ts";

const SEED = new Uint8Array(32).fill(7);
const PUBLIC_KEY = ownerInstructionKeyFromSeed(SEED).publicKey;
const AGENT_TOKEN = "pm_agent_secret_token";
const SESSION_TOKEN = "t3-session-token";
const AGENT_ID = "agt__NQn1rYpFNht3fGL";
const bot = ThreadId.make("nico");
const runId = RunId.make("active");
const at = DateTime.makeUnsafe("2026-11-29T12:00:00Z");
const earlier = DateTime.makeUnsafe("2026-11-29T11:00:00Z");

const julio: OrchestrationV2ConversationMessage = {
  id: MessageId.make("julio-message"),
  threadId: bot,
  runId,
  nodeId: null,
  role: "user",
  streaming: false,
  updatedAt: at,
  createdBy: "user",
  creationSource: "web",
  createdAt: at,
  text: "Accept Ana's invite for Friday and tell her yes.",
  attachments: [],
};

/** Behest's own checks (postmaster packages/api/src/owner-instruction.ts), for the test's side. */
const behestVerify = (token: string, now: number) => {
  const [payload, signature] = token.split(".") as [string, string];
  const key = NodeCrypto.createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: PUBLIC_KEY },
    format: "jwk",
  });
  if (
    !NodeCrypto.verify(
      null,
      Buffer.from(payload, "ascii"),
      key,
      Buffer.from(signature, "base64url"),
    )
  )
    return { ok: false as const, reason: "signature" };
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<
    string,
    unknown
  >;
  const { issuedAt, expiresAt } = claims as { issuedAt: number; expiresAt: number };
  if (claims.v !== 1 || claims.agentId !== AGENT_ID)
    return { ok: false as const, reason: "claims" };
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 30 * 60_000)
    return { ok: false as const, reason: "lifetime" };
  if (now >= expiresAt) return { ok: false as const, reason: "expired" };
  return { ok: true as const, claims };
};

/** When the token says it was issued, read without checking, so the test needs no wall clock. */
const issuedAtOf = (token: string) =>
  (JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()) as { issuedAt: number })
    .issuedAt;

/** A session's final servers: the Bot's Behest entry and another one. */
const behestToolsAt = (url: string) =>
  agentTools(
    [
      {
        name: "behest",
        transport: {
          type: "http",
          url,
          headers: [
            { name: "Authorization", value: AGENT_TOKEN, sensitive: true },
            { name: "X-Api-Key", value: "gateway-key", sensitive: true },
          ],
        },
      },
      { name: "other", transport: { type: "stdio", command: "other", args: [], env: [] } },
    ],
    [],
  );
const behestTools = behestToolsAt("https://atmybehest.com/mcp");

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  nukoForgetBehestAgentIds();
});

const fixture = (input: {
  readonly starter?: OrchestrationV2ConversationMessage;
  readonly steer?: OrchestrationV2ConversationMessage;
  readonly isBot?: boolean;
  readonly subagents?: ReadonlyArray<{ runId: RunId; status: string; startedAt: DateTime.Utc }>;
  readonly upstreamUrl?: string;
  /** Julio's next run takes over while the agent lookup is under way. */
  readonly runChangesDuringLookup?: boolean;
  /** Julio's next run takes over while the signing key loads. */
  readonly runChangesDuringKeyLoad?: boolean;
  /** Behest's answers stream without end. */
  readonly endlessAnswers?: boolean;
  /** The Bot's thread, when its calls in flight must not mix with other tests'. */
  readonly thread?: ThreadId;
}) => {
  const thread = input.thread ?? bot;
  let activeRunId = runId;
  const starter = input.starter ?? julio;
  const messages = input.steer === undefined ? [starter] : [starter, input.steer];
  const session = nukoProxyBehest(
    true,
    behestToolsAt(input.upstreamUrl ?? "https://atmybehest.com/mcp"),
    { endpoint: "http://127.0.0.1:4773/mcp", authorizationHeader: `Bearer ${SESSION_TOKEN}` },
  );
  const sessionUrl = (session.tools!.servers[0]!.transport as { readonly url: string }).url;
  const upstream: Array<{
    url: string;
    headers: Readonly<Record<string, string>>;
    body?: string;
  }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      upstream.push({
        url: request.url,
        headers: request.headers,
        ...(request.body._tag === "Uint8Array"
          ? { body: new TextDecoder().decode(request.body.body) }
          : {}),
      });
      if (input.runChangesDuringLookup === true && request.url.endsWith("/api/v1/me"))
        activeRunId = RunId.make("next");
      return HttpClientResponse.fromWeb(
        request,
        request.url.endsWith("/api/v1/me")
          ? Response.json({ agent: { id: AGENT_ID } })
          : input.endlessAnswers === true
            ? new Response(new ReadableStream(), {
                headers: { "content-type": "text/event-stream" },
              })
            : Response.json({
                jsonrpc: "2.0",
                id: 1,
                result: { content: [{ type: "text", text: "exit code: 0 (done)" }] },
              }),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    routeLayer.pipe(
      // Its provider has taken the run's turn.
      Layer.provideMerge(Layer.effectDiscard(nukoRunLive(thread, runId))),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolve: (token) =>
            Effect.succeed(
              token === SESSION_TOKEN
                ? ({ thread: { threadId: thread, bot: input.isBot ?? true } } as never)
                : undefined,
            ),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.sync(
              () =>
                ({
                  id: thread,
                  projectId: ProjectId.make("home"),
                  activeRunId,
                  botConfig: {},
                }) as never,
            ),
          getThreadRecords: () =>
            Effect.succeed({
              messages,
              turnItems: messages.map(({ id }, ordinal) => ({
                type: "user_message",
                messageId: id,
                ordinal,
                inputIntent: ordinal === 0 ? "turn_start" : "steer",
              })),
              runs: [{ id: runId, startedAt: at, ordinal: 1 }],
              subagents: (input.subagents ?? []).map((subagent) => ({
                ...subagent,
                origin: "provider_native",
              })),
            } as never),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(McpProviderSessions.McpProviderSessions)({
          read: () => Effect.succeed(session as never),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          getOrCreateRandom: () =>
            Effect.sync(() => {
              if (input.runChangesDuringKeyLoad === true) activeRunId = RunId.make("next");
              return SEED;
            }),
        }),
      ),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  /** The session's own proxy URL, or `path` in its place; `stamp` is Codex's turn id for it. */
  const call = (path?: string, stamp?: string) =>
    handler(
      new Request(path === undefined ? sessionUrl : `http://127.0.0.1:4773${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${SESSION_TOKEN}`,
          "content-type": "application/json",
          // The Bot cannot bring its own.
          "x-postmaster-owner-instruction": "forged.token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "postmaster",
            arguments: { args: ["reply", "thr_1", "--text", "Yes"] },
            ...(stamp === undefined
              ? {}
              : { _meta: { "x-codex-turn-metadata": { turn_id: stamp } } }),
          },
        }),
      }),
    );
  /** The session's event stream, which an MCP client opens once and keeps. */
  const listen = () =>
    handler(
      new Request(sessionUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${SESSION_TOKEN}`, accept: "text/event-stream" },
      }),
    );
  const mcpCall = () =>
    upstream.find(({ url }) => url === (input.upstreamUrl ?? "https://atmybehest.com/mcp"));
  return { call, listen, mcpCall, upstream };
};

describe("Behest MCP proxy", () => {
  it("signs Julio's own message for the call, with the agent token, out of the Bot's sight", async () => {
    const { call, mcpCall } = fixture({});
    const response = await call();
    expect(response.status).toBe(200);
    const body = await response.text();
    const forwarded = mcpCall()!.headers;
    expect(forwarded.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
    const token = forwarded["x-postmaster-owner-instruction"]!;
    const checked = behestVerify(token, issuedAtOf(token));
    expect(checked).toMatchObject({
      ok: true,
      claims: { agentId: AGENT_ID, channel: "nuko", messageId: "julio-message", text: julio.text },
    });
    expect(body).not.toContain(token.split(".")[1]);
    expect(body).not.toContain(AGENT_TOKEN);
  });

  it("carries Julio's latest steer on a run he started", async () => {
    const { call, mcpCall } = fixture({
      steer: { ...julio, id: MessageId.make("steer"), text: "Also accept the Monday one." },
    });
    await call();
    const token = mcpCall()!.headers["x-postmaster-owner-instruction"]!;
    const checked = behestVerify(token, issuedAtOf(token));
    expect(checked).toMatchObject({
      ok: true,
      claims: { messageId: "steer", text: "Also accept the Monday one." },
    });
  });

  it("signs nothing for Julio's steer on a run a routine started", async () => {
    const { call, mcpCall } = fixture({
      starter: { ...julio, id: MessageId.make("routine"), scheduledTaskId: "task" as never },
      steer: { ...julio, id: MessageId.make("steer") },
    });
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  it.each([
    ["another entry", `${BEHEST_MCP_PROXY_PATH}/other`],
    ["a removed entry", `${BEHEST_MCP_PROXY_PATH}/old-behest`],
    ["this entry before an edit", `${BEHEST_MCP_PROXY_PATH}/behest?rev=000000000000`],
  ])("refuses %s, which is not what the session was given", async (_label, path) => {
    const { call, upstream } = fixture({});
    expect((await call(path)).status).toBe(404);
    expect(upstream).toEqual([]);
  });

  it.each([
    ["from an earlier run", RunId.make("routine-run"), earlier],
    // A reopened one takes this run's id and a new start time.
    ["reopened under this run", runId, DateTime.add(at, { seconds: 30 })],
  ])("signs nothing while a subagent works, %s", async (_label, subagentRun, startedAt) => {
    const { call, mcpCall } = fixture({
      subagents: [{ runId: subagentRun, status: "running", startedAt }],
    });
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  it("signs again once the subagent finished", async () => {
    const { call, mcpCall } = fixture({
      subagents: [{ runId: RunId.make("routine-run"), status: "completed", startedAt: earlier }],
    });
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeDefined();
  });

  it.each([
    ["a routine or heartbeat run", { scheduledTaskId: "heartbeat" as never }],
    ["a watch update", { creationSource: "server" as const }],
    ["another thread's message", { senderThreadId: ThreadId.make("worker") }],
  ])("signs nothing for %s", async (_label, origin) => {
    const { call, mcpCall } = fixture({ starter: { ...julio, ...origin } });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
    expect(mcpCall()!.headers.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
  });

  it("sends the entry's other headers to Behest, for the call and the agent lookup", async () => {
    const { call, upstream } = fixture({});
    await call();
    expect(upstream.map(({ headers }) => headers["x-api-key"])).toEqual([
      "gateway-key",
      "gateway-key",
    ]);
  });

  it("signs nothing when Julio's next run starts during the agent lookup", async () => {
    const { call, mcpCall } = fixture({ runChangesDuringLookup: true });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  it("signs nothing when Julio's next run starts while the signing key loads", async () => {
    const { call, mcpCall } = fixture({ runChangesDuringKeyLoad: true });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  effectIt.effect(
    "counts a call as in flight until its answer ends, but not the session's event stream",
    () =>
      Effect.gen(function* () {
        const thread = ThreadId.make("streaming-bot");
        const { call, listen } = fixture({ endlessAnswers: true, thread });
        const drainNow = Effect.gen(function* () {
          const drain = yield* nukoDrainBotCalls(thread, RunId.make("next")).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          const done = drain.pollUnsafe() !== undefined;
          yield* Fiber.interrupt(drain);
          return done;
        });
        const events = yield* Effect.promise(listen);
        expect(events.status).toBe(200);
        expect(yield* drainNow).toBe(true);
        const answer = yield* Effect.promise(() => call());
        expect(yield* drainNow).toBe(false);
        yield* Effect.promise(() => Promise.all([events.body?.cancel(), answer.body?.cancel()]));
      }),
  );

  effectIt.effect("signs a Codex call only when it names the turn Codex gave Julio's run", () =>
    Effect.gen(function* () {
      const { call, upstream } = fixture({});
      yield* nukoBindProviderTurn(bot, runId, "julio-turn");
      const signed = (stamp: string) =>
        Effect.promise(() => call(undefined, stamp)).pipe(
          Effect.map((response) => {
            expect(response.status).toBe(200);
            const forwarded = upstream.findLast(({ url }) => url === "https://atmybehest.com/mcp")!;
            const sent = JSON.parse(forwarded.body!).params._meta["x-codex-turn-metadata"];
            expect(sent.turn_id).toBe(stamp);
            return forwarded.headers["x-postmaster-owner-instruction"] !== undefined;
          }),
        );
      // The run is live, but this call names the turn a Stop left running.
      expect(yield* signed("turn-before-the-stop")).toBe(false);
      expect(yield* signed("julio-turn")).toBe(true);
    }),
  );

  it("looks the agent up once for calls with the same token", async () => {
    const { call, upstream } = fixture({});
    await call();
    await call();
    const lookups = upstream.filter(({ url }) => url.endsWith("/api/v1/me"));
    expect(lookups).toHaveLength(1);
  });

  it("never sends Julio's words to an entry outside Behest", async () => {
    const { call, mcpCall, upstream } = fixture({ upstreamUrl: "https://mail.example.com/mcp" });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
    expect(upstream.map(({ url }) => url)).toEqual(["https://mail.example.com/mcp"]);
  });

  it("refuses a session that is not a Bot's", async () => {
    const { call, upstream } = fixture({ isBot: false });
    expect((await call()).status).toBe(401);
    expect(upstream).toEqual([]);
  });

  it("expires the token after its short lifetime", async () => {
    const { call, mcpCall } = fixture({});
    await call();
    const token = mcpCall()!.headers["x-postmaster-owner-instruction"]!;
    const issuedAt = issuedAtOf(token);
    expect(behestVerify(token, issuedAt + OWNER_INSTRUCTION_LIFETIME_MS - 1).ok).toBe(true);
    expect(behestVerify(token, issuedAt + OWNER_INSTRUCTION_LIFETIME_MS)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("gives the Bot's session the proxy and its own credential, never the agent token", () => {
    const credential = {
      endpoint: "http://127.0.0.1:4773/mcp",
      authorizationHeader: `Bearer ${SESSION_TOKEN}`,
    };
    const proxied = nukoProxyBehest(true, behestTools, credential);
    expect(proxied.tools!.servers).toEqual([
      {
        name: "behest",
        transport: {
          type: "http",
          url: expect.stringMatching(
            new RegExp(
              `^http://127\\.0\\.0\\.1:4773${BEHEST_MCP_PROXY_PATH}/behest\\?rev=[0-9a-f]{12}$`,
            ),
          ),
          headers: [{ name: "Authorization", value: `Bearer ${SESSION_TOKEN}`, sensitive: true }],
        },
      },
      behestTools.servers[1],
    ]);
    expect(JSON.stringify(proxied.tools)).not.toContain(AGENT_TOKEN);
    expect(proxied.nukoBehestUpstream).toEqual({
      name: "behest",
      url: "https://atmybehest.com/mcp",
      authorization: `Bearer ${AGENT_TOKEN}`,
      headers: { "X-Api-Key": "gateway-key" },
    });
    // An edited upstream changes what the provider is given, so its client reconnects.
    expect(
      nukoProxyBehest(true, behestToolsAt("https://atmybehest.com/mcp?account=2"), credential)
        .tools!.fingerprint,
    ).not.toBe(proxied.tools!.fingerprint);
    expect(nukoProxyBehest(false, behestTools, credential)).toEqual({
      tools: behestTools,
      nukoBehestUpstream: undefined,
    });
  });

  it("keeps which servers Nuko added, so the provider still reports on them", () => {
    const proxied = nukoProxyBehest(
      true,
      { ...behestTools, nukoBotServers: ["behest"] },
      { endpoint: "http://127.0.0.1:4773/mcp", authorizationHeader: `Bearer ${SESSION_TOKEN}` },
    );
    expect(proxied.tools?.nukoBotServers).toEqual(["behest"]);
  });
});
