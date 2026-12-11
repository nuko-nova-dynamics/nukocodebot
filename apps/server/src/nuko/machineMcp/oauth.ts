// oxlint-disable effecttsgo/node-builtin-import -- Promise code around the MCP SDK's OAuth client.
// oxlint-disable effecttsgo/global-timers -- A pending sign-in's listener stops after a while; the timer is unref'd.
// oxlint-disable effecttsgo/global-fetch -- One unauthenticated probe reads where the server keeps its OAuth metadata.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import {
  auth,
  extractWWWAuthenticateParams,
  type FetchLike,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

/** How long a sign-in link waits for its callback on this machine. */
const SIGN_IN_WAIT_MS = 15 * 60_000;

/**
 * Every OAuth secret this process has held for a server, so an error that echoes one (an
 * authorization server's error text, say) is hidden even after the SDK dropped it from the store.
 */
const seenSecrets = new Map<string, Set<string>>();
const remember = (serverUrl: string, ...values: ReadonlyArray<unknown>) => {
  const seen = seenSecrets.get(serverUrl) ?? new Set<string>();
  for (const value of values) if (typeof value === "string" && value.length >= 8) seen.add(value);
  seenSecrets.set(serverUrl, seen);
};
export const nukoOAuthSecrets = (serverUrl: string): ReadonlyArray<string> => [
  ...(seenSecrets.get(serverUrl) ?? []),
];

const refreshes = new Map<
  string,
  Promise<{ status: number; headers: [string, string][]; body: string }>
>();

/**
 * The fetch a signed-in server's transport uses. Calls that find the access token expired at
 * once would each refresh with the same refresh token, and a server that rotates it accepts only
 * the first: the rest share that first answer instead.
 */
export const nukoOAuthFetch: FetchLike = async (input, init) => {
  const body = init?.body;
  const form =
    body instanceof URLSearchParams
      ? body
      : typeof body === "string" && init?.method === "POST"
        ? new URLSearchParams(body)
        : undefined;
  const refreshToken =
    form?.get("grant_type") === "refresh_token" ? form.get("refresh_token") : null;
  if (refreshToken === null) return fetch(input, init);
  let pending = refreshes.get(refreshToken);
  if (pending === undefined) {
    pending = fetch(input, init).then(async (response) => ({
      status: response.status,
      headers: [...response.headers],
      body: await response.text(),
    }));
    refreshes.set(refreshToken, pending);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const forget = () => {
      clearTimeout(timer);
      if (refreshes.get(refreshToken) === pending) refreshes.delete(refreshToken);
    };
    timer = setTimeout(forget, 60_000);
    timer.unref?.();
    pending.then((answer) => {
      if (answer.status < 200 || answer.status >= 300) forget();
    }, forget);
  }
  const answer = await pending;
  return new Response(answer.body, { status: answer.status, headers: answer.headers });
};

interface OAuthSlot {
  redirectUrl?: string;
  state?: string;
  codeVerifier?: string;
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discoveryState?: OAuthDiscoveryState;
}

/** What Nuko keeps for one server's OAuth sign-in, on the machine that signed in only. */
interface SignInRecord extends OAuthSlot {
  serverUrl: string;
  /** An in-flight sign-in, kept apart so re-signing in never disturbs an active grant. */
  pending?: OAuthSlot;
  /** Which sign-in the active tokens belong to: a refresh begun before a new one cannot overwrite it. */
  grant?: string;
}

/**
 * One file per server URL in a folder only this user reads. The grant is Nuko's own client
 * registration, so it never shares a refresh token with a provider's sign-in, and it never
 * leaves this machine: other machines call the server through this one.
 */
export class NukoMcpOAuthStore {
  readonly folder: string;

  constructor(folder: string) {
    this.folder = folder;
  }

  private file(serverUrl: string) {
    const id = NodeCrypto.createHash("sha256").update(serverUrl).digest("hex").slice(0, 24);
    return NodePath.join(this.folder, `${id}.json`);
  }

  read(serverUrl: string): SignInRecord | undefined {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(this.file(serverUrl), "utf8")) as SignInRecord;
      return parsed.serverUrl === serverUrl ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  write(record: SignInRecord) {
    NodeFS.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const file = this.file(record.serverUrl);
    const temporary = `${file}.${process.pid}.tmp`;
    NodeFS.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    NodeFS.renameSync(temporary, file);
  }

  signedIn(serverUrl: string) {
    return this.read(serverUrl)?.tokens !== undefined;
  }
}

/** The SDK's OAuth client hooks, kept in the store as they change. */
export class NukoMcpOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | undefined;
  private readonly store: NukoMcpOAuthStore;
  private readonly serverUrl: string;
  private readonly slot: "active" | "pending";

  private readonly grant: string | undefined;

  constructor(store: NukoMcpOAuthStore, serverUrl: string, slot: "active" | "pending" = "active") {
    this.store = store;
    this.serverUrl = serverUrl;
    this.slot = slot;
    this.grant = this.record().grant;
  }

  private record(): SignInRecord {
    return this.store.read(this.serverUrl) ?? { serverUrl: this.serverUrl };
  }

  private current(): OAuthSlot {
    const record = this.record();
    return this.slot === "pending" ? (record.pending ?? {}) : record;
  }

  /** An active-slot write from before the latest sign-in, which must not touch its grant. */
  private stale(record: SignInRecord) {
    return this.slot === "active" && record.grant !== this.grant;
  }

  private update(change: Partial<OAuthSlot>) {
    const record = this.record();
    if (this.stale(record)) return;
    this.store.write(
      this.slot === "pending"
        ? { ...record, pending: { ...record.pending, ...change } }
        : { ...record, ...change },
    );
  }

  get redirectUrl() {
    return this.current().redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Nuko",
      redirect_uris: this.redirectUrl === undefined ? [] : [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state() {
    return this.current().state ?? "";
  }

  clientInformation() {
    const information = this.current().clientInformation;
    remember(this.serverUrl, information?.client_secret);
    return information;
  }

  saveClientInformation(clientInformation: StoredOAuthClientInformation) {
    remember(this.serverUrl, clientInformation.client_secret);
    this.update({ clientInformation });
  }

  tokens() {
    const tokens = this.current().tokens;
    remember(this.serverUrl, tokens?.access_token, tokens?.refresh_token);
    return tokens;
  }

  saveTokens(tokens: StoredOAuthTokens) {
    remember(this.serverUrl, tokens.access_token, tokens.refresh_token);
    this.update({ tokens });
  }

  redirectToAuthorization(authorizationUrl: URL) {
    this.authorizationUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string) {
    remember(this.serverUrl, codeVerifier);
    this.update({ codeVerifier });
  }

  codeVerifier() {
    const verifier = this.current().codeVerifier;
    if (verifier === undefined) throw new Error("No sign-in is waiting for this server.");
    remember(this.serverUrl, verifier);
    return verifier;
  }

  saveDiscoveryState(discoveryState: OAuthDiscoveryState) {
    this.update({ discoveryState });
  }

  discoveryState() {
    return this.current().discoveryState;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    const record = this.record();
    if (this.stale(record)) return;
    const target = this.slot === "pending" ? { ...record.pending } : { ...record };
    if (scope === "all" || scope === "client") delete target.clientInformation;
    if (scope === "all" || scope === "tokens") delete target.tokens;
    if (scope === "all" || scope === "verifier") delete target.codeVerifier;
    if (scope === "all" || scope === "discovery") delete target.discoveryState;
    this.store.write(
      this.slot === "pending"
        ? { ...record, pending: target }
        : { ...target, serverUrl: this.serverUrl },
    );
  }
}

const finishingSignIns = new Map<
  string,
  { readonly key: string; readonly promise: Promise<void> }
>();

/** Redeems a callback's code for tokens, after checking it answers this server's sign-in. */
export const nukoFinishMcpSignIn = async (
  store: NukoMcpOAuthStore,
  serverUrl: string,
  callback: URL,
) => {
  const pending = store.read(serverUrl)?.pending;
  const state = callback.searchParams.get("state");
  const code = callback.searchParams.get("code");
  if (pending?.state === undefined || state !== pending.state)
    throw new Error(
      "This sign-in link is not the one Nuko is waiting for. Start the sign-in again.",
    );
  if (!code)
    throw new Error(
      `The sign-in did not finish: ${callback.searchParams.get("error") ?? "no code came back"}.`,
    );
  const key = `${state}\0${code}`;
  const inFlight = finishingSignIns.get(serverUrl);
  if (inFlight !== undefined) {
    if (inFlight.key === key) return inFlight.promise;
    throw new Error(
      "This sign-in link is not the one Nuko is waiting for. Start the sign-in again.",
    );
  }
  const iss = callback.searchParams.get("iss") ?? undefined;
  const run = (async () => {
    await auth(new NukoMcpOAuthProvider(store, serverUrl, "pending"), {
      serverUrl,
      authorizationCode: code,
      ...(iss === undefined ? {} : { iss }),
    });
    const completed = store.read(serverUrl)?.pending;
    if (completed?.tokens === undefined)
      throw new Error("The sign-in did not finish: no tokens came back.");
    const { state: _state, codeVerifier: _verifier, ...signedIn } = completed;
    store.write({ serverUrl, ...signedIn, grant: NodeCrypto.randomUUID() });
    closePending(serverUrl);
  })();
  finishingSignIns.set(serverUrl, { key, promise: run });
  try {
    await run;
  } finally {
    if (finishingSignIns.get(serverUrl)?.promise === run) finishingSignIns.delete(serverUrl);
  }
};

/**
 * What the server's 401 names: some (Cloudflare Access, for one) keep their OAuth metadata at
 * an address only the `WWW-Authenticate` challenge gives.
 */
const challengeOf = async (serverUrl: string, sse = false) => {
  try {
    const response = await fetch(
      serverUrl,
      sse
        ? {
            method: "GET",
            headers: { accept: "text/event-stream" },
            signal: AbortSignal.timeout(15_000),
          }
        : {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "nuko-bot", version: "1.0.0" },
              },
            }),
            signal: AbortSignal.timeout(15_000),
          },
    );
    await response.body?.cancel();
    if (response.status !== 401 && response.status !== 403) return {};
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
    return {
      ...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }),
      ...(scope === undefined ? {} : { scope }),
    };
  } catch {
    return {};
  }
};

/** A sign-in waiting for its callback, by server URL: a second start returns the same link. */
const pendingSignIns = new Map<string, { link: Promise<string | undefined>; close: () => void }>();

const closePending = (serverUrl: string) => pendingSignIns.get(serverUrl)?.close();

/**
 * Starts a sign-in: registers Nuko with the server's authorization server if needed and returns
 * the link to open. Its redirect comes back to a listener on this machine's loopback address;
 * from another device, the address the browser lands on finishes it through `nukoFinishMcpSignIn`
 * instead.
 */
export const nukoStartMcpSignIn = (
  store: NukoMcpOAuthStore,
  serverUrl: string,
  onSignedIn: () => void,
  options?: {
    readonly sse?: boolean;
    /** A client registered by hand in Nuko's MCP settings, for a server without registration. */
    readonly client?: StoredOAuthClientInformation;
  },
): Promise<string | undefined> => {
  const waiting = pendingSignIns.get(serverUrl);
  if (waiting !== undefined) return waiting.link;
  const entry = { link: Promise.resolve<string | undefined>(undefined), close: () => {} };
  pendingSignIns.set(serverUrl, entry);
  entry.link = beginSignIn(
    store,
    serverUrl,
    onSignedIn,
    entry,
    options?.sse === true,
    options?.client,
  );
  entry.link.then(
    (url) => url === undefined && entry.close(),
    () => entry.close(),
  );
  return entry.link;
};

const beginSignIn = async (
  store: NukoMcpOAuthStore,
  serverUrl: string,
  onSignedIn: () => void,
  entry: { close: () => void },
  sse: boolean,
  client: StoredOAuthClientInformation | undefined,
) => {
  remember(serverUrl, client?.client_secret);
  const listener = NodeHttp.createServer();
  const stop = setTimeout(() => entry.close(), SIGN_IN_WAIT_MS);
  stop.unref?.();
  entry.close = () => {
    clearTimeout(stop);
    if (listener.listening) listener.close();
    if (pendingSignIns.get(serverUrl) === entry) pendingSignIns.delete(serverUrl);
  };
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  listener.unref();
  const port = (listener.address() as { port: number }).port;
  const previous = store.read(serverUrl);
  store.write({
    ...previous,
    serverUrl,
    pending: {
      redirectUrl: `http://127.0.0.1:${port}/callback`,
      state: NodeCrypto.randomBytes(24).toString("base64url"),
      ...(client === undefined ? {} : { clientInformation: client }),
    },
  });
  listener.on("request", (request, response) => {
    let callback: URL;
    try {
      callback = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (callback.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    nukoFinishMcpSignIn(store, serverUrl, callback).then(
      () => {
        response
          .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
          .end("Nuko is signed in. You can close this tab.");
        onSignedIn();
      },
      (error: unknown) => {
        response
          .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
          .end(error instanceof Error ? error.message : "The sign-in did not finish.");
      },
    );
  });
  const provider = new NukoMcpOAuthProvider(store, serverUrl, "pending");
  const result = await auth(provider, {
    serverUrl,
    ...(await challengeOf(serverUrl, sse)),
    fetchFn: nukoOAuthFetch,
    forceReauthorization: true,
  });
  return result === "AUTHORIZED" ? undefined : provider.authorizationUrl?.toString();
};
