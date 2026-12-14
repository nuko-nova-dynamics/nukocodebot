// oxlint-disable effecttsgo/global-timers -- Promise code around the MCP SDK; each idle timer is unref'd.
import {
  Client,
  InsufficientScopeError,
  SSEClientTransport,
  SseError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import type { NukoMachineMcpServer } from "./discovery.ts";
import { ownerWords } from "../owner.ts";
import {
  NukoMcpOAuthProvider,
  type NukoMcpOAuthStore,
  nukoFinishMcpSignIn,
  nukoOAuthFetch,
  nukoOAuthSecrets,
  nukoStartMcpSignIn,
} from "./oauth.ts";

/** How long a server keeps running with no calls; stateful ones keep what they hold until then. */
const MACHINE_MCP_IDLE_MS = 15 * 60_000;
const CONNECT_TIMEOUT_MS = 60_000;
const STDERR_LINES = 20;

export type NukoMachineMcpState = "ready" | "idle" | "needs-sign-in" | "offline";

// oxlint-disable-next-line effecttsgo/extends-native-error -- Thrown from promise code; the tool maps it.
export class NukoMachineMcpError extends Error {
  readonly kind: "needs-sign-in" | "offline" | "timeout" | "exited" | "failed";
  constructor(kind: NukoMachineMcpError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

interface Session {
  readonly key: string;
  /** An HTTP server's URL, which its OAuth sign-in belongs to. */
  readonly url: string | undefined;
  readonly client: Client;
  readonly stderr: string[];
  tools: ReadonlyArray<Tool>;
  closed: boolean;
  cancelIdle: (() => void) | undefined;
}

/** The parts of a URL that can carry a credential: its password, path, query and each query value. */
const urlParts = (url: string) => {
  try {
    const parsed = new URL(url);
    return [
      parsed.password,
      parsed.pathname,
      `${parsed.pathname}${parsed.search}`,
      parsed.search,
      ...parsed.searchParams.values(),
    ];
  } catch {
    return [];
  }
};

const valuePieces = (value: string) => {
  const words = value.split(/\s+/u);
  const assigned = words.flatMap((word) => {
    const equals = word.indexOf("=");
    return equals >= 0 ? [word.slice(equals + 1)] : [];
  });
  return [value, ...words, ...assigned];
};

/**
 * Values that must never reach a Bot: the URL past its origin, header and env values, and each
 * word of them, since a server may echo a token without its `Bearer ` prefix.
 */
const hiddenValues = (server: NukoMachineMcpServer) => {
  const transport = server.transport;
  if (transport === undefined) return [];
  const values =
    transport.type === "stdio"
      ? [...transport.args, ...transport.env.map((variable) => variable.value)]
      : [
          transport.url,
          ...urlParts(transport.url),
          ...transport.headers.map((h) => h.value),
          ...(transport.oauth?.clientSecret?.value ? [transport.oauth.clientSecret.value] : []),
          ...nukoOAuthSecrets(transport.url),
        ];
  return [...new Set(values.flatMap(valuePieces))]
    .filter((value) => value.length >= 8)
    .toSorted((a, b) => b.length - a.length);
};

const nukoHideServerValues = (server: NukoMachineMcpServer, text: string) => {
  let shown = text;
  for (const value of hiddenValues(server)) shown = shown.replaceAll(value, "[hidden]");
  return shown;
};

/**
 * The HTTP status of a transport failure: SdkHttpError's `.status`, or SseError's `.code`. A
 * JSON-RPC error's numeric `code` is the tool's own answer, not an HTTP status.
 */
const httpStatusOf = (error: unknown) => {
  if (SseError[Symbol.hasInstance](error)) return (error as { code?: number }).code;
  const status = (error as { status?: unknown } | undefined)?.status;
  return typeof status === "number" ? status : undefined;
};

const isUnauthorized = (error: unknown) => {
  if (
    UnauthorizedError[Symbol.hasInstance](error) ||
    InsufficientScopeError[Symbol.hasInstance](error)
  )
    return true;
  const status = httpStatusOf(error);
  return status === 401 || status === 403;
};

const signInError = (name: string) =>
  new NukoMachineMcpError(
    "needs-sign-in",
    `${name} needs a sign-in on this machine: it refused Nuko's request as unauthorized. Call t3_bot_mcp_list with server ${name} and signIn true here for a link ${ownerWords().name} opens once; Nuko then keeps the sign-in on this machine, and other machines call ${name} through it.`,
  );

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface NukoMachineMcpPoolOptions {
  /** The environment a stdio server starts with, before its own `env`. */
  readonly environment: () => Record<string, string>;
  readonly home: string;
  readonly idleMs?: number;
  /** Runs `close` once a server has been idle `ms`; returns a cancel. Tests run it directly. */
  readonly scheduleIdle?: (close: () => void, ms: number) => () => void;
  /** Where this machine keeps its OAuth sign-ins; without it, HTTP servers get no sign-in. */
  readonly oauth?: NukoMcpOAuthStore;
}

/** Bounds `run` by `signal` even for SDK steps (`SSEClientTransport.start`, OAuth refresh) that ignore it. */
const raceAbort = async <A>(
  signal: AbortSignal | undefined,
  run: () => Promise<A>,
  onAbort: () => void,
): Promise<A> => {
  if (signal === undefined) return run();
  if (signal.aborted) {
    onAbort();
    throw signal.reason ?? new Error("Aborted");
  }
  let abortListener: (() => void) | undefined;
  let gaveUp = false;
  const aborted = new Promise<never>((_resolve, reject) => {
    abortListener = () => {
      gaveUp = true;
      onAbort();
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", abortListener, { once: true });
  });
  const work = run();
  // The SDK step may still open a stream after the abort; close again once it settles.
  const settle = () => gaveUp && onAbort();
  work.then(settle, settle);
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (abortListener !== undefined) signal.removeEventListener("abort", abortListener);
  }
};

const scheduleTimer = (close: () => void, ms: number) => {
  const timer = setTimeout(close, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * One live MCP client per server on this machine. A stdio server keeps running between calls,
 * so whatever it holds (a browser, Computer Use bindings) is still there on the next call; it
 * closes after `idleMs` without calls, and a server that exited starts again on the next call.
 */
export class NukoMachineMcpPool {
  private readonly sessions = new Map<string, Session>();
  private readonly starting = new Map<
    string,
    { readonly key: string; readonly promise: Promise<Session> }
  >();
  private readonly lastFailure = new Map<string, NukoMachineMcpError>();

  private readonly options: NukoMachineMcpPoolOptions;

  constructor(options: NukoMachineMcpPoolOptions) {
    this.options = options;
  }

  state(name: string): { state: NukoMachineMcpState; note?: string } {
    if (this.sessions.get(name)?.closed === false) return { state: "ready" };
    const failure = this.lastFailure.get(name);
    if (failure?.kind === "needs-sign-in") return { state: "needs-sign-in", note: failure.message };
    if (failure !== undefined) return { state: "offline", note: failure.message };
    return { state: "idle" };
  }

  /** Whether Nuko holds an OAuth sign-in for this HTTP server on this machine. */
  signedIn(server: NukoMachineMcpServer) {
    return (
      server.transport?.type === "http" &&
      this.options.oauth?.signedIn(server.transport.url) === true
    );
  }

  /**
   * Starts an OAuth sign-in for an HTTP server and returns the link to open, or undefined when
   * Nuko is already signed in. The next call after it finishes starts a signed-in session.
   */
  async startSignIn(server: NukoMachineMcpServer) {
    const store = this.options.oauth;
    if (server.transport?.type !== "http" || store === undefined)
      throw new NukoMachineMcpError(
        "failed",
        `${server.name} is not an HTTP server Nuko signs in to.`,
      );
    const url = server.transport.url;
    try {
      const configured = server.transport.oauth;
      return await nukoStartMcpSignIn(store, url, () => this.signedInNow(server.name, url), {
        sse: server.sse === true,
        ...(configured === undefined
          ? {}
          : {
              client: {
                client_id: configured.clientId,
                ...(configured.clientSecret?.value
                  ? { client_secret: configured.clientSecret.value }
                  : {}),
              },
            }),
      });
    } catch (error) {
      throw new NukoMachineMcpError(
        "failed",
        nukoHideServerValues(server, `${server.name}'s sign-in did not start: ${errorText(error)}`),
      );
    }
  }

  /** Finishes a sign-in from the address the browser landed on after approving it. */
  async finishSignIn(server: NukoMachineMcpServer, callback: string) {
    const store = this.options.oauth;
    if (server.transport?.type !== "http" || store === undefined)
      throw new NukoMachineMcpError(
        "failed",
        `${server.name} is not an HTTP server Nuko signs in to.`,
      );
    try {
      await nukoFinishMcpSignIn(store, server.transport.url, new URL(callback));
    } catch (error) {
      throw new NukoMachineMcpError(
        "failed",
        nukoHideServerValues(
          server,
          `${server.name}'s sign-in did not finish: ${errorText(error)}`,
        ),
      );
    }
    this.signedInNow(server.name, server.transport.url);
  }

  /** A new sign-in replaces the grant for its URL, so every session on that URL starts again. */
  private signedInNow(name: string, url: string) {
    this.lastFailure.delete(name);
    for (const [other, live] of this.sessions) {
      if (other !== name && live.url !== url) continue;
      this.lastFailure.delete(other);
      this.evict(other, live);
    }
  }

  async tools(server: NukoMachineMcpServer, signal?: AbortSignal) {
    return (await this.session(server, signal)).tools;
  }

  async call(
    server: NukoMachineMcpServer,
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const session = await this.session(server, signal);
    this.touch(server.name, session);
    try {
      const result = await session.client.callTool(
        { name: tool, arguments: args },
        { timeout: timeoutMs, maxTotalTimeout: timeoutMs, ...(signal ? { signal } : {}) },
      );
      return result as CallToolResult;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "REQUEST_TIMEOUT")
        throw new NukoMachineMcpError(
          "timeout",
          `${tool} did not answer within ${Math.round(timeoutMs / 1000)} seconds. The server keeps running; give a longer timeoutSeconds for slow work.`,
        );
      if (server.transport?.type === "http" && isUnauthorized(error)) {
        const failure = signInError(server.name);
        this.lastFailure.set(server.name, failure);
        this.evict(server.name, session);
        throw failure;
      }
      if (server.transport?.type === "http" && httpStatusOf(error) === 404) {
        this.evict(server.name, session);
        throw new NukoMachineMcpError(
          "exited",
          `${server.name}'s session expired, so it starts again on the next call.`,
        );
      }
      if (session.closed || code === "CONNECTION_CLOSED") {
        this.evict(server.name, session);
        throw new NukoMachineMcpError(
          "exited",
          `${server.name} exited during the call, so it may or may not have acted. It starts again on the next call.${this.stderrNote(server, session)}`,
        );
      }
      throw new NukoMachineMcpError(
        "failed",
        nukoHideServerValues(server, `${tool} failed: ${errorText(error)}`),
      );
    } finally {
      if (!session.closed && this.sessions.get(server.name) === session)
        this.touch(server.name, session);
    }
  }

  async closeAll() {
    const open = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(open.map((session) => this.close(session)));
  }

  private stderrNote(server: NukoMachineMcpServer, session: Session) {
    const tail = session.stderr.join("").trim();
    return tail === ""
      ? ""
      : ` Its last output: ${nukoHideServerValues(server, tail.slice(-1_500))}`;
  }

  private keyOf(server: NukoMachineMcpServer) {
    return JSON.stringify([server.transport, server.cwd ?? null, server.sse ?? false]);
  }

  private async session(server: NukoMachineMcpServer, signal?: AbortSignal): Promise<Session> {
    const key = this.keyOf(server);
    const live = this.sessions.get(server.name);
    if (live !== undefined && !live.closed && live.key === key) return live;
    if (live !== undefined) {
      this.sessions.delete(server.name);
      void this.close(live);
    }
    const pending = this.starting.get(server.name);
    if (pending !== undefined && pending.key === key) return pending.promise;
    const entry = {
      key,
      promise: this.start(server, key, signal).finally(() => {
        if (this.starting.get(server.name) === entry) this.starting.delete(server.name);
      }),
    };
    this.starting.set(server.name, entry);
    return entry.promise;
  }

  private transportFor(server: NukoMachineMcpServer, stderr: string[]): Transport {
    const transport = server.transport!;
    if (transport.type === "http") {
      const headers = Object.fromEntries(transport.headers.map((h) => [h.name, h.value]));
      const url = new URL(transport.url);
      const store = this.options.oauth;
      // Only a server Nuko signed in to gets the provider, so one that needs a sign-in reports it
      // instead of registering a new OAuth client on every attempt.
      const options = {
        requestInit: { headers },
        ...(store?.signedIn(transport.url) === true
          ? { authProvider: new NukoMcpOAuthProvider(store, transport.url), fetch: nukoOAuthFetch }
          : {}),
      };
      return server.sse === true
        ? new SSEClientTransport(url, options)
        : new StreamableHTTPClientTransport(url, options);
    }
    const stdio = new StdioClientTransport({
      command: transport.command,
      args: [...transport.args],
      env: {
        ...this.options.environment(),
        ...Object.fromEntries(transport.env.map((variable) => [variable.name, variable.value])),
      },
      cwd: server.cwd ?? this.options.home,
      stderr: "pipe",
    });
    stdio.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk.toString("utf8"));
      if (stderr.length > STDERR_LINES) stderr.splice(0, stderr.length - STDERR_LINES);
    });
    return stdio;
  }

  private async start(
    server: NukoMachineMcpServer,
    key: string,
    signal?: AbortSignal,
  ): Promise<Session> {
    if (server.transport === undefined)
      throw new NukoMachineMcpError("offline", server.unsupported ?? "It cannot start here.");
    const stderr: string[] = [];
    const client = new Client({ name: "nuko-bot", version: "1.0.0" });
    const session: Session = {
      key,
      url: server.transport.type === "http" ? server.transport.url : undefined,
      client,
      stderr,
      tools: [],
      closed: false,
      cancelIdle: undefined,
    };
    const transport = this.transportFor(server, stderr);
    try {
      await raceAbort(
        signal,
        async () => {
          await client.connect(transport, {
            timeout: CONNECT_TIMEOUT_MS,
            ...(signal ? { signal } : {}),
          });
          if (signal?.aborted) return;
          client.onclose = () => {
            session.closed = true;
            session.cancelIdle?.();
            if (this.sessions.get(server.name) === session) this.sessions.delete(server.name);
          };
          session.tools = (
            await client.listTools(undefined, {
              timeout: CONNECT_TIMEOUT_MS,
              ...(signal ? { signal } : {}),
            })
          ).tools;
        },
        () => {
          void transport.close().catch(() => undefined);
        },
      );
    } catch (error) {
      session.closed = true;
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      const failure =
        server.transport.type === "http" && isUnauthorized(error)
          ? signInError(server.name)
          : new NukoMachineMcpError(
              "offline",
              nukoHideServerValues(server, `${server.name} did not start: ${errorText(error)}`) +
                this.stderrNote(server, session),
            );
      this.lastFailure.set(server.name, failure);
      throw failure;
    }
    // A start for another config that began or finished meanwhile wins; this one stands down.
    const newer = this.starting.get(server.name);
    const live = this.sessions.get(server.name);
    if (
      (newer !== undefined && newer.key !== key) ||
      (live !== undefined && !live.closed && live.key !== key)
    ) {
      await this.close(session);
      throw new NukoMachineMcpError(
        "exited",
        `${server.name}'s configuration changed while it started. Call it again.`,
      );
    }
    this.lastFailure.delete(server.name);
    this.sessions.set(server.name, session);
    this.touch(server.name, session);
    return session;
  }

  private touch(name: string, session: Session) {
    session.cancelIdle?.();
    session.cancelIdle = (this.options.scheduleIdle ?? scheduleTimer)(() => {
      if (this.sessions.get(name) === session) this.sessions.delete(name);
      void this.close(session);
    }, this.options.idleMs ?? MACHINE_MCP_IDLE_MS);
  }

  private evict(name: string, session: Session) {
    if (this.sessions.get(name) === session) this.sessions.delete(name);
    void this.close(session);
  }

  private async close(session: Session) {
    session.cancelIdle?.();
    session.closed = true;
    await session.client.close().catch(() => undefined);
  }
}
