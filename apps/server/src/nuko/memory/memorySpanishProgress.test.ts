import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import { staleness, stalenessDeadlineMs } from "./hygiene.ts";
import { makeTurnMemory } from "./turnMemory.ts";

const botId = ThreadId.make("fixture-spanish-status-aging");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const own = `nuko-bot-${botId}`;
const shared = "nuko-shared";
const settings = { graphiti: { url: new URL("https://progress-fixture.invalid/") } };
const query = "Check the warehouse work status";
const said = "2026-12-04T08:00:00.000Z";
const cutoff = Date.parse("2026-12-05T08:00:00.000Z");
const spanish = "La migración sigue en curso.";
const labelled = "Estado de la transferencia: En curso.";
const english = "The inventory reconciliation is still in progress.";
const negative = "La actualización no sigue en curso.";
const question = "¿La renovación sigue en curso?";
const leadingConditional = "Si la revisión sigue en curso, no reinicies.";
const embeddedConditional = "Mantén la pausa si la validación sigue en curso.";
const quotation = "El ejemplo dice «La homologación sigue en curso».";
const durable = "La guía del curso describe el procedimiento habitual.";
const byGroup = new Map([
  [own, [spanish, labelled, english, negative, question]],
  [shared, [leadingConditional, embeddedConditional, quotation, durable]],
]);
const ranked = [
  [own, spanish],
  [shared, leadingConditional],
  [own, labelled],
  [shared, embeddedConditional],
  [own, english],
  [shared, quotation],
  [own, negative],
  [shared, durable],
  [own, question],
] as const;
// The ranked groups are compacted before being interleaved, not after.
const currentAtCutoff = [
  [own, negative],
  [shared, leadingConditional],
  [own, question],
  [shared, embeddedConditional],
  [shared, quotation],
  [shared, durable],
] as const;
const reportedProgress = new Set<string>([spanish, labelled, english]);
const annotated = (text: string) => `${text} (learned 2026-12-04 08:00 UTC)`;

it.effect.each([
  { route: "turn", age: "fresh", now: cutoff - 1 },
  { route: "turn", age: "aged", now: cutoff },
  { route: "search", age: "fresh", now: cutoff - 1 },
  { route: "search", age: "aged", now: cutoff },
])("ages only dated Spanish progress at the 24h cutoff: $route $age", ({ route, age, now }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const calls: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (
        request.url !== new URL("v1/search", settings.graphiti.url).href ||
        request.method !== "POST"
      ) {
        throw new Error("Unexpected status fixture request");
      }
      const body: unknown = await request.json();
      if (typeof body !== "object" || body === null || !("group" in body)) {
        throw new Error("Missing status fixture group");
      }
      if (typeof body.group !== "string" || !byGroup.has(body.group)) {
        throw new Error("Unexpected status fixture group");
      }
      calls.push(body);
      return Response.json({
        facts: byGroup.get(body.group)!.map((fact) => ({
          fact,
          valid_at: null,
          invalid_at: null,
          created_at: said,
        })),
      });
    };
    const stale = (text: string) => age === "aged" && reportedProgress.has(text);
    const current = age === "aged" ? currentAtCutoff : ranked;
    if (route === "turn") {
      const turnMemory = makeTurnMemory(settings, { background: () => Effect.void });
      const message = {
        id: MessageId.make("fixture-owner-progress-question"),
        role: "user",
        text: query,
        runId: null,
        streaming: false,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const prompt = yield* turnMemory(botId, message, [], "Base prompt").pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(prompt.split("\n").filter((line) => line.startsWith('"'))).toEqual(
        current.map(([, text]) => `"${annotated(text)}"`),
      );
    } else {
      const memory = BotMemory.make(settings, () => Effect.succeed(bot));
      const recalled = yield* memory
        .recall(botId, query)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      expect(recalled.unavailable).toEqual([]);
      expect(recalled.matches).toEqual(
        [...current, ...ranked.filter(([, text]) => stale(text))].map(([group, text]) => ({
          engine: "graphiti",
          memory: group === own ? "own" : "shared",
          ...(group === own ? { bot: botId } : {}),
          text: annotated(text),
          ...(stale(text) ? { stale: "old status" } : {}),
        })),
      );
    }
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining(
        [own, shared].map((group) => ({ group, query, limit: route === "turn" ? 5 : 10 })),
      ),
    );
  }),
);

it("does not age Spanish questions, nested quotes, qualifications, or durable facts", () => {
  for (const text of [
    "La nota cita: la migración sigue en curso.",
    "No es cierto que la migración sigue en curso.",
    "Si hay problemas, la migración sigue en curso.",
    "El equipo está en curso de formación.",
    "La migración sigue en curso?",
    "«La migración sigue en curso.»",
    "La migración sigue en curso según el manual.",
  ]) {
    expect(staleness({ text, said }, cutoff), text).toBeUndefined();
    expect(stalenessDeadlineMs({ text, said }), text).toBeUndefined();
  }
});

it("preserves an explicit end and does not infer the age of undated work", () => {
  const ended = "2026-12-04T12:00:00.000Z";
  expect(staleness({ text: spanish, said, ended }, cutoff)).toBe("ended");
  expect(stalenessDeadlineMs({ text: spanish, said, ended })).toBe(Date.parse(ended));
  expect(staleness({ text: spanish }, cutoff)).toBeUndefined();
  expect(stalenessDeadlineMs({ text: spanish })).toBeUndefined();
});
