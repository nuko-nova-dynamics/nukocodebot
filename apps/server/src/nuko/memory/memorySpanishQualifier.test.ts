import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import { interleave, type MemoryEngine } from "./engines.ts";
import { recordMemoryExpiry, resetMemoryExpiriesForTest } from "./expiries.ts";
import { nearDuplicate } from "./hygiene.ts";
import { makeTurnMemory } from "./turnMemory.ts";

const base = "Ana envía cada informe mensual al cliente.";
const ordinary = "Ana efectivamente envía cada informe mensual al cliente.";
const restrictions = [
  { qualifier: "sin", text: "Ana envía cada informe mensual al cliente sin adjuntos." },
  { qualifier: "solo", text: "Ana envía cada informe mensual solo al cliente." },
  { qualifier: "sólo", text: "Ana envía cada informe mensual sólo al cliente." },
];
const repeat = (text: string) => `${text.toUpperCase()} (learned 2026-12-04 08:00 UTC)`;

it.each(restrictions)(
  "keeps Spanish $qualifier restrictions distinct in either recall order",
  ({ text }) => {
    const merge = (first: string, second: string) =>
      interleave([[{ text: first }], [{ text: second }]]).map((match) => match.text);
    expect([merge(base, text), merge(text, base)]).toEqual([
      [base, text],
      [text, base],
    ]);
  },
);

it.each(restrictions)(
  "still deduplicates the exact or case-varied $qualifier claim",
  ({ text }) => {
    expect([
      nearDuplicate(text, text),
      nearDuplicate(text, repeat(text)),
      nearDuplicate(repeat(text), text),
    ]).toEqual([true, true, true]);
  },
);

it("does not change ordinary additive wording", () => {
  expect([nearDuplicate(base, ordinary), nearDuplicate(ordinary, base)]).toEqual([true, true]);
});

const cases = [
  ...restrictions.map(({ qualifier, text }) => ({ qualifier, text, keepBoth: true })),
  { qualifier: "ordinary wording", text: ordinary, keepBoth: false },
].flatMap(({ qualifier, text, keepBoth }) => [
  { qualifier, rank: "base first", ranked: [base, text], keepBoth },
  { qualifier, rank: "variant first", ranked: [text, base], keepBoth },
]);

it.effect.each(cases)(
  "recalls Spanish $qualifier without losing its restriction: $rank",
  ({ ranked: [first, second], keepBoth }) =>
    Effect.gen(function* () {
      if (first === undefined || second === undefined) throw new Error("Fixture needs both facts");
      const calls: string[] = [];
      const engine = (name: MemoryEngine["name"], values: readonly string[]): MemoryEngine => ({
        name,
        recall: (_scope, query) =>
          Effect.sync(() => {
            calls.push(query);
            return {
              groups: [values.map((text) => ({ engine: name, memory: "own", text }))],
              unavailable: [],
              down: false,
            };
          }),
      });
      const turnMemory = makeTurnMemory(
        {},
        {
          engines: [
            engine("hindsight", [first, repeat(second)]),
            engine("graphiti", [second, second]),
          ],
        },
      );
      const message = {
        id: MessageId.make("spanish-mail-qualifier"),
        role: "user",
        text: "¿Cómo manda Ana los informes?",
        runId: null,
        streaming: false,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const prompt = yield* turnMemory(
        ThreadId.make("fixture-mail-qualifier"),
        message,
        [],
        "Prompt",
      );
      expect(calls).toEqual([message.text, message.text]);
      expect(prompt.split("\n").filter((line) => line.startsWith('"'))).toEqual(
        (keepBoth ? [first, second] : [first]).map((text) => `"${text}"`),
      );
    }),
);

it.effect("still keeps a legacy paraphrase out of active memory after its existing expiry", () =>
  Effect.gen(function* () {
    const botId = ThreadId.make("fixture-legacy-spanish-expiry");
    const own = `nuko-bot-${botId}`;
    const shared = "nuko-shared";
    const settings = { graphiti: { url: new URL("https://legacy-qualifier-expiry.invalid/") } };
    const query = "Check the report instructions.";
    const learnedAt = "2026-12-03T07:00:00.000Z";
    yield* TestClock.setTime(Date.parse("2026-12-05T07:00:00.000Z"));
    yield* recordMemoryExpiry({
      bot: botId,
      memory: "own",
      text: "Ana envía cada informe mensual solo al cliente.",
      expiresAtMs: Date.parse("2026-12-04T07:00:00.000Z"),
    });
    const current = "La recepción entrega mapas de la galería.";
    const requests: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (
        request.url !== new URL("v1/search", settings.graphiti.url).href ||
        request.method !== "POST"
      ) {
        throw new Error("Unexpected legacy expiry fixture request");
      }
      const payload: unknown = await request.json();
      if (typeof payload !== "object" || payload === null || !("group" in payload)) {
        throw new Error("Missing legacy expiry fixture group");
      }
      if (payload.group !== own && payload.group !== shared)
        throw new Error("Unexpected fixture group");
      requests.push(payload);
      return Response.json({
        // A legacy result supplies no source IDs or expiry, so local expiry uses wording.
        facts:
          payload.group === own
            ? [base, current].map((fact) => ({
                fact,
                created_at: learnedAt,
                valid_at: null,
                invalid_at: null,
              }))
            : [],
      });
    };
    const memory = BotMemory.make(settings, () =>
      Effect.succeed({ enabled: true, muteChildren: false }),
    );
    const search = yield* memory
      .recall(botId, query)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const message = {
      id: MessageId.make("fixture-check-legacy-expiry"),
      role: "user",
      text: query,
      runId: null,
      streaming: false,
      createdBy: "user",
      creationSource: "web",
    } as const;
    const prompt = yield* makeTurnMemory(settings, { background: () => Effect.void })(
      botId,
      message,
      [],
      "Prompt",
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    expect(requests).toHaveLength(4);
    expect(requests).toEqual(
      expect.arrayContaining(
        [own, shared].flatMap((group) => [5, 10].map((limit) => ({ group, query, limit }))),
      ),
    );
    expect(search.unavailable).toEqual([]);
    expect({
      searched: search.matches.map(({ text, stale }) => [text, stale ?? "current"]),
      visible: prompt.split("\n").filter((line) => line.startsWith('"')),
    }).toEqual({
      searched: [
        [`${current} (learned 2026-12-03 07:00 UTC)`, "current"],
        [`${base} (learned 2026-12-03 07:00 UTC)`, "ended"],
      ],
      visible: [`"${current} (learned 2026-12-03 07:00 UTC)"`],
    });
  }).pipe(Effect.ensuring(Effect.sync(resetMemoryExpiriesForTest))),
);
