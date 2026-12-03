// @effect-diagnostics nodeBuiltinImport:off - A one-way digest of the upstream binding.
/**
 * A Bot's Behest MCP server, reached through this server. Provider processes keep their MCP
 * clients for the whole session, so a per-turn header cannot ride on the Bot's own connection.
 * The proxy signs an owner instruction for each call whose thread's active run Julio's own message
 * started, and adds it with the agent token, so neither reaches the model.
 */
import * as NodeCrypto from "node:crypto";

import { mcpServerVariableRecord, type ThreadId } from "@t3tools/contracts";
import type {
  McpProviderSessionConfig,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { parseBearerToken } from "../../auth/EnvironmentAuth.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoBotTurnOwnerMessage } from "../botTurnNote.ts";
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
): Pick<McpProviderSessionConfig, "tools" | "nukoBehestUpstream"> => {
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

/** The Behest agent id the token signs in as; the owner instruction must name it. */
const behestAgentId = Effect.fn("BehestMcpProxy.agentId")(function* (
  origin: string,
  headers: Readonly<Record<string, string>>,
) {
  const client = yield* HttpClient.HttpClient;
  return yield* client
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
});

/**
 * An owner instruction for this call, or undefined: only for a Bot whose active run Julio's own
 * message started, by the same attestation as the Bot's turn note.
 */
const ownerInstructionFor = Effect.fn("BehestMcpProxy.ownerInstruction")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords"
  >,
  threadId: ThreadId,
  agentId: Effect.Effect<string | undefined, never, HttpClient.HttpClient>,
) {
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (shell?.activeRunId == null || shell.botConfig == null) return undefined;
  const now = yield* Clock.currentTimeMillis;
  const message = yield* nukoBotTurnOwnerMessage(threads, threadId, shell.activeRunId, now);
  if (message === undefined) return undefined;
  // A provider's own subagent shares the Bot's MCP connection, and a reopened one takes this run's
  // id and start time, so none can be told apart from Julio's: sign nothing while any is live.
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
  const request = yield* HttpServerRequest.HttpServerRequest;
  // Only provider processes call this; refuse browsers as /mcp does.
  if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) return HttpServerResponse.empty({ status: 405 });
  const url = Option.getOrUndefined(requestUrl(request));
  const name = url === undefined ? "" : proxiedName(url.pathname);
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const scope = yield* registry.resolve(parseBearerToken(request) ?? "");
  if (scope?.thread.bot !== true) return HttpServerResponse.empty({ status: 401 });
  const threadId = scope.thread.threadId;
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
    return HttpServerResponse.text("No Behest MCP server is set up for this session.", {
      status: 404,
    });
  }
  const upstreamUrl = new URL(upstream.url);
  const signIn = { ...upstream.headers, authorization: upstream.authorization };
  // Julio's words go only to Behest itself: an entry a project file defines may point elsewhere.
  const instruction =
    upstreamUrl.protocol === "https:" && upstreamUrl.hostname === BEHEST_HOST
      ? yield* ownerInstructionFor(threads, threadId, behestAgentId(upstreamUrl.origin, signIn))
      : undefined;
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
        : HttpClientRequest.bodyStream(request.stream, {
            contentType: request.headers["content-type"],
          }),
    ),
  );
  const responseHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (!DROPPED_RESPONSE_HEADERS.has(name) && value !== undefined) responseHeaders[name] = value;
  }
  return HttpServerResponse.stream(response.stream, {
    status: response.status,
    headers: responseHeaders,
    ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
  });
}).pipe(
  Effect.catchCause(() =>
    Effect.succeed(HttpServerResponse.text("Behest did not answer.", { status: 502 })),
  ),
);

export const routeLayer = HttpRouter.add("*", `${BEHEST_MCP_PROXY_PATH}/*`, handler);
