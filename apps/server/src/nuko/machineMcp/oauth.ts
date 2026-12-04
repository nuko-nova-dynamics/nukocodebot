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
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

/** How long a sign-in link waits for its callback on this machine. */
const SIGN_IN_WAIT_MS = 15 * 60_000;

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
    return this.record().clientInformation;
  }

  saveClientInformation(clientInformation: StoredOAuthClientInformation) {
    this.update({ clientInformation });
  }

  tokens() {
    return this.record().tokens;
  }

  saveTokens(tokens: StoredOAuthTokens) {
    this.update({ tokens });
  }

  redirectToAuthorization(authorizationUrl: URL) {
    this.authorizationUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string) {
    this.update({ codeVerifier });
  }

  codeVerifier() {
    const verifier = this.record().codeVerifier;
    if (verifier === undefined) throw new Error("No sign-in is waiting for this server.");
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

/**
 * Starts a sign-in: registers Nuko with the server's authorization server if needed and returns
 * the link to open. Its redirect comes back to a listener on this machine's loopback address;
 * from another device, the address the browser lands on finishes it through
 * `nukoFinishMcpSignIn` instead.
 */
export const nukoStartMcpSignIn = async (
  store: NukoMcpOAuthStore,
  serverUrl: string,
  onSignedIn: () => void,
) => {
  const listener = NodeHttp.createServer();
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
  const stop = setTimeout(() => listener.close(), SIGN_IN_WAIT_MS);
  stop.unref?.();
  listener.on("request", (request, response) => {
    const callback = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (callback.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    nukoFinishMcpSignIn(store, serverUrl, callback).then(
      () => {
        response
          .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
          .end("Nuko is signed in. You can close this tab.");
        clearTimeout(stop);
        listener.close();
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
  try {
    const result = await auth(provider, { serverUrl, ...(await challengeOf(serverUrl)) });
    if (result === "AUTHORIZED") {
      clearTimeout(stop);
      listener.close();
      return undefined;
    }
  } catch (error) {
    clearTimeout(stop);
    listener.close();
    throw error;
  }
  return provider.authorizationUrl?.toString();
};
