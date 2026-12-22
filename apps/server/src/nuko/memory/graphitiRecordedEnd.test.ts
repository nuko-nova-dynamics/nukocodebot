import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import type { Staleness } from "./hygiene.ts";
import { expiryFromText, nearDuplicate, sameWording } from "./hygiene.ts";
import { makeTurnMemory } from "./turnMemory.ts";

const botId = ThreadId.make("fixture-graphiti-end-wording");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const own = `nuko-bot-${botId}`;
const shared = "nuko-shared";
const settings = { graphiti: { url: new URL("https://graphiti-end-wording.invalid/") } };
const query = "Check gallery logistics.";
const end = "2026-12-05T09:30:00.000Z";
const boundary = Date.parse(end);
const created = "2026-12-04T07:00:00.000Z";
const started = "2026-12-01T09:30:00.000Z";
const priorEnd = "2026-12-04T09:30:00.000Z";

const deliveries = "The west entrance accepts deliveries.";
const temporary = "The volunteer desk hands out badges.";
const invalid = "The service desk keeps paper logs.";
const noEnd = "The exhibit opens on Saturdays.";
const previous = "The storage room uses a keypad.";
const sharedFact = "Printed maps are available.";

const neutral = `${deliveries} (learned 2026-12-04 07:00 UTC, recorded end 2026-12-05 09:30 UTC)`;
const ended = `${deliveries} (no longer true since 2026-12-05 09:30 UTC)`;
const bounded = `${temporary} (true from 2026-12-01 09:30 UTC until 2026-12-05 09:30 UTC)`;
const invalidUnchanged = `${invalid} (no longer true since not a date)`;
const previousUnchanged = `${previous} (no longer true since 2026-12-04 09:30 UTC)`;
const learned = (text: string) => `${text} (learned 2026-12-04 07:00 UTC)`;

const fact = (text: string, validAt: string | null, invalidAt: string | null) => ({
  fact: text,
  valid_at: validAt,
  invalid_at: invalidAt,
  created_at: created,
});

const ownFacts = [
  fact(deliveries, null, end),
  fact(temporary, started, end),
  fact(invalid, null, "not a date"),
  fact(noEnd, null, null),
  fact(previous, null, priorEnd),
];

interface Expected {
  readonly text: string;
  readonly memory?: "shared";
  readonly stale?: Staleness;
  readonly said?: string;
}

it.effect.each([
  { label: "a millisecond before the recorded end", now: boundary - 1, atEnd: false },
  { label: "exactly at the recorded end", now: boundary, atEnd: true },
])(
  "keeps a dated Graphiti label consistent in prompt and explicit search: $label",
  ({ now, atEnd }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const calls: unknown[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (
          request.url !== new URL("v1/search", settings.graphiti.url).href ||
          request.method !== "POST"
        ) {
          throw new Error("Unexpected Graphiti wording fixture request");
        }
        const payload: unknown = await request.json();
        if (typeof payload !== "object" || payload === null || !("group" in payload)) {
          throw new Error("Missing Graphiti wording group");
        }
        if (payload.group !== own && payload.group !== shared)
          throw new Error("Unexpected fixture group");
        calls.push(payload);
        return Response.json({
          facts: payload.group === own ? ownFacts : [fact(sharedFact, null, null)],
        });
      };
      const memory = BotMemory.make(settings, () => Effect.succeed(bot));
      const search = yield* memory
        .recall(botId, query)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      const message = {
        id: MessageId.make("fixture-gallery-logistics"),
        role: "user",
        text: query,
        runId: null,
        streaming: false,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const turnMemory = makeTurnMemory(settings, { background: () => Effect.void });
      const prompt = yield* turnMemory(botId, message, [], "Prompt").pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(calls).toHaveLength(4);
      expect(calls).toEqual(
        expect.arrayContaining(
          [own, shared].flatMap((group) => [5, 10].map((limit) => ({ group, query, limit }))),
        ),
      );
      const sharedMatch = { text: learned(sharedFact), memory: "shared" } as const;
      const expected: readonly Expected[] = atEnd
        ? [
            sharedMatch,
            { text: invalidUnchanged, said: "2026-12-04" },
            { text: learned(noEnd) },
            { text: ended, stale: "ended" },
            { text: bounded, stale: "ended" },
            { text: previousUnchanged, stale: "ended" },
          ]
        : [
            { text: neutral },
            sharedMatch,
            { text: bounded },
            { text: invalidUnchanged, said: "2026-12-04" },
            { text: learned(noEnd) },
            { text: previousUnchanged, stale: "ended" },
          ];
      const promptFacts = atEnd
        ? [invalidUnchanged, learned(sharedFact), learned(noEnd)]
        : [neutral, learned(sharedFact), bounded, invalidUnchanged, learned(noEnd)];
      expect({
        search,
        promptFacts: prompt.split("\n").filter((line) => line.startsWith('"')),
      }).toEqual({
        search: {
          matches: expected.map(({ text, memory, stale, said }) => ({
            engine: "graphiti",
            text,
            memory: memory ?? "own",
            ...(memory === "shared" ? {} : { bot: botId }),
            ...(stale === undefined ? {} : { stale }),
            ...(said === undefined ? {} : { said }),
          })),
          unavailable: [],
        },
        promptFacts: promptFacts.map((text) => `"${text}"`),
      });
    }),
);

it("keeps the neutral annotation in the existing date suffix class", () => {
  expect([nearDuplicate(deliveries, neutral), nearDuplicate(neutral, deliveries)]).toEqual([
    true,
    true,
  ]);
  expect([sameWording(deliveries, neutral), sameWording(neutral, deliveries)]).toEqual([
    true,
    true,
  ]);
  expect(expiryFromText(neutral)).toBeUndefined();
});
