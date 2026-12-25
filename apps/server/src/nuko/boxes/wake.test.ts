import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { BOX_WAIT_CAP_MS, boxUsedSince, managedBoxes, nukoBoxWaitCapMs } from "./registry.ts";
import { BoxReaderCall, nukoInvalidateBoxAwake, nukoWakeBox, retryAfterMs } from "./wake.ts";

/** A box's public address answering each probe with the next status. */
const answering = (statuses: ReadonlyArray<number>) => {
  const seen: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push(request.url);
      const status = statuses[Math.min(seen.length - 1, statuses.length - 1)] ?? 200;
      return HttpClientResponse.fromWeb(
        request,
        new Response(status === 200 ? '{"environmentId":"box"}' : "resuming", {
          status,
          headers: status === 503 ? { "retry-after": "2" } : {},
        }),
      );
    }),
  );
  return { client, seen };
};

it.effect("retries a waking box's 502 and 503, honoring Retry-After, until it answers", () =>
  Effect.gen(function* () {
    managedBoxes.set("box", "https://box.example");
    const { client, seen } = answering([503, 502, 200]);
    const fiber = yield* nukoWakeBox(client, "box").pipe(Effect.forkChild);
    for (let step = 0; step < 3; step++) yield* SlowClock.adjust("2 seconds");
    assert.equal(yield* Fiber.join(fiber), "awake");
    expect(seen).toEqual([
      "https://box.example/.well-known/t3/environment",
      "https://box.example/.well-known/t3/environment",
      "https://box.example/.well-known/t3/environment",
    ]);
  }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect("gives up after a minute and lets the call report the box", () =>
  Effect.gen(function* () {
    managedBoxes.set("box", "https://box.example");
    const { client, seen } = answering([503]);
    const fiber = yield* nukoWakeBox(client, "box").pipe(Effect.forkChild);
    for (let step = 0; step < 40; step++) yield* SlowClock.adjust("2 seconds");
    assert.equal(yield* Fiber.join(fiber), "still-asleep");
    // One probe every 2 s for at most 60 s.
    expect(seen.length).toBeGreaterThan(25);
    expect(seen.length).toBeLessThanOrEqual(31);
  }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect("leaves other environments alone and caps waits only on boxes", () =>
  Effect.gen(function* () {
    const { client, seen } = answering([503]);
    assert.equal(yield* nukoWakeBox(client, "laptop"), "not-a-box");
    expect(seen).toEqual([]);
    assert.equal(nukoBoxWaitCapMs("laptop", 45_000), 45_000);
    managedBoxes.set("box", "https://box.example");
    assert.equal(nukoBoxWaitCapMs("box", 45_000), BOX_WAIT_CAP_MS);
    assert.equal(retryAfterMs("120"), 15_000);
    assert.equal(retryAfterMs(undefined), 2_000);
  }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect(
  "caches awake state for 30 s across a 100-call burst and invalidates on expiry or removal",
  () =>
    Effect.gen(function* () {
      managedBoxes.set("box", "https://box.example");
      const { client, seen } = answering([200]);

      for (let i = 0; i < 50; i++) {
        assert.equal(yield* nukoWakeBox(client, "box"), "awake");
      }
      yield* SlowClock.adjust("29 seconds");
      for (let i = 0; i < 50; i++) {
        assert.equal(yield* nukoWakeBox(client, "box"), "awake");
      }
      expect(seen).toHaveLength(1);
      assert.equal(boxUsedSince("box", 0), true);
      yield* SlowClock.adjust("500 millis");
      assert.equal(
        yield* nukoWakeBox(client, "box").pipe(Effect.provideService(BoxReaderCall, true)),
        "awake",
      );
      assert.equal(boxUsedSince("box", 29_000), false);
      expect(seen).toHaveLength(1);

      yield* SlowClock.adjust("500 millis");
      assert.equal(yield* nukoWakeBox(client, "box"), "awake");
      expect(seen).toHaveLength(2);

      managedBoxes.delete("box");
      managedBoxes.set("box", "https://box.example");
      assert.equal(yield* nukoWakeBox(client, "box"), "awake");
      expect(seen).toHaveLength(3);

      nukoInvalidateBoxAwake("box");
      assert.equal(yield* nukoWakeBox(client, "box"), "awake");
      expect(seen).toHaveLength(4);
    }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect("single-flights concurrent wake probes and hands off if the leader is interrupted", () =>
  Effect.gen(function* () {
    managedBoxes.set("box", "https://box.example");
    const probeEntered = yield* Deferred.make<void>();
    const releaseProbe = yield* Deferred.make<void>();
    const seen: Array<string> = [];
    const statuses = [503, 200];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = seen.length;
        seen.push(request.url);
        if (index === 0) {
          yield* Deferred.succeed(probeEntered, undefined);
          yield* Deferred.await(releaseProbe);
        }
        const status = statuses[Math.min(index, statuses.length - 1)] ?? 200;
        return HttpClientResponse.fromWeb(
          request,
          new Response(status === 200 ? '{"environmentId":"box"}' : "resuming", {
            status,
            headers: status === 503 ? { "retry-after": "2" } : {},
          }),
        );
      }),
    );

    const burst = yield* Effect.all(
      Array.from({ length: 20 }, () => nukoWakeBox(client, "box")),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* Deferred.await(probeEntered);
    yield* Deferred.succeed(releaseProbe, undefined);
    yield* SlowClock.adjust("2 seconds");
    const results = yield* Fiber.join(burst);
    expect(results).toHaveLength(20);
    expect(results.every((status) => status === "awake")).toBe(true);
    expect(seen).toHaveLength(2);

    nukoInvalidateBoxAwake("box");
    const handoffEntered = yield* Deferred.make<void>();
    const handoffRelease = yield* Deferred.make<void>();
    let handoffProbes = 0;
    const handoffClient = HttpClient.make((request) =>
      Effect.gen(function* () {
        const current = handoffProbes++;
        if (current === 0) {
          yield* Deferred.succeed(handoffEntered, undefined);
          yield* Deferred.await(handoffRelease);
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response('{"environmentId":"box"}', { status: 200 }),
        );
      }),
    );
    const leader = yield* nukoWakeBox(handoffClient, "box").pipe(Effect.forkChild);
    yield* Deferred.await(handoffEntered);
    const waiter = yield* nukoWakeBox(handoffClient, "box").pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(leader);
    assert.equal(yield* Fiber.join(waiter), "awake");
    expect(handoffProbes).toBe(2);
  }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);
