import { EnvironmentId, OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { assertFullAccess, loadCaller } from "../../mcp/threadAccess.ts";
import { linkedEnvironmentsOff, PeerForwarding, remoteTarget } from "../../peer/PeerForwarding.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { IMAGE_READ_MAX_BYTES } from "../fileRead/tool.ts";
import { LINKED_MCP, linkedBotCallRefusal } from "../linkedCommandAuthorization.ts";
import { nukoLoginPath } from "../loginPath.ts";
import { nukoMachineMcpServers, type NukoMachineMcpServer } from "./discovery.ts";
import { NukoMcpOAuthStore } from "./oauth.ts";
import { NukoMachineMcpError, NukoMachineMcpPool } from "./sessions.ts";

const MACHINE_MCP_DEFAULT_TIMEOUT_SECONDS = 60;
const MACHINE_MCP_MAX_TIMEOUT_SECONDS = 600;
/** Text one answer carries, about the cut a worker's thread items get, times five. */
const MAX_TEXT_CHARS = 100_000;
const MAX_IMAGES = 4;
const MAX_DESCRIPTION_CHARS = 1_000;
/** A listing past this drops the input schemas, and the Bot asks for one tool's instead. */
const MAX_LISTING_CHARS = 60_000;
/** How long a listing waits on each HTTP server it checks. */
const PROBE_MS = 10_000;

/** The pool of this server's MCP clients; tests give their own. */
export const NukoMachineMcpPoolHolder = Context.Reference<{ pool?: NukoMachineMcpPool }>(
  "t3/nuko/NukoMachineMcpPool",
  { defaultValue: () => ({}) },
);

const environmentId = Schema.optional(
  EnvironmentId.annotate({ description: "A linked machine. Omit for this one." }),
);

const ServerState = Schema.Literals(["ready", "idle", "needs-sign-in", "offline", "unsupported"]);

const ListParameters = Schema.Struct({
  environmentId,
  server: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "A server's name: starts it if needed and lists its tools.",
    }),
  ),
  tool: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "With server: only this tool, with its schema.",
    }),
  ),
  signIn: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "With an HTTP server that needs a sign-in: start Nuko's OAuth sign-in on that machine and return the link Julio opens once.",
    }),
  ),
  signInCallback: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "With server: the address the browser landed on after Julio approved the sign-in on another device.",
    }),
  ),
});
type ListParameters = typeof ListParameters.Type;

const ListResult = Schema.Struct({
  servers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      source: Schema.String,
      transport: Schema.Literals(["stdio", "http", "none"]),
      state: ServerState,
      note: Schema.optional(Schema.String),
    }),
  ),
  tools: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.optional(Schema.String),
        inputSchema: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
  signInUrl: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

const CallParameters = Schema.Struct({
  environmentId,
  server: TrimmedNonEmptyString.annotate({
    description: "The server's name from t3_bot_mcp_list.",
  }),
  tool: TrimmedNonEmptyString,
  arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  timeoutSeconds: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: MACHINE_MCP_MAX_TIMEOUT_SECONDS }),
    ).annotate({
      description: `Default ${MACHINE_MCP_DEFAULT_TIMEOUT_SECONDS}, at most ${MACHINE_MCP_MAX_TIMEOUT_SECONDS}.`,
    }),
  ),
});
type CallParameters = typeof CallParameters.Type;

const CallResult = Schema.Struct({
  server: Schema.String,
  tool: Schema.String,
  isError: Schema.Boolean,
  content: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      Schema.Struct({
        type: Schema.Literal("image"),
        mimeType: Schema.String,
        size: Schema.Number,
        /** The bytes in base64; a Bot sees them as the image, not in this field. */
        data: Schema.optionalKey(Schema.String),
      }),
    ]),
  ),
  structuredContent: Schema.optional(Schema.Unknown),
  truncated: Schema.optional(Schema.Literal(true)),
});
export type NukoMachineMcpCallResult = typeof CallResult.Type;

const enabledHere = () => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  // Any thread, Bot or worker; a linked server forwards one's call. The handler decides.
  return scope?.thread !== undefined || scope?.client?.linked === true;
};

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  Threads.ThreadManagementService,
  FileSystem.FileSystem,
  Path.Path,
];

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const NukoBotMcpList = Tool.make("t3_bot_mcp_list", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description:
    "For any thread at full access, Bot or worker: list the MCP servers configured on this machine or a linked one (Claude Code, its plugins, Codex, Claude desktop, Nuko settings) with each one's state; HTTP servers are checked, so needs-sign-in shows where to sign in. Name a server to start it and list its tools; add tool for one tool's input schema. An OAuth server is signed in once on one machine (signIn), and other machines call it there.",
  parameters: ListParameters,
  success: ListResult,
})
  .annotate(Tool.Title, "List a machine's MCP servers")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, enabledHere);

export const NukoBotMcpCall = Tool.make("t3_bot_mcp_call", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description: `For any thread at full access, Bot or worker: call one tool of an MCP server on this machine or a linked one, as t3_bot_mcp_list names them. A server keeps running between calls, so what it holds (a browser, Computer Use bindings) is there on the next call; it stops after 15 idle minutes. Returns its text and images. timeoutSeconds defaults to ${MACHINE_MCP_DEFAULT_TIMEOUT_SECONDS}, at most ${MACHINE_MCP_MAX_TIMEOUT_SECONDS}.`,
  parameters: CallParameters,
  success: CallResult,
})
  .annotate(Tool.Title, "Call a machine's MCP tool")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, enabledHere);

const failure = (message: string, code: OrchestratorMcpFailure["code"] = "orchestration_error") =>
  new OrchestratorMcpFailure({ code, message });

const poolHere = Effect.fn("Nuko.machineMcpPool")(function* () {
  const holder = yield* NukoMachineMcpPoolHolder;
  if (holder.pool !== undefined) return holder.pool;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const path = yield* nukoLoginPath();
  const base = Object.fromEntries(
    Object.entries({ ...environment, PATH: path }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const oauth = Option.isSome(config)
    ? new NukoMcpOAuthStore(`${config.value.secretsDir}/machine-mcp-oauth`)
    : undefined;
  // Another call may have made the pool while this one read the login PATH.
  holder.pool ??= new NukoMachineMcpPool({
    environment: () => base,
    home,
    ...(oauth === undefined ? {} : { oauth }),
  });
  return holder.pool;
});

const serversHere = Effect.fn("Nuko.machineMcpServersHere")(function* () {
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const settings = Option.isNone(settingsService)
    ? undefined
    : yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  return yield* nukoMachineMcpServers({
    home: yield* HostProcess.HomeDirectory,
    platform: yield* HostProcess.Platform,
    environment: yield* HostProcess.Environment,
    settings,
  });
});

const fromPromise = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof NukoMachineMcpError
        ? failure(
            error.message,
            error.kind === "needs-sign-in" ? "capability_denied" : "orchestration_error",
          )
        : failure(error instanceof Error ? error.message : String(error)),
  });

const findServer = (servers: ReadonlyArray<NukoMachineMcpServer>, name: string) => {
  const server = servers.find((candidate) => candidate.name === name);
  return server === undefined
    ? Effect.fail(
        failure(
          `No MCP server named ${name} on this machine. t3_bot_mcp_list shows the servers here.`,
          "invalid_request",
        ),
      )
    : server.transport === undefined
      ? Effect.fail(
          failure(`${name} cannot start here: ${server.unsupported}`, "capability_denied"),
        )
      : Effect.succeed(server);
};

const listHere = Effect.fn("Nuko.machineMcpListHere")(function* (input: ListParameters) {
  const pool = yield* poolHere();
  const servers = yield* serversHere();
  const row = (server: NukoMachineMcpServer) => {
    if (server.transport === undefined)
      return {
        name: server.name,
        source: server.source,
        transport: "none" as const,
        state: "unsupported" as const,
        ...(server.unsupported === undefined ? {} : { note: server.unsupported }),
      };
    const state = pool.state(server.name);
    return {
      name: server.name,
      source: server.source,
      transport: server.transport.type,
      state: state.state,
      ...(state.note === undefined ? {} : { note: state.note }),
    };
  };
  if (input.server === undefined) {
    // Checking each HTTP server shows which need a sign-in here; stdio ones start on use.
    yield* Effect.forEach(
      servers.filter(
        (server) => server.transport?.type === "http" && pool.state(server.name).state !== "ready",
      ),
      (server) =>
        fromPromise((signal) =>
          pool.tools(server, AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)])),
        ).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
    return { servers: servers.map(row) };
  }
  const server = yield* findServer(servers, input.server);
  if (input.signInCallback !== undefined) {
    const callback = input.signInCallback;
    yield* fromPromise(() => pool.finishSignIn(server, callback));
  } else if (input.signIn === true) {
    const signInUrl = yield* fromPromise(() => pool.startSignIn(server));
    if (signInUrl !== undefined)
      return {
        servers: [row(server)],
        signInUrl,
        note: "Julio opens signInUrl once and approves. In a browser on this machine it finishes by itself. From another device the page it lands on (http://127.0.0.1...) does not load: pass that page's whole address as signInCallback. The link works for 15 minutes.",
      };
  }
  const listed = yield* fromPromise((signal) => pool.tools(server, signal)).pipe(Effect.result);
  if (listed._tag === "Failure") return { servers: [row(server)] };
  const tools = listed.success;
  const chosen =
    input.tool === undefined ? tools : tools.filter((tool) => tool.name === input.tool);
  if (input.tool !== undefined && chosen.length === 0)
    return yield* failure(
      `${server.name} has no tool named ${input.tool}. Its tools: ${tools.map((tool) => tool.name).join(", ")}.`,
      "invalid_request",
    );
  const described = chosen.map((tool) => ({
    name: tool.name,
    ...(tool.description === undefined
      ? {}
      : { description: tool.description.slice(0, MAX_DESCRIPTION_CHARS) }),
    inputSchema: tool.inputSchema,
  }));
  if (input.tool !== undefined || encodeJson(described).length <= MAX_LISTING_CHARS)
    return { servers: [row(server)], tools: described };
  return {
    servers: [row(server)],
    tools: described.map(({ inputSchema: _schema, ...tool }) => tool),
    note: "Input schemas are left out of a listing this long. Pass tool to see one tool's schema.",
  };
});

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** An MCP result as a Bot reads it: text and up to four images, within the size limits. */
export const nukoMachineMcpResult = (
  server: string,
  tool: string,
  result: {
    readonly content?: ReadonlyArray<unknown> | undefined;
    readonly structuredContent?: unknown;
    readonly isError?: boolean | undefined;
  },
): NukoMachineMcpCallResult => {
  const content: Array<NukoMachineMcpCallResult["content"][number]> = [];
  let textLeft = MAX_TEXT_CHARS;
  let images = 0;
  let truncated = false;
  const text = (value: string) => {
    if (textLeft <= 0) {
      truncated = true;
      return;
    }
    if (value.length > textLeft) truncated = true;
    const kept = value.slice(0, textLeft);
    textLeft -= kept.length;
    content.push({ type: "text", text: kept });
  };
  for (const block of result.content ?? []) {
    const item = (block ?? {}) as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") text(item.text);
    else if (item.type === "image" && typeof item.data === "string") {
      const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/png";
      const size = Math.floor((item.data.replace(/=+$/u, "").length * 3) / 4);
      if (!IMAGE_TYPES.has(mimeType))
        text(`[A ${mimeType} image of ${size} bytes, a type a Bot cannot see.]`);
      else if (size > IMAGE_READ_MAX_BYTES)
        text(
          `[A ${mimeType} image of ${size} bytes, over the ${IMAGE_READ_MAX_BYTES}-byte limit. Ask for a smaller capture.]`,
        );
      else if (images >= MAX_IMAGES) {
        truncated = true;
        text(`[A further ${mimeType} image left out: one answer carries at most ${MAX_IMAGES}.]`);
      } else {
        images++;
        content.push({ type: "image", mimeType, size, data: item.data });
      }
    } else if (item.type === "resource") {
      const resource = (item.resource ?? {}) as Record<string, unknown>;
      text(
        typeof resource.text === "string"
          ? `[Resource ${String(resource.uri ?? "")}]\n${resource.text}`
          : `[Resource ${String(resource.uri ?? "")}, ${String(resource.mimeType ?? "binary")}, not shown.]`,
      );
    } else if (item.type === "resource_link")
      text(
        `[Resource link ${String(item.uri ?? "")}${typeof item.name === "string" ? ` (${item.name})` : ""}]`,
      );
    else text(`[A ${String(item.type ?? "unknown")} block, not shown.]`);
  }
  const structured =
    result.structuredContent !== undefined &&
    encodeJson(result.structuredContent).length <= textLeft
      ? { structuredContent: result.structuredContent }
      : {};
  if (result.structuredContent !== undefined && !("structuredContent" in structured))
    truncated = true;
  return {
    server,
    tool,
    isError: result.isError === true,
    content,
    ...structured,
    ...(truncated ? { truncated: true as const } : {}),
  };
};

const callHere = Effect.fn("Nuko.machineMcpCallHere")(function* (input: CallParameters) {
  const pool = yield* poolHere();
  const server = yield* findServer(yield* serversHere(), input.server);
  const timeoutMs = (input.timeoutSeconds ?? MACHINE_MCP_DEFAULT_TIMEOUT_SECONDS) * 1000;
  const result = yield* fromPromise((signal) =>
    pool.call(server, input.tool, input.arguments ?? {}, timeoutMs, signal),
  );
  return nukoMachineMcpResult(server.name, input.tool, result);
});

const TOO_OLD = /'t3_bot_mcp_(?:list|call)' not found|Unknown tool:? '?t3_bot_mcp_/u;

const forward = Effect.fn("Nuko.machineMcpForward")(function* <
  T extends typeof NukoBotMcpList | typeof NukoBotMcpCall,
>(tool: T, environmentId: EnvironmentId, input: Tool.Parameters<T>) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.linkedEnvironments === false) return yield* linkedEnvironmentsOff;
  const forwarding = yield* Effect.serviceOption(PeerForwarding);
  if (Option.isNone(forwarding))
    return yield* failure("This machine cannot reach linked machines.");
  return yield* forwarding.value.call(scope, tool, environmentId, input).pipe(
    Effect.catchIf(
      (error) => TOO_OLD.test(error.message),
      Effect.fnUntraced(function* () {
        const links = yield* Effect.serviceOption(PeerLinks);
        const link = Option.isNone(links)
          ? Option.none()
          : yield* links.value.get(environmentId).pipe(Effect.orElseSucceed(Option.none));
        const machine = Option.isSome(link) ? link.value.label : environmentId;
        return yield* failure(
          `${machine}'s Nuko is too old to reach its MCP servers. Ask Julio to update Nuko on ${machine}, or use t3_bot_run there.`,
          "capability_denied",
        );
      }),
    ),
  );
});

/**
 * Who may reach MCP servers: a thread's forwarded call over a full-access link, or a thread at
 * full access here, Bot or worker, as with launching a full-access thread on that link.
 */
const authorize = Effect.fn("Nuko.machineMcpAuthorize")(function* (
  environmentId: EnvironmentId | undefined,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    const refusal = linkedBotCallRefusal(scope, LINKED_MCP, "thread");
    if (refusal !== undefined) return yield* failure(refusal, "capability_denied");
    return undefined;
  }
  const target = environmentId === undefined ? undefined : remoteTarget(scope, environmentId);
  if (target !== undefined) return target;
  const message =
    "This thread cannot reach MCP servers on this machine at its current mode. Use a thread at full access.";
  const clientMode =
    scope.client === undefined ? undefined : McpInvocationContext.clientModeCeiling(scope.client);
  if (
    (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access") ||
    (clientMode !== undefined &&
      (clientMode.runtimeMode !== "full-access" || clientMode.interactionMode !== "default"))
  )
    return yield* failure(message, "capability_denied");
  yield* assertFullAccess(yield* loadCaller(), message);
  return undefined;
});

export const nukoBotMcpList = Effect.fn("Nuko.botMcpList")(function* (input: ListParameters) {
  const target = yield* authorize(input.environmentId);
  return target === undefined
    ? yield* listHere(input)
    : yield* forward(NukoBotMcpList, target, input);
});

export const nukoBotMcpCall = Effect.fn("Nuko.botMcpCall")(function* (input: CallParameters) {
  const target = yield* authorize(input.environmentId);
  return target === undefined
    ? yield* callHere(input)
    : yield* forward(NukoBotMcpCall, target, input);
});

export const nukoBotMcpListHandler = McpToolAccess.writes(nukoBotMcpList, {
  linkedCallers: "allowed",
});
export const nukoBotMcpCallHandler = McpToolAccess.writes(nukoBotMcpCall, {
  linkedCallers: "allowed",
});
