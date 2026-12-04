// @effect-diagnostics nodeBuiltinImport:off - Promise code around the MCP SDK's OAuth client.
// @effect-diagnostics globalTimers:off - A pending sign-in's listener stops after a while; the timer is unref'd.
// @effect-diagnostics globalFetch:off - One unauthenticated probe reads where the server keeps its OAuth metadata.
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
    const forget = () => refreshes.delete(refreshToken);
    pending.catch(forget);
    setTimeout(forget, 60_000).unref?.();
  }
  const answer = await pending;
  return new Response(answer.body, { status: answer.status, headers: answer.headers });
};

/** What Nuko keeps for one server's OAuth sign-in, on the machine that signed in only. */
interface SignInRecord {
  serverUrl: string;
  redirectUrl?: string;
  state?: string;
  codeVerifier?: string;
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discoveryState?: OAuthDiscoveryState;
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

  constructor(store: NukoMcpOAuthStore, serverUrl: string) {
    this.store = store;
    this.serverUrl = serverUrl;
  }

  private record(): SignInRecord {
    return this.store.read(this.serverUrl) ?? { serverUrl: this.serverUrl };
  }

  private update(change: Partial<SignInRecord>) {
    this.store.write({ ...this.record(), ...change });
  }

  get redirectUrl() {
    return this.record().redirectUrl;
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
    return this.record().state ?? "";
  }

  clientInformation() {
    const information = this.record().clientInformation;
    remember(this.serverUrl, information?.client_secret);
    return information;
  }

  saveClientInformation(clientInformation: StoredOAuthClientInformation) {
    remember(this.serverUrl, clientInformation.client_secret);
    this.update({ clientInformation });
  }

  tokens() {
    const tokens = this.record().tokens;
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
    const verifier = this.record().codeVerifier;
    if (verifier === undefined) throw new Error("No sign-in is waiting for this server.");
    remember(this.serverUrl, verifier);
    return verifier;
  }

  saveDiscoveryState(discoveryState: OAuthDiscoveryState) {
    this.update({ discoveryState });
  }

  discoveryState() {
    return this.record().discoveryState;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    const record = this.record();
    if (scope === "all" || scope === "client") delete record.clientInformation;
    if (scope === "all" || scope === "tokens") delete record.tokens;
    if (scope === "all" || scope === "verifier") delete record.codeVerifier;
    if (scope === "all" || scope === "discovery") delete record.discoveryState;
    this.store.write(record);
  }
}

/** Redeems a callback's code for tokens, after checking it answers this server's sign-in. */
export const nukoFinishMcpSignIn = async (
  store: NukoMcpOAuthStore,
  serverUrl: string,
  callback: URL,
) => {
  const record = store.read(serverUrl);
  const code = callback.searchParams.get("code");
  if (record?.state === undefined || callback.searchParams.get("state") !== record.state)
    throw new Error(
      "This sign-in link is not the one Nuko is waiting for. Start the sign-in again.",
    );
  if (code === null)
    throw new Error(
      `The sign-in did not finish: ${callback.searchParams.get("error") ?? "no code came back"}.`,
    );
  const iss = callback.searchParams.get("iss") ?? undefined;
  await auth(new NukoMcpOAuthProvider(store, serverUrl), {
    serverUrl,
    authorizationCode: code,
    ...(iss === undefined ? {} : { iss }),
  });
  const { state: _state, codeVerifier: _verifier, ...signedIn } = store.read(serverUrl)!;
  store.write(signedIn);
  closePending(serverUrl);
};

/**
 * What the server's 401 names: some (Cloudflare Access, for one) keep their OAuth metadata at
 * an address only the `WWW-Authenticate` challenge gives.
 */
const challengeOf = async (serverUrl: string) => {
  try {
    const response = await fetch(serverUrl, {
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
    });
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
 * the link to open, or undefined when Nuko is already signed in. Its redirect comes back to a
 * listener on this machine's loopback address; from another device, the address the browser
 * lands on finishes it through `nukoFinishMcpSignIn` instead.
 */
export const nukoStartMcpSignIn = (
  store: NukoMcpOAuthStore,
  serverUrl: string,
  onSignedIn: () => void,
): Promise<string | undefined> => {
  const waiting = pendingSignIns.get(serverUrl);
  if (waiting !== undefined) return waiting.link;
  const entry = { link: Promise.resolve<string | undefined>(undefined), close: () => {} };
  pendingSignIns.set(serverUrl, entry);
  entry.link = beginSignIn(store, serverUrl, onSignedIn, entry);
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
) => {
  const listener = NodeHttp.createServer();
  const stop = setTimeout(() => entry.close(), SIGN_IN_WAIT_MS);
  stop.unref?.();
  entry.close = () => {
    clearTimeout(stop);
    listener.close();
    if (pendingSignIns.get(serverUrl) === entry) pendingSignIns.delete(serverUrl);
  };
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const port = (listener.address() as { port: number }).port;
  const previous = store.read(serverUrl);
  store.write({
    serverUrl,
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    state: NodeCrypto.randomBytes(24).toString("base64url"),
    // A new redirect address needs a registration that names it.
    ...(previous?.tokens === undefined ? {} : { tokens: previous.tokens }),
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
  const provider = new NukoMcpOAuthProvider(store, serverUrl);
  const result = await auth(provider, {
    serverUrl,
    ...(await challengeOf(serverUrl)),
    fetchFn: nukoOAuthFetch,
  });
  return result === "AUTHORIZED" ? undefined : provider.authorizationUrl?.toString();
};
