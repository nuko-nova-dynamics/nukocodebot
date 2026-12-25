// oxlint-disable t3code/no-mock-soup-in-tests -- Moved as-is from a Nuko test that predates the mock ban.
// oxlint-disable effecttsgo/node-builtin-import -- Verifies the token the way Behest does, with Node's crypto.
/**
 * Protected regression tests: a Bot acts on Alex's own requests in Behest without Behest holding
 * them for a second approval, and no other call borrows his run.
 */
import * as NodeCrypto from "node:crypto";

import {
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import { agentTools } from "../../../mcp/resolveAgentTools.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  BEHEST_MCP_PROXY_PATH,
  nukoForgetBehestAgentIds,
  nukoProxyBehest,
  routeLayer,
} from "../../behest/mcpProxy.ts";
import { nukoQuestionAnswerMessageId } from "../../botChat/answerMessage.ts";
import {
  OWNER_INSTRUCTION_LIFETIME_MS,
  ownerInstructionKeyFromSeed,
} from "../../behest/ownerInstruction.ts";
import {
  nukoBindProviderTurn,
  nukoDrainBotCalls,
  nukoOpenSession,
  nukoProviderEndedTurn,
  nukoProviderOwnTurn,
  nukoProviderStartedRun,
  nukoRunLive,
  nukoTurnHanded,
  nukoTurnTaken,
} from "../../botCallsInFlight.ts";

const SEED = new Uint8Array(32).fill(7);
const PUBLIC_KEY = ownerInstructionKeyFromSeed(SEED).publicKey;
const AGENT_TOKEN = "pm_agent_secret_token";
const SESSION_TOKEN = "t3-session-token";
const AGENT_ID = "agt_example0000000000";
const bot = ThreadId.make("nico");
const runId = RunId.make("active");
const at = DateTime.makeUnsafe("2026-11-29T12:00:00Z");
const earlier = DateTime.makeUnsafe("2026-11-29T11:00:00Z");

const alex: OrchestrationV2ConversationMessage = {
  id: MessageId.make("alex-message"),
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

/** Behest's own check of an owner instruction, for the test's side. */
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
  /** Alex's next run takes over while the agent lookup is under way. */
  readonly runChangesDuringLookup?: boolean;
  /** Behest's answers stream without end. */
  readonly endlessAnswers?: boolean;
  /** The Bot's thread, when its calls in flight must not mix with other tests'. */
  readonly thread?: ThreadId;
  /** The test marks the run live through the adapter's own signals instead. */
  readonly liveByAdapter?: boolean;
  /** The thread's user messages and runs, in place of a run Alex's starter began. */
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runs?: ReadonlyArray<{
    id: RunId;
    startedAt: DateTime.Utc;
    ordinal: number;
    userMessageId: MessageId;
  }>;
}) => {
  const thread = input.thread ?? bot;
  let activeRunId = runId;
  const starter = input.starter ?? alex;
  const messages =
    input.messages ?? (input.steer === undefined ? [starter] : [starter, input.steer]);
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
      Layer.provideMerge(
        input.liveByAdapter === true
          ? Layer.empty
          : Layer.effectDiscard(nukoRunLive(thread, runId)),
      ),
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
              runs: input.runs ?? [{ id: runId, startedAt: at, ordinal: 1 }],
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
          getOrCreateRandom: () => Effect.succeed(SEED),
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

describe("Behest owner instruction through Nuko's proxy", () => {
  // Regression for #175
  it("#175 Alex's own request reaches Behest signed, so Behest does not hold it", async () => {
    const { call, mcpCall, upstream } = fixture({});
    const response = await call();
    expect(response.status).toBe(200);
    const body = await response.text();
    const forwarded = mcpCall()!.headers;
    expect(forwarded.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
    expect(upstream.map(({ headers }) => headers["x-api-key"])).toEqual([
      "gateway-key",
      "gateway-key",
    ]);
    const token = forwarded["x-postmaster-owner-instruction"]!;
    const checked = behestVerify(token, issuedAtOf(token));
    expect(checked).toMatchObject({
      ok: true,
      claims: { agentId: AGENT_ID, channel: "nuko", messageId: "alex-message", text: alex.text },
    });
    expect(body).not.toContain(token.split(".")[1]);
    expect(body).not.toContain(AGENT_TOKEN);
  });

  // Regression for #175
  effectIt.effect(
    "#175 Alex's next request in a Claude Bot's chat is signed once the last turn ended",
    () =>
      Effect.gen(function* () {
        // The adapter's own signals, as a Claude Bot gives them over two of Alex's messages.
        const thread = ThreadId.make("claude-bot-second-request");
        const providerThread = ProviderThreadId.make("claude-native-thread");
        const session = nukoOpenSession("claude-session-second-request");
        const { call, upstream } = fixture({
          thread,
          liveByAdapter: true,
          starter: { ...alex, threadId: thread },
        });
        const signed = Effect.promise(() => call()).pipe(
          Effect.map(
            () =>
              upstream.findLast(({ url }) => url === "https://atmybehest.com/mcp")!.headers[
                "x-postmaster-owner-instruction"
              ] !== undefined,
          ),
        );
        // Alex's first message: its turn went live, then Claude ended it.
        yield* nukoTurnHanded(session, thread, providerThread, 0);
        yield* nukoTurnTaken(thread, RunId.make("first"), 0);
        yield* nukoProviderStartedRun(thread, RunId.make("first"));
        yield* nukoProviderEndedTurn(session, providerThread, 0);
        // Claude reports a finished background task in a turn of its own, then ends it.
        yield* nukoProviderOwnTurn("claude-session-second-request", thread, providerThread, true);
        yield* nukoProviderOwnTurn("claude-session-second-request", thread, providerThread, false);
        // Before his next run's turn reaches Claude, no call is its own.
        expect(yield* signed).toBe(false);
        yield* nukoTurnHanded(session, thread, providerThread, 1);
        yield* nukoTurnTaken(thread, runId, 1);
        yield* nukoProviderStartedRun(thread, runId);
        expect(yield* signed).toBe(true);
      }),
  );

  // Regression for #175
  it("#175 Alex's latest steer on a run he started is what Behest gets signed", async () => {
    const { call, mcpCall } = fixture({
      steer: { ...alex, id: MessageId.make("steer"), text: "Also accept the Monday one." },
    });
    await call();
    const token = mcpCall()!.headers["x-postmaster-owner-instruction"]!;
    const checked = behestVerify(token, issuedAtOf(token));
    expect(checked).toMatchObject({
      ok: true,
      claims: { messageId: "steer", text: "Also accept the Monday one." },
    });
  });

  // Regression for #175
  it("#175 a steer of Alex's does not sign a run a routine started", async () => {
    const { call, mcpCall } = fixture({
      starter: { ...alex, id: MessageId.make("routine"), scheduledTaskId: "task" as never },
      steer: { ...alex, id: MessageId.make("steer") },
    });
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  // Regression for #175
  it.each([
    ["another entry", `${BEHEST_MCP_PROXY_PATH}/other`],
    ["a removed entry", `${BEHEST_MCP_PROXY_PATH}/old-behest`],
    ["this entry before an edit", `${BEHEST_MCP_PROXY_PATH}/behest?rev=000000000000`],
  ])("#175 the proxy refuses %s, which is not what the session was given", async (_label, path) => {
    const { call, upstream } = fixture({});
    expect((await call(path)).status).toBe(404);
    expect(upstream).toEqual([]);
  });

  // Regression for #175
  it.each([
    ["from an earlier run", RunId.make("routine-run"), earlier],
    // A reopened one takes this run's id and a new start time.
    ["reopened under this run", runId, DateTime.add(at, { seconds: 30 })],
  ])(
    "#175 nothing is signed while a provider subagent works, %s",
    async (_label, subagentRun, startedAt) => {
      const { call, mcpCall } = fixture({
        subagents: [{ runId: subagentRun, status: "running", startedAt }],
      });
      await call();
      expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
    },
  );

  // Regression for #175
  it("#175 signing resumes once the subagent finished", async () => {
    const { call, mcpCall } = fixture({
      subagents: [{ runId: RunId.make("routine-run"), status: "completed", startedAt: earlier }],
    });
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeDefined();
  });

  // Regression for #175
  it.each([
    ["a routine or heartbeat run", { scheduledTaskId: "heartbeat" as never }],
    ["a watch update", { creationSource: "server" as const }],
    ["another thread's message", { senderThreadId: ThreadId.make("worker") }],
  ])("#175 nothing is signed for %s", async (_label, origin) => {
    const { call, mcpCall } = fixture({ starter: { ...alex, ...origin } });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
    expect(mcpCall()!.headers.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
  });

  // The owner picked "Delete the 16 empty folders" on a Bot's card; the Bot acted on it in the run
  // that a subagent it launched in his answer's run woke, which his message did not start.
  const cardRun = RunId.make("card-run");
  const wokenAfter = (
    earlierWords: ReadonlyArray<OrchestrationV2ConversationMessage>,
    minutesAgo: number,
    woke: Partial<OrchestrationV2ConversationMessage> = {},
    wokenByWorkOf: RunId | null = cardRun,
  ) => {
    // The Bot's call arrives at a fixed time, a minute into the woken run.
    const callAt = DateTime.toEpochMillis(at) + 60 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"], now: callAt });
    disposers.push(async () => {
      vi.useRealTimers();
    });
    const answered = DateTime.makeUnsafe(callAt - minutesAgo * 60_000);
    const wokeAt = DateTime.makeUnsafe(callAt - 60_000);
    const words = earlierWords.map((word, index) => {
      const time = DateTime.add(answered, { seconds: index });
      return { ...word, runId: cardRun, createdAt: time, updatedAt: time };
    });
    // Claude's buffered wake, as the continuation service stores it.
    const wake: OrchestrationV2ConversationMessage = {
      ...alex,
      id: MessageId.make("subagent-finished"),
      createdBy: "agent",
      creationSource: "provider",
      notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
      text: "Background activity updated",
      createdAt: wokeAt,
      updatedAt: wokeAt,
      ...woke,
    };
    return fixture({
      messages: [wake, ...words],
      runs: [
        { id: cardRun, startedAt: answered, ordinal: 1, userMessageId: words[0]!.id },
        {
          id: runId,
          startedAt: wokeAt,
          ordinal: 2,
          userMessageId: wake.id,
          ...(wokenByWorkOf === null ? {} : { backgroundContinuationOfRunId: wokenByWorkOf }),
        },
      ],
    });
  };
  const cardAnswer: OrchestrationV2ConversationMessage = {
    ...alex,
    id: nukoQuestionAnswerMessageId("cleanup-card", 0),
    text: "> Email cleanup: which of these should I do?\n>\n> D. Delete the 16 empty folders\n\nD",
  };
  const steer = { ...alex, id: MessageId.make("alex-steer"), text: "Also forward my bank mail." };

  // Regression for #732
  it("#732 a card answer of Alex's, alone, is signed in the run its own subagent woke", async () => {
    const { call, mcpCall } = wokenAfter([cardAnswer, steer], 10);
    await call();
    const token = mcpCall()!.headers["x-postmaster-owner-instruction"]!;
    expect(behestVerify(token, issuedAtOf(token))).toMatchObject({
      ok: true,
      claims: { messageId: cardAnswer.id, text: cardAnswer.text },
    });
  });

  // Regression for #732
  it("#732 the card answer is signed in the run an app-owned task it launched woke", async () => {
    const { call, mcpCall } = wokenAfter(
      [cardAnswer],
      10,
      {
        createdBy: "agent",
        creationSource: "server",
        notification: undefined,
        delegatedCompletion: { parentRunId: cardRun, generation: 1, taskIds: [] },
      },
      null,
    );
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeDefined();
  });

  // Regression for #732
  it.each([
    ["a card answer older than half an hour", [cardAnswer], 45, {}, cardRun],
    ["a chat message from an earlier run", [alex], 10, {}, cardRun],
    ["a wake no work of that run caused, such as a link card's answer", [cardAnswer], 10, {}, null],
    ["work an earlier run launched", [cardAnswer], 10, {}, RunId.make("older-run")],
    [
      "a run another Bot's message woke",
      [cardAnswer],
      10,
      { senderThreadId: ThreadId.make("remi") },
      cardRun,
    ],
  ])("#732 nothing is signed for %s", async (_label, words, minutesAgo, woke, workOf) => {
    const { call, mcpCall } = wokenAfter(words, minutesAgo, woke, workOf);
    await call();
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  // Regression for #256
  it("#256 a call does not borrow Alex's next run when it starts during the agent lookup", async () => {
    const { call, mcpCall } = fixture({ runChangesDuringLookup: true });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
  });

  // Regression for #256
  effectIt.effect(
    "#256 a call counts as in flight until its answer ends, but the event stream does not",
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

  // Regression for #256
  effectIt.effect(
    "#256 a Codex call is signed only when it names the turn Codex gave Alex's run",
    () =>
      Effect.gen(function* () {
        const { call, upstream } = fixture({});
        yield* nukoBindProviderTurn(bot, runId, "alex-turn");
        const signed = (stamp: string) =>
          Effect.promise(() => call(undefined, stamp)).pipe(
            Effect.map((response) => {
              expect(response.status).toBe(200);
              const forwarded = upstream.findLast(
                ({ url }) => url === "https://atmybehest.com/mcp",
              )!;
              const sent = JSON.parse(forwarded.body!).params._meta["x-codex-turn-metadata"];
              expect(sent.turn_id).toBe(stamp);
              return forwarded.headers["x-postmaster-owner-instruction"] !== undefined;
            }),
          );
        // The run is live, but this call names the turn a Stop left running.
        expect(yield* signed("turn-before-the-stop")).toBe(false);
        expect(yield* signed("alex-turn")).toBe(true);
      }),
  );

  // Regression for #175
  it("#175 Alex's words never go to an entry outside Behest", async () => {
    const { call, mcpCall, upstream } = fixture({ upstreamUrl: "https://mail.example.com/mcp" });
    expect((await call()).status).toBe(200);
    expect(mcpCall()!.headers["x-postmaster-owner-instruction"]).toBeUndefined();
    expect(upstream.map(({ url }) => url)).toEqual(["https://mail.example.com/mcp"]);
  });

  // Regression for #175
  it("#175 the proxy refuses a session that is not a Bot's", async () => {
    const { call, upstream } = fixture({ isBot: false });
    expect((await call()).status).toBe(401);
    expect(upstream).toEqual([]);
  });

  // Regression for #175
  it("#175 the owner instruction expires after its short lifetime", async () => {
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

  // Regression for #175
  it("#175 the Bot's session gets the proxy and its own credential, never the agent token", () => {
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
    expect(
      nukoProxyBehest(true, { ...behestTools, nukoBotServers: ["behest"] }, credential).tools
        ?.nukoBotServers,
    ).toEqual(["behest"]);
  });
});
