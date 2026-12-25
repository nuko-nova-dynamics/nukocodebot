import * as SlowClock from "../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  fetchPublicHttp,
  isBlockedIp,
  sanitizeEventUrl,
  validatePublicHttpUrl,
} from "./httpSafety.ts";

it("blocks private, loopback, link-local, CGNAT, NAT64, 6to4, and IPv4-mapped IPv6 addresses", () => {
  const blocked = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.254",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "::ffff:0:1.2.3.4",
    "64:ff9b::10.0.0.1",
    "64:ff9b:1::1",
    "100:0:0:1::1",
    "5f00::1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:0001::1",
    "3fff::1",
  ];
  for (const ip of blocked) {
    assert.isTrue(isBlockedIp(ip), `Expected ${ip} to be blocked`);
  }

  const allowed = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"];
  for (const ip of allowed) {
    assert.isFalse(isBlockedIp(ip), `Expected ${ip} to be allowed`);
  }
});

it("validates public http/https URLs and strips query/fragment tokens from event URLs", () => {
  assert.instanceOf(validatePublicHttpUrl("https://example.com/status"), URL);
  assert.isString(validatePublicHttpUrl("file:///etc/passwd"));
  assert.isString(validatePublicHttpUrl("https://user:pass@example.com/"));
  assert.isString(validatePublicHttpUrl("http://localhost:3773/"));
  assert.isString(validatePublicHttpUrl("http://service.local/health"));
  assert.isString(validatePublicHttpUrl("http://metadata.google.internal/computeMetadata/v1/"));
  assert.isString(validatePublicHttpUrl("http://169.254.169.254/latest/meta-data/"));
  assert.isString(validatePublicHttpUrl("http://[::ffff:127.0.0.1]:8080/"));
  assert.strictEqual(
    sanitizeEventUrl("https://example.com/feed?token=secret123&sig=abc#frag"),
    "https://example.com/feed",
  );
});

it.effect(
  "refuses hostnames that resolve to a private IP and enforces total deadline over DNS",
  () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        fetchPublicHttp("https://rebind.example.com/check", {
          lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        }),
      );
      assert.strictEqual(error._tag, "NukoSafeHttpError");
      assert.include(error.message, "private");

      const timeoutFiber = yield* Effect.forkChild(
        Effect.flip(
          fetchPublicHttp("https://slow-dns.example.com/check", {
            timeoutMs: 30,
            lookup: () => new Promise(() => undefined),
          }),
        ),
      );
      yield* SlowClock.adjust("50 millis");
      const timeout = yield* Fiber.join(timeoutFiber);
      assert.strictEqual(timeout._tag, "NukoSafeHttpError");
      assert.include(timeout.message, "Timed out");
    }),
);
