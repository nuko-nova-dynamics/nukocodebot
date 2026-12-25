// oxlint-disable effecttsgo/node-builtin-import -- A one-way digest of the upstream binding.
/**
 * A Bot's Behest MCP server, reached through this server. Provider processes keep their MCP
 * clients for the whole session, so a per-turn header cannot ride on the Bot's own connection.
 * The proxy signs an owner instruction for each call that arrived in a run the owner's own message
 * started, and adds it with the agent token, so neither reaches the model.
 */
import * as NodeCrypto from "node:crypto";

import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  McpProviderSessionConfig,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../../auth/EnvironmentAuth.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  nukoBotTurnCarriedOwnerAnswer,
  nukoBotTurnOwnerMessage,
  nukoOpenAnswersOwnTurn,
} from "../botTurnNote.ts";
import {
  nukoBeginBotCall,
  nukoCallArrival,
  nukoCallRun,
  nukoProviderTurnStampOf,
  nukoReleaseAfterStream,
} from "../botCallsInFlight.ts";
import { holdsSecretValue } from "../memory/secrets.ts";
import { BEHEST_HOST, findBehestServer } from "../watchers/sources.ts";
import { loadOwnerInstructionKey } from "./ownerInstruction.ts";

export const BEHEST_MCP_PROXY_PATH = "/nuko/behest/mcp";
const OWNER_INSTRUCTION_HEADER = "x-postmaster-owner-instruction";
const PROXY_SET_HEADERS = new Set(["authorization", OWNER_INSTRUCTION_HEADER]);
const LIVE_SUBAGENT = new Set(["pending", "running", "waiting"]);
const WITHHELD_TEXT = "[withheld: the message may contain credentials]";

/**
 * A Bot session's tools with its Behest server pointed at the proxy, signed in with the session's
 * own MCP credential, and the real upstream, which stays on the server. Run on the session's final
 * servers (the Bot's own included, variables filled in), so the proxy uses exactly what the Bot
 * would have used. Other threads get their tools unchanged.
 */
/**
 * The proxy URL alone never changes, so a live client would keep the old server's session and
 * tools; this one-way revision makes an edited upstream reconnect it, and the route refuses a stale one.
 */
const upstreamRevision = (upstream: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(upstream)).digest("hex").slice(0, 12);

export const nukoProxyBehest = (
  bot: boolean,
  tools: McpProviderSessionTools,
  credential: { readonly endpoint: string; readonly authorizationHeader: string },
): Pick<McpProviderSessionConfig, "nukoBehestUpstream"> & {
  readonly tools: McpProviderSessionTools;
} => {
  const found = bot ? findBehestServer(tools.servers) : null;
  if (found === null) return { tools, nukoBehestUpstream: undefined };
  const upstream = {
    name: found.name,
    url: found.url.href,
    authorization: found.authorization,
    headers: Object.fromEntries(
      Object.entries(
        mcpServerVariableRecord(
          tools.servers.flatMap((server) =>
            server.name === found.name && server.transport.type === "http"
              ? server.transport.headers
              : [],
          ),
        ),
      ).filter(([header]) => !PROXY_SET_HEADERS.has(header.toLowerCase())),
    ),
  };
  const revision = upstreamRevision(upstream);
  const proxied = {
    name: found.name,
    transport: {
      type: "http" as const,
      url: new URL(
        `${BEHEST_MCP_PROXY_PATH}/${encodeURIComponent(found.name)}?rev=${revision}`,
        credential.endpoint,
      ).href,
      headers: [{ name: "Authorization", value: credential.authorizationHeader, sensitive: true }],
    },
  };
  return {
    tools: {
      ...agentTools(
        tools.servers.map((server) => (server.name === found.name ? proxied : server)),
        tools.disabledSkills,
      ),
      nukoBotServers: tools.nukoBotServers,
      nukoBlockedProjectServers: tools.nukoBlockedProjectServers,
      nukoStrictMcpConfig: tools.nukoStrictMcpConfig,
      nukoBlockWorkspaceMcpJson: tools.nukoBlockWorkspaceMcpJson,
      nukoNoFolderServers: tools.nukoNoFolderServers,
      nukoNoTools: tools.nukoNoTools,
    },
    nukoBehestUpstream: upstream,
  };
};

const decodeMe = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ agent: Schema.Struct({ id: Schema.String }) })),
);

const AGENT_ID_TTL_MS = 5 * 60_000;
const STREAM_HOLD_LIMIT = "2 minutes";
// Keyed by origin and a digest of the token, so no token is kept in memory as a key.
const agentIds = new Map<string, { readonly agentId: string; readonly expiresAt: number }>();
/** For tests, which share this module's cache. */
export const nukoForgetBehestAgentIds = () => agentIds.clear();

/** The Behest agent id the token signs in as; the owner instruction must name it. */
const behestAgentId = Effect.fn("BehestMcpProxy.agentId")(function* (
  origin: string,
  headers: Readonly<Record<string, string>>,
) {
  const key = `${origin}\n${NodeCrypto.createHash("sha256")
    .update(headers.authorization ?? "")
    .digest("hex")}`;
  const now = yield* Clock.currentTimeMillis;
  const cached = agentIds.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.agentId;
  const client = yield* HttpClient.HttpClient;
  const agentId = yield* client
    .execute(
      HttpClientRequest.get(`${origin}/api/v1/me`).pipe(HttpClientRequest.setHeaders(headers)),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.map((text) => Option.getOrUndefined(Option.map(decodeMe(text), (me) => me.agent.id))),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => undefined),
    );
  if (agentId === undefined) agentIds.delete(key);
  else agentIds.set(key, { agentId, expiresAt: now + AGENT_ID_TTL_MS });
  return agentId;
});

/**
 * An owner instruction for this call, or undefined: only for a Bot whose run the call arrived in
 * the owner's own message started, by the same attestation as the Bot's turn note, or for a later
 * run of the Bot's that his card answer still carries into (see nukoBotTurnCarriedOwnerAnswer),
 * such as the run a finished subagent wakes to act on what he picked.
 */
const ownerInstructionFor = Effect.fn("BehestMcpProxy.ownerInstruction")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords"
  >,
  threadId: ThreadId,
  run: { readonly id: RunId; readonly enteredAt: number } | null,
  agentId: Effect.Effect<string | undefined, never, HttpClient.HttpClient>,
) {
  if (run === null) return undefined;
  const now = run.enteredAt;
  const message =
    (yield* nukoBotTurnOwnerMessage(threads, threadId, run.id, now)) ??
    (yield* nukoBotTurnCarriedOwnerAnswer(threads, threadId, run.id, now));
  if (message === undefined) return undefined;
  // A provider's own subagent shares the Bot's MCP connection, and a reopened one takes this run's
  // id and start time, so none can be told apart from the owner's: sign nothing while any is live.
  const records = yield* threads
    .getThreadRecords(threadId, ["subagents"])
    .pipe(Effect.orElseSucceed(() => undefined));
  if (
    records === undefined ||
    records.subagents.some(
      (subagent) => subagent.origin === "provider_native" && LIVE_SUBAGENT.has(subagent.status),
    )
  )
    return undefined;
  const agent = yield* agentId;
  if (agent === undefined) return undefined;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const key = yield* loadOwnerInstructionKey(secrets).pipe(Effect.option);
  if (Option.isNone(key)) return undefined;
  // The lookups can outlast the drain at the next turn's start: sign only if this run still leads.
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (shell?.activeRunId !== run.id) return undefined;
  return key.value.sign({
    agentId: agent,
    messageId: message.id,
    text: holdsSecretValue(message.text) ? WITHHELD_TEXT : message.text,
    issuedAt: now,
  });
});

/** The entry name in a proxy path, or "" when it does not decode. */
const proxiedName = (pathname: string) => {
  try {
    return decodeURIComponent(pathname.slice(BEHEST_MCP_PROXY_PATH.length + 1));
  } catch {
    return "";
  }
};

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "authorization",
  "cookie",
  OWNER_INSTRUCTION_HEADER,
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "set-cookie",
]);

const handler = Effect.gen(function* () {
  const arrival = nukoCallArrival();
  const request = yield* HttpServerRequest.HttpServerRequest;
  // Only provider processes call this; refuse browsers as /mcp does.
  if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
  if (!HttpMethod.isHttpMethod(request.method)) return HttpServerResponse.empty({ status: 405 });
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const scope = yield* registry.resolve(parseBearerToken(request) ?? "");
  if (scope?.thread.bot !== true) return HttpServerResponse.empty({ status: 401 });
  const threadId = scope.thread.threadId;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const enteredAt = yield* Clock.currentTimeMillis;
  // A POST is read whole before it is passed on: a Codex call names its own turn in the body.
  const body = request.method === "POST" ? new Uint8Array(yield* request.arrayBuffer) : undefined;
  const stamp =
    body === undefined ? undefined : nukoProviderTurnStampOf(new TextDecoder().decode(body));
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const runId =
    shell?.botConfig == null ? null : nukoCallRun(threadId, arrival, shell.activeRunId, stamp);
  const run = runId === null ? null : { id: runId, enteredAt };
  // A POST carries a call, in flight until Behest's whole answer has streamed back. A GET is the
  // session's event stream, which outlives every turn.
  const release = body === undefined ? Effect.void : yield* nukoBeginBotCall(threadId, runId);
  return yield* proxied(request, body, threadId, run, release).pipe(Effect.onError(() => release));
}).pipe(
  Effect.catchCause(() =>
    Effect.succeed(HttpServerResponse.text("Behest did not answer.", { status: 502 })),
  ),
);

const callsATool = (body: Uint8Array) =>
  /"method"\s*:\s*"tools\/call"/u.test(new TextDecoder().decode(body));

const proxied = Effect.fn("BehestMcpProxy.proxied")(function* (
  request: HttpServerRequest.HttpServerRequest,
  body: Uint8Array | undefined,
  threadId: ThreadId,
  run: { readonly id: RunId; readonly enteredAt: number } | null,
  release: Effect.Effect<void>,
) {
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method))
    return yield* Effect.as(release, HttpServerResponse.empty({ status: 405 }));
  const url = Option.getOrUndefined(requestUrl(request));
  const name = url === undefined ? "" : proxiedName(url.pathname);
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Only the upstream this session was configured with, so one session reaches one account.
  const upstream = yield* McpProviderSessions.McpProviderSessions.pipe(
    Effect.flatMap((sessions) => sessions.read(threadId)),
    Effect.map((session) => session?.nukoBehestUpstream),
  );
  if (
    upstream === undefined ||
    upstream.name !== name ||
    url?.searchParams.get("rev") !== upstreamRevision(upstream)
  ) {
    yield* release;
    return HttpServerResponse.text("No Behest MCP server is set up for this session.", {
      status: 404,
    });
  }
  const upstreamUrl = new URL(upstream.url);
  const signIn = { ...upstream.headers, authorization: upstream.authorization };
  // the owner's words go only to Behest itself: an entry a project file defines may point elsewhere.
  const instruction =
    upstreamUrl.protocol === "https:" && upstreamUrl.hostname === BEHEST_HOST
      ? yield* ownerInstructionFor(
          threads,
          threadId,
          run,
          behestAgentId(upstreamUrl.origin, signIn),
        )
      : undefined;
  if (body !== undefined && callsATool(body)) yield* nukoOpenAnswersOwnTurn(threads, threadId, run);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!DROPPED_REQUEST_HEADERS.has(name) && value !== undefined) headers[name] = value;
  }
  Object.assign(headers, signIn);
  if (instruction !== undefined) headers[OWNER_INSTRUCTION_HEADER] = instruction;
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response = yield* client.execute(
    HttpClientRequest.make(method)(upstream.url).pipe(
      HttpClientRequest.setHeaders(headers),
      method === "GET" || method === "HEAD" || method === "DELETE"
        ? (self) => self
        : body !== undefined
          ? HttpClientRequest.bodyUint8Array(body, request.headers["content-type"])
          : HttpClientRequest.bodyStream(request.stream, {
              contentType: request.headers["content-type"],
            }),
    ),
  );
  const responseHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (!DROPPED_RESPONSE_HEADERS.has(name) && value !== undefined) responseHeaders[name] = value;
  }
  const answer =
    method === "POST"
      ? yield* nukoReleaseAfterStream(response.stream, release, STREAM_HOLD_LIMIT)
      : response.stream;
  return HttpServerResponse.stream(answer, {
    status: response.status,
    headers: responseHeaders,
    ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
  });
});

export const routeLayer = HttpRouter.add("*", `${BEHEST_MCP_PROXY_PATH}/*`, handler);
