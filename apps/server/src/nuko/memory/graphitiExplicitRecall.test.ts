import { expect, it } from "@effect/vitest";
import { ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";

const botId = ThreadId.make("fixture-graphiti-explicit");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const own = `nuko-bot-${botId}`;
const shared = "nuko-shared";
const url = new URL("https://graphiti-explicit-fixture.invalid/");
const query = "Check the exhibit facts.";
const boundary = "2026-12-05T09:30:00.000Z";
const current = "Orientation begins in the atrium.";
const sharedCurrent = "Visitors receive paper maps.";
const newlyEnded = "The west entrance accepts deliveries.";
const newlyOld = "The calibration is running.";
const priorEnded = "The display cabinet uses a brass lock.";

const fact = (
  text: string,
  invalidAt: string | null = null,
  createdAt = "2026-12-05T08:00:00.000Z",
) => ({
  fact: text,
  valid_at: null,
  invalid_at: invalidAt,
  created_at: createdAt,
});

it.effect.each([
  { label: "one millisecond before cutoff", elapsed: 1, stale: false },
  { label: "at the cutoff", elapsed: 2, stale: true },
])("ranks explicit Graphiti facts at group settlement: $label", ({ elapsed, stale }) =>
  Effect.gen(function* () {
    const cutoff = Date.parse(boundary);
    yield* TestClock.setTime(cutoff - 2);
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== new URL("v1/search", url).href || request.method !== "POST") {
        throw new Error("Unexpected Graphiti fixture request");
      }
      const body: unknown = await request.json();
      if (typeof body !== "object" || body === null || !("group" in body)) {
        throw new Error("Missing Graphiti fixture group");
      }
      if (body.group !== own && body.group !== shared) throw new Error("Unexpected fixture group");
      calls.push(body);
      if (calls.length === 2) requested.resolve();
      await release.promise;
      return Response.json({
        facts:
          body.group === own
            ? [
                fact(newlyEnded, boundary),
                fact(newlyOld, null, "2026-12-04T09:30:00.000Z"),
                fact(priorEnded, "2026-12-03T09:30:00.000Z", "2026-12-02T09:30:00.000Z"),
                fact(current),
              ]
            : [fact(sharedCurrent)],
      });
    };
    const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot));
    const pending = yield* memory
      .recall(botId, query)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.forkChild);
    yield* Effect.promise(() => requested.promise);
    const started = yield* Clock.currentTimeMillis;
    yield* TestClock.adjust(elapsed);
    release.resolve();
    const recalled = yield* Fiber.join(pending);

    expect(started).toBe(cutoff - 2);
    expect(yield* Clock.currentTimeMillis).toBe(cutoff - 2 + elapsed);
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([own, shared].map((group) => ({ group, query, limit: 10 }))),
    );
    expect(recalled.unavailable).toEqual([]);
    expect(
      recalled.matches.map((match) => [match.text.split(" (", 1)[0], match.stale ?? "current"]),
    ).toEqual(
      stale
        ? [
            [current, "current"],
            [sharedCurrent, "current"],
            [newlyEnded, "ended"],
            [newlyOld, "old status"],
            [priorEnded, "ended"],
          ]
        : [
            [newlyEnded, "current"],
            [sharedCurrent, "current"],
            [newlyOld, "current"],
            [current, "current"],
            [priorEnded, "ended"],
          ],
    );
  }),
);
