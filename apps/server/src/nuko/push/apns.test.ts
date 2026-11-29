// @effect-diagnostics nodeBuiltinImport:off - The fixture exercises Node HTTP/2 and a temporary signing key.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp2 from "node:http2";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "@effect/vitest";
import * as Redacted from "effect/Redacted";

import { type ApnsConfig, createApnsClient, readApnsConfig } from "./apns.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const config = {
  bundleId: "com.example.test",
  environment: "sandbox",
  keyId: "KEYID12345",
  teamId: "TEAMID1234",
  privateKey: Redacted.make(privateKey),
} satisfies ApnsConfig;
const alert = {
  token: "a1b2c3d4e5",
  kind: "alert" as const,
  payload: { aps: { alert: { title: "Example", body: "A request needs approval" } } },
  expiration: 1_790_000_000,
};

async function fakeApns(
  respond: (stream: NodeHttp2.ServerHttp2Stream, index: number) => void,
  settings?: NodeHttp2.Settings,
) {
  const server = NodeHttp2.createServer({ settings });
  const requests: Array<{ headers: NodeHttp2.IncomingHttpHeaders; body: string }> = [];
  let sessionCount = 0;
  server.on("session", () => {
    sessionCount += 1;
  });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (part: string) => (body += part));
    stream.on("end", () => {
      requests.push({ headers, body });
      respond(stream, requests.length - 1);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No APNs fixture port.");
  const client = createApnsClient(config, `http://127.0.0.1:${address.port}`);
  return {
    client,
    requests,
    get sessionCount() {
      return sessionCount;
    },
    async [Symbol.asyncDispose]() {
      client.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

describe("Nuko APNs configuration", () => {
  it("distinguishes absent settings and redacts invalid key paths", async () => {
    await expect(readApnsConfig({})).resolves.toBeNull();
    await expect(readApnsConfig({ NUKO_APNS_KEY_PATH: "" })).rejects.toThrow(
      /^Invalid Nuko APNs configuration\.$/u,
    );

    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-apns-"));
    const keyPath = NodePath.join(directory, "generated-private-key.p8");
    const env = {
      NUKO_APNS_KEY_PATH: keyPath,
      NUKO_APNS_KEY_ID: config.keyId,
      NUKO_APNS_TEAM_ID: config.teamId,
      NUKO_APNS_BUNDLE_ID: config.bundleId,
      NUKO_APNS_ENVIRONMENT: config.environment,
    };
    try {
      await expect(readApnsConfig(env)).rejects.toThrow(/^Invalid Nuko APNs configuration\.$/u);
      await NodeFSP.writeFile(keyPath, "synthetic invalid key material");
      await expect(readApnsConfig(env)).rejects.toThrow(/^Invalid Nuko APNs configuration\.$/u);
      await NodeFSP.writeFile(keyPath, privateKey);
      const parsed = await readApnsConfig(env);
      expect(parsed).toMatchObject({ bundleId: config.bundleId, environment: "sandbox" });
      expect(JSON.stringify(parsed)).not.toContain("PRIVATE KEY");
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});

describe("Nuko APNs client", () => {
  it("sends alerts and background updates with one connection and a valid cached JWT", async () => {
    await using apns = await fakeApns((stream) => {
      stream.respond({ ":status": 200 });
      stream.end();
    });
    const background = {
      token: "deadbeef",
      kind: "background" as const,
      payload: { aps: { "content-available": 1 as const } },
      collapseId: "nuko-needs-you",
    };
    const now = 1_790_000_000_123;
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const accepted = { status: 200, reason: null, invalidAt: null };
    await expect(apns.client.send(alert)).resolves.toEqual(accepted);
    await expect(apns.client.send(background)).resolves.toEqual(accepted);
    expect(apns.sessionCount).toBe(1);
    expect(apns.requests.map(({ headers }) => headers)).toMatchObject([
      {
        ":method": "POST",
        ":path": `/3/device/${alert.token}`,
        "apns-topic": config.bundleId,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(alert.expiration),
      },
      {
        ":method": "POST",
        ":path": `/3/device/${background.token}`,
        "apns-topic": config.bundleId,
        "apns-push-type": "background",
        "apns-priority": "5",
        "apns-collapse-id": background.collapseId,
      },
    ]);
    expect(apns.requests.map(({ body }) => JSON.parse(body))).toEqual([
      alert.payload,
      background.payload,
    ]);
    const authorization = apns.requests[0]?.headers.authorization;
    expect(authorization).toBe(apns.requests[1]?.headers.authorization);
    expect(authorization).toMatch(/^bearer /u);
    const [header, claims, signature] = authorization?.slice("bearer ".length).split(".") ?? [];
    expect(header && JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: config.keyId,
    });
    const issuedAt = Math.floor(now / 1_000);
    expect(claims && JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      iss: config.teamId,
      iat: issuedAt,
    });
    expect(
      signature &&
        NodeCrypto.verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64url"),
        ),
    ).toBe(true);
    expect(clock).toHaveBeenCalled();
  });

  it("returns only documented APNs reasons and the invalidation time", async () => {
    const replies = [
      { status: 410, reason: "Unregistered", timestamp: 1_790_000_000_123 },
      { status: 403, reason: "Unregistered", timestamp: 1_790_000_000_123 },
      { status: 403, reason: "sensitive text echoed by a fake peer" },
      { status: 503, reason: "ServiceUnavailable" },
      { status: 400, reason: "BadDeviceToken", echo: "x".repeat(4_096) },
    ];
    await using apns = await fakeApns((stream, index) => {
      const reply = replies[index];
      if (!reply) throw new Error("Unexpected APNs request.");
      const { status, ...body } = reply;
      stream.respond({ ":status": status });
      stream.end(JSON.stringify(body));
    });
    await expect(apns.client.send(alert)).resolves.toEqual({
      status: 410,
      reason: "Unregistered",
      invalidAt: 1_790_000_000_123,
    });
    await expect(apns.client.send(alert)).resolves.toEqual({
      status: 403,
      reason: null,
      invalidAt: null,
    });
    await expect(apns.client.send(alert)).resolves.toEqual({
      status: 403,
      reason: null,
      invalidAt: null,
    });
    await expect(apns.client.send(alert)).resolves.toEqual({
      status: 503,
      reason: "ServiceUnavailable",
      invalidAt: null,
    });
    await expect(apns.client.send(alert)).resolves.toEqual({
      status: 400,
      reason: null,
      invalidAt: null,
    });
  });

  it("sends concurrent notifications when APNs starts the session with one stream", async () => {
    await using apns = await fakeApns(
      (stream, index) => {
        if (index === 0) stream.session?.settings({ maxConcurrentStreams: 4 });
        stream.respond({ ":status": 200 });
        stream.end();
      },
      { maxConcurrentStreams: 1 },
    );
    const results = await Promise.all([
      apns.client.send(alert),
      apns.client.send({ ...alert, token: "abcdef12" }),
      apns.client.send({ ...alert, token: "beef1234" }),
      apns.client.send({ ...alert, token: "defa1234" }),
    ]);
    expect(results.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect(apns.sessionCount).toBe(1);
    expect(apns.requests).toHaveLength(4);
  });

  it("rejects malformed tokens before connecting and reconnects after transport failure", async () => {
    await using apns = await fakeApns((stream, index) => {
      if (index === 0) {
        stream.session?.destroy();
        return;
      }
      stream.respond({ ":status": 200 });
      stream.end();
    });
    await expect(apns.client.send({ ...alert, token: "abc/123" })).rejects.toThrow(
      /^APNs request failed\.$/u,
    );
    expect(apns.sessionCount).toBe(0);
    await expect(apns.client.send(alert)).rejects.toThrow(/^APNs request failed\.$/u);
    await expect(apns.client.send(alert)).resolves.toEqual({
      status: 200,
      reason: null,
      invalidAt: null,
    });
    expect(apns.sessionCount).toBe(2);
  });

  it("replaces an established connection that stops responding and retries immediately", async () => {
    const stalled = Promise.withResolvers<void>();
    await using apns = await fakeApns((stream, index) => {
      if (index === 1) {
        stalled.resolve();
      } else {
        stream.respond({ ":status": 200 });
        stream.end();
      }
    });
    await expect(apns.client.send(alert)).resolves.toMatchObject({ status: 200 });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = apns.client.send(alert);
      await stalled.promise;
      expect(apns.sessionCount).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(result).resolves.toEqual({ status: 200, reason: null, invalidAt: null });
      expect(apns.sessionCount).toBe(2);
      expect(apns.requests[2]).toEqual(apns.requests[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops after the replacement connection also hits the deadline", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    await using apns = await fakeApns((_stream, index) => (index === 0 ? first : second).resolve());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rejected = expect(apns.client.send(alert)).rejects.toThrow(/^APNs request failed\.$/u);
      await first.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await second.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      expect(apns.requests).toHaveLength(2);
      expect(apns.sessionCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
