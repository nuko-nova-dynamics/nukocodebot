// oxlint-disable-next-line effecttsgo/node-builtin-import -- The file flags prevent blocking on a pipe.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Read a regular key file without blocking on a pipe.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp2 from "node:http2";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { createApnsProviderTokenCache, parseApnsPrivateKey } from "./apnsJwt.ts";

const CONFIG_ERROR = "Invalid Nuko APNs configuration.";
const REQUEST_ERROR = "APNs request failed.";
const DEADLINE_MS = 10_000;
const MAX_PAYLOAD_BYTES = 4_096;
const MAX_ERROR_BYTES = 4_096;
const MAX_KEY_BYTES = 4_096;

const APNS_ORIGINS = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

const REASONS_BY_STATUS = new Map<number, ReadonlySet<string>>([
  [
    400,
    new Set([
      "BadCollapseId",
      "BadDeviceToken",
      "BadExpirationDate",
      "BadMessageId",
      "BadPriority",
      "BadTopic",
      "DeviceTokenNotForTopic",
      "DuplicateHeaders",
      "IdleTimeout",
      "InvalidPushType",
      "MissingDeviceToken",
      "MissingTopic",
      "PayloadEmpty",
      "TopicDisallowed",
    ]),
  ],
  [
    403,
    new Set([
      "BadCertificate",
      "BadCertificateEnvironment",
      "BadEnvironmentKeyIdInToken",
      "ExpiredProviderToken",
      "Forbidden",
      "InvalidProviderToken",
      "MissingProviderToken",
      "UnrelatedKeyIdInToken",
    ]),
  ],
  [404, new Set(["BadPath"])],
  [405, new Set(["MethodNotAllowed"])],
  [410, new Set(["ExpiredToken", "Unregistered"])],
  [413, new Set(["PayloadTooLarge"])],
  [429, new Set(["TooManyProviderTokenUpdates", "TooManyRequests"])],
  [500, new Set(["InternalServerError"])],
  [503, new Set(["ServiceUnavailable", "Shutdown"])],
]);

export interface ApnsConfig {
  readonly bundleId: string;
  readonly environment: keyof typeof APNS_ORIGINS;
  readonly keyId: string;
  readonly teamId: string;
  readonly privateKey: Redacted.Redacted<string>;
}

export async function readApnsConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ApnsConfig | null> {
  const {
    NUKO_APNS_KEY_PATH: keyPath,
    NUKO_APNS_KEY_ID: keyId,
    NUKO_APNS_TEAM_ID: teamId,
    NUKO_APNS_BUNDLE_ID: bundleId,
    NUKO_APNS_ENVIRONMENT: environment,
  } = env;
  if ([keyPath, keyId, teamId, bundleId, environment].every((value) => value === undefined)) {
    return null;
  }
  if (
    !keyPath ||
    !keyId ||
    !/^[A-Z0-9]{10}$/u.test(keyId) ||
    !teamId ||
    !/^[A-Z0-9]{10}$/u.test(teamId) ||
    !bundleId ||
    !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/u.test(bundleId) ||
    (environment !== "sandbox" && environment !== "production")
  ) {
    throw new Error(CONFIG_ERROR);
  }

  try {
    await using file = await NodeFSP.open(
      keyPath,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_KEY_BYTES) throw new Error(CONFIG_ERROR);
    const bytes = Buffer.alloc(MAX_KEY_BYTES + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > MAX_KEY_BYTES) throw new Error(CONFIG_ERROR);
    const privateKey = Redacted.make(bytes.toString("utf8", 0, bytesRead));
    parseApnsPrivateKey(privateKey);
    return { bundleId, environment, keyId, teamId, privateKey };
  } catch {
    throw new Error(CONFIG_ERROR);
  }
}

interface ApnsRequest {
  readonly token: string;
  readonly kind: "alert" | "background";
  readonly payload: unknown;
  readonly expiration?: number;
  readonly collapseId?: string;
}

interface ApnsResponse {
  readonly status: number;
  readonly reason: string | null;
  readonly invalidAt: number | null;
}

function decodeResponse(status: number, body: string): ApnsResponse {
  const allowedReasons = REASONS_BY_STATUS.get(status);
  if (allowedReasons && body) {
    try {
      const result: unknown = JSON.parse(body);
      if (
        typeof result === "object" &&
        result !== null &&
        "reason" in result &&
        typeof result.reason === "string" &&
        allowedReasons.has(result.reason)
      ) {
        const invalidAt =
          status === 410 &&
          "timestamp" in result &&
          typeof result.timestamp === "number" &&
          Number.isSafeInteger(result.timestamp) &&
          result.timestamp > 0
            ? result.timestamp
            : null;
        return { status, reason: result.reason, invalidAt };
      }
    } catch {
      // Error bodies may contain arbitrary text. Expose only known APNs codes.
    }
  }
  return { status, reason: null, invalidAt: null };
}

class ApnsDeadlineError extends Schema.TaggedError<ApnsDeadlineError>()("ApnsDeadlineError", {}) {
  override get message(): string {
    return REQUEST_ERROR;
  }
}

export const isApnsDeadline = Schema.is(ApnsDeadlineError);

function sendRequest(
  session: NodeHttp2.ClientHttp2Session,
  headers: NodeHttp2.OutgoingHttpHeaders,
  payload: string,
  disconnect: () => void,
): Promise<ApnsResponse> {
  const request = session.request(headers);
  return new Promise((resolve, reject) => {
    const fail = () => {
      clearTimeout(timeout);
      reject(new Error(REQUEST_ERROR));
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- The deadline owns the raw stream cancellation.
    const timeout = setTimeout(() => {
      reject(new ApnsDeadlineError({}));
      disconnect();
    }, DEADLINE_MS);
    let status: number | undefined;
    let responseBytes = 0;
    const chunks: Buffer[] = [];
    request.once("response", (response) => {
      status = response[":status"];
    });
    request.on("data", (chunk: Buffer) => {
      responseBytes += chunk.length;
      if (responseBytes <= MAX_ERROR_BYTES) chunks.push(chunk);
    });
    request.once("error", fail);
    request.once("close", fail);
    request.once("end", () => {
      if (status === undefined || request.rstCode !== NodeHttp2.constants.NGHTTP2_NO_ERROR) {
        fail();
        return;
      }
      clearTimeout(timeout);
      const body = responseBytes <= MAX_ERROR_BYTES ? Buffer.concat(chunks).toString("utf8") : "";
      resolve(decodeResponse(status, body));
    });
    request.end(payload);
  });
}

export function createApnsClient(config: ApnsConfig, testOrigin?: string) {
  const origin = new URL(testOrigin ?? APNS_ORIGINS[config.environment]);
  if (
    testOrigin !== undefined &&
    (origin.protocol !== "http:" ||
      !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname) ||
      !origin.port ||
      origin.username ||
      origin.password)
  ) {
    throw new Error("APNs test origin must use a loopback HTTP port.");
  }

  const providerTokens = createApnsProviderTokenCache(config);
  const timedOutSessions = new WeakSet<NodeHttp2.ClientHttp2Session>();
  const sessions = new Set<NodeHttp2.ClientHttp2Session>();
  let session: NodeHttp2.ClientHttp2Session | undefined;
  let closed = false;

  function getSession() {
    if (session && !session.closed && !session.destroyed) return session;
    const next = NodeHttp2.connect(origin, {
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      peerMaxConcurrentStreams: 1,
      settings: { enablePush: false },
    });
    next.on("error", () => {});
    next.once("close", () => sessions.delete(next));
    sessions.add(next);
    session = next;
    return next;
  }

  async function send(input: ApnsRequest): Promise<ApnsResponse> {
    try {
      if (
        closed ||
        !input.token ||
        input.token.length % 2 !== 0 ||
        /[^A-Fa-f0-9]/u.test(input.token)
      ) {
        throw new Error(REQUEST_ERROR);
      }
      const payload = JSON.stringify(input.payload);
      if (!payload || Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES)
        throw new Error(REQUEST_ERROR);
      const jwt = providerTokens.getJwt(Effect.runSync(Clock.currentTimeMillis));
      const headers: NodeHttp2.OutgoingHttpHeaders = {
        ":method": "POST",
        ":path": `/3/device/${input.token}`,
        authorization: `bearer ${jwt}`,
        "apns-topic": config.bundleId,
        "apns-push-type": input.kind,
        "apns-priority": input.kind === "background" ? "5" : "10",
        "content-type": "application/json",
        ...(input.expiration === undefined ? {} : { "apns-expiration": String(input.expiration) }),
        ...(input.collapseId === undefined ? {} : { "apns-collapse-id": input.collapseId }),
        [NodeHttp2.sensitiveHeaders]: [":path", "authorization"],
      };
      const attempt = async () => {
        const connection = getSession();
        try {
          return await sendRequest(connection, headers, payload, () => {
            timedOutSessions.add(connection);
            connection.destroy();
          });
        } catch (error) {
          if (timedOutSessions.has(connection)) throw new ApnsDeadlineError({});
          throw error;
        }
      };
      try {
        return await attempt();
      } catch (error) {
        if (!closed && isApnsDeadline(error)) return await attempt();
        throw error;
      }
    } catch (error) {
      if (isApnsDeadline(error)) throw error;
      // oxlint-disable-next-line eslint/preserve-caught-error -- the caught error can name the device token or the provider JWT
      throw new Error(REQUEST_ERROR);
    }
  }

  function close(): void {
    closed = true;
    providerTokens.clear();
    for (const opened of sessions) opened.destroy();
  }

  return { send, close };
}
