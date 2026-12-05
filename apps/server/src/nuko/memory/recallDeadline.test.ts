import { ThreadId } from "@t3tools/contracts";
import { it, expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { hindsightEngine } from "./hindsight.ts";

const bot = ThreadId.make("fixture-deadline-bot");
const engine = hindsightEngine({
  url: new URL("https://fixture.invalid/"),
  bots: new Map([[bot, { own: "own" }]]),
  shared: "shared",
  reservedBanks: new Set(["own", "shared"]),
  validBanks: true,
});
const budget = { timeoutMs: 3_000, concurrency: 1, maxTokens: 250, limit: 0 };

const fact = (id: string, text: string) => ({ id, text, type: "world" });

const fixture = Effect.fn("Test.hindsightRecallFixture")(function* (
  answer: (bank: string, init: RequestInit | undefined) => Promise<Response>,
  shared = true,
) {
  const clock = yield* Clock.Clock;
  const monotonicMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  let wallOffsetMs = 0;
  const shiftWall = (offset: number) => {
    wallOffsetMs = offset;
  };
  const wallMillis = () => clock.currentTimeMillisUnsafe() + wallOffsetMs;
  const wallNanos = () => clock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n;
  const time: Clock.Clock = {
    currentTimeMillisUnsafe: wallMillis,
    currentTimeMillis: Effect.sync(wallMillis),
    currentTimeNanosUnsafe: wallNanos,
    currentTimeNanos: Effect.sync(wallNanos),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration),
  };
  const first = Promise.withResolvers<void>();
  const starts: Array<{ bank: string; at: number }> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const bank = url.pathname.split("/")[4] ?? "";
    starts.push({ bank, at: monotonicMs() });
    first.resolve();
    return answer(bank, init);
  };
  const begunAt = monotonicMs();
  const recall = engine
    .recall({ caller: bot, own: [bot], shared, archives: false }, "Fixture query", budget)
    .pipe(
      Effect.provideService(Clock.Clock, time),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.map((result) => ({
        elapsed: monotonicMs() - begunAt,
        unavailable: result.unavailable,
        texts: result.groups.flat().map(({ text }) => text),
      })),
    );
  return { recall, firstRequest: Effect.promise(() => first.promise), starts, shiftWall };
});

it.effect.each([0, 5_000])(
  "admits the next bank with time left after a %d ms wall correction",
  (wallOffset) =>
    Effect.gen(function* () {
      const first = Promise.withResolvers<Response>();
      const { recall, firstRequest, starts, shiftWall } = yield* fixture((bank) =>
        bank === "own"
          ? first.promise
          : Promise.resolve(Response.json({ results: [fact("s", "The shared fact.")] })),
      );
      const pending = yield* recall.pipe(Effect.forkChild);
      yield* firstRequest;
      yield* TestClock.adjust("1 second");
      shiftWall(wallOffset);
      first.resolve(Response.json({ results: [fact("o", "The own fact.")] }));

      expect({ ...(yield* Fiber.join(pending)), starts }).toEqual({
        elapsed: 1_000,
        texts: ["The own fact.", "The shared fact."],
        unavailable: [],
        starts: [
          { bank: "own", at: 0 },
          { bank: "shared", at: 1_000 },
        ],
      });
    }),
);

it.effect("does not start a queued bank after the elapsed deadline when wall time moves back", () =>
  Effect.gen(function* () {
    const cancelled: string[] = [];
    const { recall, firstRequest, starts, shiftWall } = yield* fixture(
      (bank, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              cancelled.push(bank);
              reject(new Error("Synthetic recall cancelled"));
            },
            { once: true },
          );
        }),
    );
    const pending = yield* recall.pipe(Effect.forkChild);
    yield* firstRequest;
    yield* TestClock.adjust("1 second");
    shiftWall(-5_000);
    // Drive both the intended cutoff and main's possible extra five-second wait.
    yield* TestClock.adjust("8 seconds");

    expect({ ...(yield* Fiber.join(pending)), starts, cancelled }).toEqual({
      elapsed: 3_000,
      texts: [],
      unavailable: ["hindsight: own", "hindsight: shared"],
      starts: [{ bank: "own", at: 0 }],
      cancelled: ["own"],
    });
  }),
);

it.effect(
  "keeps the raw-fact fallback inside the same elapsed budget across a forward correction",
  () =>
    Effect.gen(function* () {
      const first = Promise.withResolvers<Response>();
      const requests: unknown[] = [];
      const { recall, firstRequest, starts, shiftWall } = yield* fixture(async (_bank, init) => {
        const body: unknown = await new Request("https://fixture.invalid/", init).json();
        requests.push(body);
        if (requests.length === 1) return first.promise;
        return Response.json({ results: [fact("raw", "Current fixture fact.")] });
      }, false);
      const pending = yield* recall.pipe(Effect.forkChild);
      yield* firstRequest;
      yield* TestClock.adjust("1 second");
      shiftWall(5_000);
      first.resolve(
        Response.json({
          results: [{ id: "untrusted", text: "Unresolved observation.", type: "observation" }],
        }),
      );

      expect({ ...(yield* Fiber.join(pending)), starts }).toEqual({
        elapsed: 1_000,
        texts: ["Current fixture fact."],
        unavailable: [],
        starts: [
          { bank: "own", at: 0 },
          { bank: "own", at: 1_000 },
        ],
      });
      expect(requests).toEqual([
        expect.objectContaining({ prefer_observations: true }),
        expect.objectContaining({ prefer_observations: false, types: ["world", "experience"] }),
      ]);
    }),
);
