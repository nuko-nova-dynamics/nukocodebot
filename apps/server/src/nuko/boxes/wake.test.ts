import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { BOX_WAIT_CAP_MS, managedBoxes, nukoBoxWaitCapMs } from "./registry.ts";
import { nukoWakeBox, retryAfterMs } from "./wake.ts";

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
    for (let step = 0; step < 3; step++) yield* TestClock.adjust("2 seconds");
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
    for (let step = 0; step < 40; step++) yield* TestClock.adjust("2 seconds");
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
