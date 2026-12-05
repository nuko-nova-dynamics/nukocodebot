import { expect, it } from "@effect/vitest";
import { ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import { nearDuplicate, sameWording } from "./hygiene.ts";

const botId = ThreadId.make("fixture-caseful-path-recall");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const own = `nuko-bot-${botId}`;
const shared = "nuko-shared";
const url = new URL("https://case-path-graphiti-fixture.invalid/");
const query = "Find the exhibit operating notes.";
const createdAt = "2026-12-04T08:00:00.000Z";
const upperPath = "Keep the staging runbook at `/fixture/Nuko/Runbook.md`.";
const lowerPath = "Keep the staging runbook at `/fixture/Nuko/runbook.md`.";

it.effect.each([
  { label: "distinct absolute paths, uppercase first", source: [upperPath, lowerPath], kept: 2 },
  { label: "distinct absolute paths, lowercase first", source: [lowerPath, upperPath], kept: 2 },
  {
    label: "same exact path, prose case changes",
    source: [upperPath, "KEEP THE STAGING RUNBOOK AT /fixture/Nuko/Runbook.md."],
    kept: 1,
  },
  {
    label: "ordinary prose case changes",
    source: ["The gallery closes on Mondays.", "THE GALLERY CLOSES ON MONDAYS."],
    kept: 1,
  },
  {
    label: "distinct nonpath facts",
    source: ["The meter reads 50 percent.", "The meter reads 60 percent."],
    kept: 2,
  },
  {
    label: "relative paths retain the prior behavior",
    source: ["Review ./docs/Guide.md first.", "Review ./docs/guide.md first."],
    kept: 1,
  },
  {
    label: "absolute URLs retain the prior behavior",
    source: ["See https://EXAMPLE.test/Ops first.", "See https://example.test/ops first."],
    kept: 1,
  },
  {
    label: "single-component slash words retain the prior behavior",
    source: ["Use /Help from the app.", "Use /help from the app."],
    kept: 1,
  },
  {
    label: "double-slash references retain the prior behavior",
    source: ["Review //HOST/Docs now.", "Review //host/docs now."],
    kept: 1,
  },
])("keeps caseful POSIX references distinct in explicit recall: $label", ({ source, kept }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-05T09:30:00.000Z"));
    const calls: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== new URL("v1/search", url).href || request.method !== "POST") {
        throw new Error("Unexpected path recall fixture request");
      }
      const body: unknown = await request.json();
      if (typeof body !== "object" || body === null || !("group" in body)) {
        throw new Error("Missing path recall fixture group");
      }
      if (body.group !== own && body.group !== shared) throw new Error("Unexpected fixture group");
      calls.push(body);
      return Response.json({
        facts:
          body.group === own
            ? source.map((fact) => ({
                fact,
                valid_at: null,
                invalid_at: null,
                created_at: createdAt,
              }))
            : [],
      });
    };
    const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot));
    const recalled = yield* memory
      .recall(botId, query)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([own, shared].map((group) => ({ group, query, limit: 10 }))),
    );
    expect(recalled.unavailable).toEqual([]);
    expect(recalled.matches).toEqual(
      source.slice(0, kept).map((text) => ({
        engine: "graphiti",
        memory: "own",
        bot: botId,
        text: `${text} (learned 2026-12-04 08:00 UTC)`,
      })),
    );
  }),
);

it("preserves the existing general wording and near-duplicate rules", () => {
  expect(nearDuplicate(upperPath, lowerPath)).toBe(true);
  expect(sameWording(upperPath, lowerPath)).toBe(true);
});
