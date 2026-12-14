// oxlint-disable effecttsgo/node-builtin-import -- Pins validated DNS addresses directly onto a proxy-free Node HTTP/HTTPS transport to prevent SSRF and DNS rebinding.
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const HTTP_SAFE_MAX_BYTES = 256 * 1024;
const HTTP_SAFE_TIMEOUT_MS = 15_000;

// Dedicated direct agents with empty proxyEnv ignore NODE_USE_ENV_PROXY / HTTP(S)_PROXY so
// an upstream proxy can never bypass our DNS/IP validation.
const directHttpAgent = new NodeHttp.Agent({
  keepAlive: false,
  proxyEnv: {},
} as NodeHttp.AgentOptions);
const directHttpsAgent = new NodeHttps.Agent({
  keepAlive: false,
  proxyEnv: {},
} as NodeHttps.AgentOptions);

export class SafeHttpError extends Schema.TaggedError<SafeHttpError>()("NukoSafeHttpError", {
  message: Schema.String,
}) {}

export interface SafeHttpResponse {
  readonly status: number;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly contentLength?: string | null | undefined;
  readonly body: string;
  /** SHA-256 of the raw response bytes before UTF-8 decoding (preserves binary differences). */
  readonly bodySha256?: string | undefined;
  readonly truncated: boolean;
}

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

const parseIpv4Octets = (ip: string): readonly [number, number, number, number] | null => {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
};

const isBlockedIpv4 = (ip: string): boolean => {
  const octets = parseIpv4Octets(ip);
  if (octets === null) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
};

const expandIpv6Groups = (raw: string): ReadonlyArray<number> | null => {
  const ip = raw.split("%")[0]!.toLowerCase();
  let normalized = ip;
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(ip.slice(lastColon + 1));
    if (octets === null) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1]!.split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/u.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
};

export const isBlockedIp = (ip: string): boolean => {
  const stripped = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const family = NodeNet.isIP(stripped.split("%")[0]!);
  if (family === 4) return isBlockedIpv4(stripped);
  if (family !== 6) return true;
  const g = expandIpv6Groups(stripped);
  if (g === null) return true;
  // Allow only IANA Global Unicast (2000::/3). Everything outside 2000::/3 — including ::/128,
  // ::1, ::ffff:0:0/96, ::ffff:0:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, 100:0:0:1::/64,
  // 5f00::/16 (SRv6), fc00::/7, fe80::/10, fec0::/10, and ff00::/8 — is non-global.
  if ((g[0]! & 0xe000) !== 0x2000) return true;
  // Exclude non-global special-purpose ranges allocated inside 2000::/3:
  // 2001::/23 (IETF protocol assignments: Teredo, BMWG, ORCHID, etc.)
  if (g[0] === 0x2001 && (g[1]! & 0xfe00) === 0) return true;
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 2002::/16 (6to4 translation)
  if (g[0] === 0x2002) return true;
  // 3fff::/20 (RFC 9637 documentation)
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return true;
  return false;
};

/** Validates URL syntax and static host/scheme safety without DNS resolution. */
export const validatePublicHttpUrl = (rawUrl: string): URL | string => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "URL is not valid.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "Only http:// and https:// URLs are allowed.";
  }
  if (url.username !== "" || url.password !== "") {
    return "URLs with embedded credentials are not allowed.";
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (host === "") return "URL must include a hostname.";
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return "Private, loopback, and local network hosts are not allowed.";
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (NodeNet.isIP(bare) !== 0 && isBlockedIp(bare)) {
    return "Private, loopback, and link-local IP addresses are not allowed.";
  }
  return url;
};

/** Strips query parameters and fragments from a URL before including it in routine/wake text. */
export const sanitizeEventUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split("?")[0]!.split("#")[0]!;
  }
};

export interface SafeHttpLookupResult {
  readonly address: string;
  readonly family: number;
}

export type SafeDnsLookup = (hostname: string) => Promise<ReadonlyArray<SafeHttpLookupResult>>;

const defaultDnsLookup: SafeDnsLookup = (hostname) =>
  NodeDnsPromises.lookup(hostname, { all: true, verbatim: true });

export const fetchPublicHttp = Effect.fn("Nuko.fetchPublicHttp")(function* (
  rawUrl: string,
  options?: {
    readonly etag?: string | null | undefined;
    readonly lastModified?: string | null | undefined;
    readonly maxBytes?: number | undefined;
    readonly timeoutMs?: number | undefined;
    readonly lookup?: SafeDnsLookup | undefined;
  },
) {
  const parsed = validatePublicHttpUrl(rawUrl);
  if (typeof parsed === "string") {
    return yield* new SafeHttpError({ message: parsed });
  }
  const timeoutMs = options?.timeoutMs ?? HTTP_SAFE_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? HTTP_SAFE_MAX_BYTES;
  const bareHost =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;

  const run = Effect.gen(function* () {
    const resolved =
      NodeNet.isIP(bareHost) !== 0
        ? [{ address: bareHost, family: NodeNet.isIP(bareHost) }]
        : yield* Effect.tryPromise({
            try: () => (options?.lookup ?? defaultDnsLookup)(bareHost),
            catch: () =>
              new SafeHttpError({ message: `Could not resolve host ${parsed.hostname}.` }),
          });
    if (resolved.length === 0) {
      return yield* new SafeHttpError({
        message: `Host ${parsed.hostname} resolved to no address.`,
      });
    }
    for (const entry of resolved) {
      if (isBlockedIp(entry.address)) {
        return yield* new SafeHttpError({
          message: "Host resolves to a private, loopback, or link-local IP address.",
        });
      }
    }
    const pinned = resolved[0]!;

    return yield* Effect.callback<SafeHttpResponse, SafeHttpError>((resume) => {
      let settled = false;
      const finish = (effect: Effect.Effect<SafeHttpResponse, SafeHttpError>) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };
      const headers: Record<string, string> = {
        "user-agent": "Nuko-Watcher/1.0",
        accept: "text/plain, text/html, application/json, application/xml;q=0.9, */*;q=0.5",
      };
      if (options?.etag) headers["if-none-match"] = options.etag;
      if (options?.lastModified) headers["if-modified-since"] = options.lastModified;

      const isHttps = parsed.protocol === "https:";
      const transport = isHttps ? NodeHttps : NodeHttp;
      const req = transport.request(
        parsed,
        {
          method: "GET",
          headers,
          agent: isHttps ? directHttpsAgent : directHttpAgent,
          timeout: timeoutMs,
          // Pin the validated address so DNS rebinding cannot pivot the socket to an internal IP.
          lookup: (_hostname, opts, cb) => {
            if (opts !== null && typeof opts === "object" && opts.all === true) {
              (cb as unknown as (err: null, list: ReadonlyArray<SafeHttpLookupResult>) => void)(
                null,
                [pinned],
              );
              return;
            }
            cb(null, pinned.address, pinned.family);
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && status !== 304) {
            res.resume();
            req.destroy();
            finish(
              Effect.fail(
                new SafeHttpError({
                  message: `Refused HTTP ${status} redirect (redirects are not followed).`,
                }),
              ),
            );
            return;
          }
          const etag = typeof res.headers.etag === "string" ? res.headers.etag : null;
          const lastModified =
            typeof res.headers["last-modified"] === "string" ? res.headers["last-modified"] : null;
          const contentLength =
            typeof res.headers["content-length"] === "string"
              ? res.headers["content-length"]
              : null;
          if (status === 304) {
            res.resume();
            finish(
              Effect.succeed({
                status,
                etag,
                lastModified,
                contentLength,
                body: "",
                bodySha256: NodeCrypto.createHash("sha256").update("").digest("hex"),
                truncated: false,
              }),
            );
            return;
          }
          const chunks: Array<Buffer> = [];
          let received = 0;
          let truncated = false;
          const finishBody = () => {
            const raw = Buffer.concat(chunks);
            const bodySha256 = NodeCrypto.createHash("sha256").update(raw).digest("hex");
            finish(
              Effect.succeed({
                status,
                etag,
                lastModified,
                contentLength,
                body: raw.toString("utf8"),
                bodySha256,
                truncated,
              }),
            );
          };
          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            if (received + chunk.length > maxBytes) {
              const remaining = maxBytes - received;
              if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
              received = maxBytes;
              truncated = true;
              res.destroy();
              finishBody();
              return;
            }
            chunks.push(chunk);
            received += chunk.length;
          });
          res.on("end", finishBody);
          res.on("error", (error) => {
            finish(
              Effect.fail(new SafeHttpError({ message: `HTTP read failed: ${error.message}` })),
            );
          });
        },
      );
      req.on("timeout", () => {
        req.destroy();
        finish(Effect.fail(new SafeHttpError({ message: `Timed out after ${timeoutMs}ms.` })));
      });
      req.on("error", (error) => {
        finish(
          Effect.fail(new SafeHttpError({ message: `HTTP request failed: ${error.message}` })),
        );
      });
      req.end();
      return Effect.sync(() => {
        req.destroy();
      });
    });
  });

  // Single wall-clock deadline spanning DNS resolution, socket connect, and response streaming.
  return yield* run.pipe(
    Effect.timeoutOrElse({
      duration: `${timeoutMs} millis`,
      orElse: () => Effect.fail(new SafeHttpError({ message: `Timed out after ${timeoutMs}ms.` })),
    }),
  );
});
