import * as SlowClock from "../../../testkit/slowClock.ts";
import { expect, expectTypeOf, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import type { MemorySettings } from "./config.ts";

const botId = ThreadId.make("cross-settlement-fixture");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const own = `nuko-bot-${botId}`;
const shared = "nuko-shared";
const graphitiUrl = new URL("https://cross-graphiti-recall.invalid/");
const hindsightUrl = new URL("https://cross-hindsight-recall.invalid/");
const graphitiEndpoint = new URL("v1/search", graphitiUrl).href;
const hindsightEndpoint = new URL("v1/default/banks/fixture-own/memories/recall", hindsightUrl)
  .href;
const query = "Check the exhibit facts.";
const cutoff = "2026-12-05T09:30:00.000Z";
const ended = "The west entrance accepts deliveries.";
const old = "The calibration is running.";
const oldThenEnded = "The verification is waiting on approval.";
const graphitiCurrent = "Orientation begins in the atrium.";
const sharedCurrent = "Visitors receive paper maps.";
const hindsightCurrent = "The safety instructions use orange signs.";
const hindsightOld = "The archive scanning is running.";

const fact = (
  text: string,
  invalidAt: string | null = null,
  createdAt = "2026-12-05T08:00:00.000Z",
) => ({ fact: text, valid_at: null, invalid_at: invalidAt, created_at: createdAt });

it.effect.each([
  { label: "both finish just before cutoff", graphitiAt: -1, hindsightAt: -1 },
  { label: "only Hindsight reaches the cutoff", graphitiAt: -1, hindsightAt: 0 },
  { label: "only Graphiti reaches the cutoff", graphitiAt: 0, hindsightAt: -1 },
  { label: "Graphiti alone finishes at the cutoff", graphitiAt: 0, hindsightAt: null },
])("ranks at cross-engine explicit recall settlement: $label", ({ graphitiAt, hindsightAt }) =>
  Effect.gen(function* () {
    const boundary = Date.parse(cutoff);
    const withHindsight = hindsightAt !== null;
    yield* TestClock.setTime(boundary - 2);
    const requested = Promise.withResolvers<void>();
    const releaseGraphiti = Promise.withResolvers<void>();
    const releaseHindsight = Promise.withResolvers<void>();
    const graphitiSettled = Promise.withResolvers<number>();
    const hindsightSettled = Promise.withResolvers<number>();
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (
        request.method !== "POST" ||
        (request.url !== graphitiEndpoint && (!withHindsight || request.url !== hindsightEndpoint))
      ) {
        throw new Error("Unexpected settlement fixture request");
      }
      const body: unknown = await request.json();
      calls.push({ url: request.url, body });
      if (calls.length === (withHindsight ? 3 : 2)) requested.resolve();
      if (request.url === hindsightEndpoint) {
        await releaseHindsight.promise;
        return Response.json({
          results: [
            {
              id: "fixture-retiming",
              text: hindsightOld,
              mentioned_at: "2026-12-04T09:30:00.000Z",
            },
            { id: "fixture-fact", text: hindsightCurrent },
          ],
        });
      }
      if (typeof body !== "object" || body === null || !("group" in body)) {
        throw new Error("Missing settlement fixture group");
      }
      if (body.group !== own && body.group !== shared) throw new Error("Unexpected fixture group");
      await releaseGraphiti.promise;
      return Response.json({
        facts:
          body.group === own
            ? [
                fact(ended, cutoff),
                fact(old, null, "2026-12-04T09:30:00.000Z"),
                fact(oldThenEnded, cutoff, "2026-12-04T09:29:59.999Z"),
                fact(graphitiCurrent),
              ]
            : [fact(sharedCurrent)],
      });
    };
    const settings: MemorySettings = {
      graphiti: { url: graphitiUrl },
      ...(withHindsight
        ? {
            hindsight: {
              url: hindsightUrl,
              bots: new Map([[botId, { own: "fixture-own" }]]),
              reservedBanks: new Set(["fixture-own"]),
              validBanks: true,
            },
          }
        : {}),
    };
    const engines = BotMemory.memoryEngines(settings).map((engine) => {
      const settled = engine.name === "graphiti" ? graphitiSettled : hindsightSettled;
      return {
        ...engine,
        recall: (...args: Parameters<typeof engine.recall>) =>
          engine
            .recall(...args)
            .pipe(
              Effect.tap(() =>
                Clock.currentTimeMillis.pipe(Effect.map((now) => settled.resolve(now))),
              ),
            ),
      };
    });
    const memory = BotMemory.make(settings, () => Effect.succeed(bot), { engines });
    const pending = yield* memory
      .recall(botId, query)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.forkChild);
    yield* Effect.promise(() => requested.promise);
    const hindsightFirst = withHindsight && hindsightAt < graphitiAt;
    yield* SlowClock.adjust((hindsightFirst ? hindsightAt : graphitiAt) + 2);
    if (hindsightFirst) {
      releaseHindsight.resolve();
      expect(yield* Effect.promise(() => hindsightSettled.promise)).toBe(boundary + hindsightAt);
      yield* SlowClock.adjust(graphitiAt - hindsightAt);
    }
    releaseGraphiti.resolve();
    expect(yield* Effect.promise(() => graphitiSettled.promise)).toBe(boundary + graphitiAt);
    if (withHindsight && !hindsightFirst) {
      if (hindsightAt > graphitiAt) yield* SlowClock.adjust(hindsightAt - graphitiAt);
      releaseHindsight.resolve();
      expect(yield* Effect.promise(() => hindsightSettled.promise)).toBe(boundary + hindsightAt);
    }
    const recalled = yield* Fiber.join(pending);
    expectTypeOf<
      Extract<keyof (typeof recalled.matches)[number], "stalenessWitness">
    >().toBeNever();
    expect(yield* Clock.currentTimeMillis).toBe(
      boundary + Math.max(hindsightAt ?? graphitiAt, graphitiAt),
    );
    expect(calls).toHaveLength(withHindsight ? 3 : 2);
    expect(calls).toEqual(
      expect.arrayContaining(
        [own, shared].map((group) => ({
          url: graphitiEndpoint,
          body: { group, query, limit: 10 },
        })),
      ),
    );
    if (withHindsight) {
      expect(calls.find(({ url }) => url === hindsightEndpoint)?.body).toEqual({
        query,
        budget: "low",
        max_tokens: 600,
        prefer_observations: true,
        include: { source_facts: { max_tokens: 4_096 } },
      });
    }
    expect(recalled.unavailable).toEqual([]);
    for (const match of recalled.matches) {
      expect(
        Object.keys(match)
          .filter((key) => key !== "said")
          .toSorted(),
      ).toEqual(
        [
          "engine",
          "memory",
          "text",
          ...(match.bot ? ["bot"] : []),
          ...(match.stale ? ["stale"] : []),
        ].toSorted(),
      );
    }
    const crossed = Math.max(hindsightAt ?? graphitiAt, graphitiAt) === 0;
    expect(
      recalled.matches.map(({ text, stale }) => [text.split(" (", 1)[0], stale ?? "current"]),
    ).toEqual(
      crossed
        ? [
            [sharedCurrent, "current"],
            ...(withHindsight ? [[hindsightCurrent, "current"]] : []),
            [graphitiCurrent, "current"],
            ...(withHindsight ? [[hindsightOld, "old status"]] : []),
            [ended, "ended"],
            [old, "old status"],
            [oldThenEnded, "ended"],
          ]
        : [
            [hindsightOld, "current"],
            [ended, "current"],
            [sharedCurrent, "current"],
            [hindsightCurrent, "current"],
            [old, "current"],
            [graphitiCurrent, "current"],
            [oldThenEnded, "old status"],
          ],
    );
  }),
);
