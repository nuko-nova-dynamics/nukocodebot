import { MessageId, ThreadId } from "@t3tools/contracts";
import { it, expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { hindsightEngine, recallBanks } from "./hindsight.ts";
import { makeTurnMemory } from "./turnMemory.ts";
import { MISSED, OUTAGE_NOTICE } from "./turnRecallFrame.ts";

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

it.effect.each([
  "transient 503",
  "standby transient 503",
  "deadline",
  "success",
  "no typed raw fact",
  "denied",
  "forbidden",
  "not found",
  "malformed",
  "status-shaped transport error",
  "first request failed",
] as const)("handles partial first Hindsight response: %s", (scenario) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-04T16:00:00.000Z"));
    const url = new URL("https://hindsight-partial-fixture.invalid/");
    const started = "Cabinet stores the current measuring tapes.";
    const updated = "The latest measuring tapes are in the tool drawer.";
    const unproven = { id: "unproven", text: "Unproven composite finding.", type: "observation" };
    const unknown = { id: "unknown", text: "Unclassified record from the first response." };
    const derived = {
      ...fact("derived", "Unresolved source for a typed first-response item."),
      source_fact_ids: ["missing-source"],
    };
    const ended = {
      ...fact("ended", "An old drawer arrangement with expired supporting evidence."),
      metadata: { nuko_until: "2026-12-01" },
    };
    const retryStarted = Promise.withResolvers<void>();
    const requests: unknown[] = [];
    let abortedRetries = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (
        request.method !== "POST" ||
        request.url !== new URL("v1/default/banks/own/memories/recall", url).href
      )
        throw new Error("Unexpected fixture Hindsight request");
      const body: unknown = await request.json();
      requests.push(body);
      if (typeof body !== "object" || body === null || !("prefer_observations" in body))
        throw new Error("Unexpected fixture Hindsight request body");
      if (body.prefer_observations === true) {
        if (scenario === "first request failed") return new Response(null, { status: 503 });
        const typed = {
          ...fact("initial", started),
          type:
            scenario === "deadline" || scenario === "standby transient 503"
              ? "experience"
              : "world",
        };
        return Response.json({
          results:
            scenario === "no typed raw fact"
              ? [unproven, unknown, derived]
              : [unproven, unknown, derived, ended, typed],
        });
      }
      if (scenario === "deadline")
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => {
              abortedRetries += 1;
              reject(new Error("Synthetic raw retry cancelled"));
            },
            { once: true },
          );
          retryStarted.resolve();
        });
      if (scenario === "success")
        return Response.json({ results: [fact("updated", updated), unproven] });
      if (scenario === "malformed") return Response.json({ results: "not a recalled item list" });
      if (scenario === "status-shaped transport error")
        throw Object.assign(new Error("Synthetic transport error"), { status: 503 });
      return new Response(null, {
        status:
          scenario === "denied"
            ? 401
            : scenario === "forbidden"
              ? 403
              : scenario === "not found"
                ? 404
                : 503,
      });
    };
    const expectedRequests = [
      expect.objectContaining({ prefer_observations: true }),
      ...(scenario === "first request failed"
        ? []
        : [
            expect.objectContaining({ prefer_observations: false, types: ["world", "experience"] }),
          ]),
    ];
    const hindsight = {
      url,
      bots: new Map([[bot, { own: "own" }]]),
      reservedBanks: new Set(["own"]),
      validBanks: true,
    };
    const query = "Where do we keep the measuring tapes?";
    if (scenario === "standby transient 503") {
      const result = yield* recallBanks(hindsight, ["own"], query, 250, 3_000, { bot }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(requests).toEqual(expectedRequests);
      expect(result).toEqual({
        matches: [{ bank: "own", text: started }],
        unavailableBanks: ["own"],
      });
      return;
    }
    const turnMemory = makeTurnMemory({ hindsight }, { background: () => Effect.void });
    const wake = scenario === "transient 503";
    const turn = turnMemory(
      bot,
      {
        id: MessageId.make("fixture-hindsight-partial-turn"),
        role: "user",
        text: query,
        runId: null,
        streaming: false,
        createdBy: wake ? "agent" : "user",
        creationSource: wake ? "server" : "web",
        ...(wake
          ? {
              notification: {
                source: { kind: "system" },
                outcome: "completed",
                summary: "Fixture",
              },
            }
          : {}),
      },
      [],
      "Prompt",
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const startedAt = yield* Clock.currentTimeMillis;
    const pending = yield* turn.pipe(Effect.forkChild);
    if (scenario === "deadline") {
      yield* Effect.promise(() => retryStarted.promise);
      yield* TestClock.adjust("3 seconds");
    }
    const prompt = yield* Fiber.join(pending);
    const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
    // Recovery is restricted to an explicitly observed 503. A stalled retry is still unavailable.
    const partial = scenario === "transient 503";
    const fullyUnavailable = !partial && scenario !== "success" && scenario !== "not found";
    expect(requests).toEqual(expectedRequests);
    expect({ elapsed, abortedRetries }).toEqual(
      scenario === "deadline"
        ? { elapsed: 3_000, abortedRetries: 1 }
        : { elapsed: 0, abortedRetries: 0 },
    );
    expect({
      originalRaw: prompt.includes(JSON.stringify(started)),
      fallbackRaw: prompt.includes(JSON.stringify(updated)),
      unproven: prompt.includes(unproven.text),
      unclassified: prompt.includes(unknown.text),
      derived: prompt.includes(derived.text),
      expired: prompt.includes(ended.text),
      unavailableBank: prompt.includes(MISSED + "hindsight: own (partial raw)"),
      allDown: prompt.endsWith(OUTAGE_NOTICE),
    }).toEqual({
      originalRaw: partial,
      fallbackRaw: scenario === "success",
      unproven: false,
      unclassified: false,
      derived: false,
      expired: false,
      unavailableBank: partial,
      allDown: fullyUnavailable,
    });
    if (wake) {
      // Partial answers name the unavailable bank and should never seed a healthy wake cache.
      expect(yield* turn).toBe(prompt);
      expect(requests).toEqual([...expectedRequests, ...expectedRequests]);
    }
    if (scenario === "not found") expect(prompt).toBe("Prompt");
  }),
);
