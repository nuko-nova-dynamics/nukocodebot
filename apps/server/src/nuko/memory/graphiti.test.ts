import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import { readMemoryConfig } from "./config.ts";
import { resetMemoryContentHashesForTest } from "./contentHashes.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { makeTurnMemory } from "./turnMemory.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { swapBotDecidesOffTheRecord } from "./offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

beforeEach(() => swapNukoOwner(TEST_OWNER));

afterEach(() => {
  resetMemoryContentHashesForTest();
});

const threadId = ThreadId.make("bot-acme");
const otherId = ThreadId.make("bot-other");
const chiefId = ThreadId.make("bot-chief");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const chief: ThreadBotConfig = { enabled: true, muteChildren: true, chief: true };
const inline = (write: Effect.Effect<void>) => write;

let messageCount = 0;
function ownerSays(text: string, runId: string | null = null) {
  messageCount += 1;
  return {
    id: MessageId.make(`message-${messageCount}`),
    role: "user" as const,
    text,
    runId: runId === null ? null : RunId.make(runId),
    streaming: false,
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: DateTime.makeUnsafe(`2026-11-${String(messageCount).padStart(2, "0")}T15:00:00Z`),
  };
}

const fromGraphiti = (memory: "own" | "shared", text: string, from?: ThreadId) =>
  ({ engine: "graphiti", memory, ...(from ? { bot: from } : {}), text }) as const;

const graphitiFixtureAt = Date.parse("2026-12-04T15:01:00.000Z");

it.effect(
  "enforces Graphiti validity windows in turn recall, wake cache, deduplication, and explicit settlement",
  () =>
    Effect.gen(function* () {
      const url = new URL("https://graphiti-fixture.invalid/");
      const started = "The workshop uses metric measurements.";
      const future = "The ferry uses a revised boarding order.";
      const ended = "Store receipts in the blue binder.";
      const createdAt = "2026-12-04T14:00:00.000Z";
      let queried = 0;
      let holdExplicit: PromiseWithResolvers<void> | undefined;
      let explicitRequested: PromiseWithResolvers<void> | undefined;

      const fetch: typeof globalThis.fetch = async (input, init) => {
        const body = (await new Request(input, init).json()) as { group: string };
        queried += 1;
        if (explicitRequested && queried >= 2) explicitRequested.resolve();
        if (holdExplicit) await holdExplicit.promise;
        return Response.json({
          facts:
            body.group === "nuko-bot-bot-acme"
              ? [
                  // Future copy ranked ahead of current copy must not shadow it.
                  {
                    fact: started,
                    valid_at: "2026-12-04T15:03:00.000Z",
                    invalid_at: null,
                    created_at: createdAt,
                  },
                  {
                    fact: started,
                    valid_at: "2026-12-04T15:00:00.000Z",
                    invalid_at: null,
                    created_at: createdAt,
                  },
                  {
                    fact: future,
                    valid_at: "2026-12-04T15:01:05.000Z",
                    invalid_at: null,
                    created_at: createdAt,
                  },
                  {
                    fact: ended,
                    valid_at: "2026-12-04T15:00:00.000Z",
                    invalid_at: holdExplicit
                      ? "2026-12-04T15:01:02.000Z"
                      : "2026-12-04T15:01:00.000Z",
                    created_at: createdAt,
                  },
                ]
              : [],
        });
      };

      yield* TestClock.setTime(graphitiFixtureAt);
      const turnMemory = makeTurnMemory({ graphiti: { url } }, { background: () => Effect.void });
      const runWake = (id: string) =>
        turnMemory(
          threadId,
          {
            id: MessageId.make(id),
            text: "Recall operational details.",
            role: "user",
            runId: null,
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            notification: { source: { kind: "system" }, outcome: "completed", summary: "Fixture" },
          },
          [],
          "Prompt",
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));

      const before = yield* runWake("w1");
      expect(before).toContain(JSON.stringify(`${started} (true since 2026-12-04 15:00 UTC)`));
      expect(before).not.toContain(future);
      expect(before).not.toContain(ended);

      // Wake cache stays warm before boundary and exposes the newly valid fact at boundary without re-querying.
      yield* TestClock.adjust(4_999);
      expect(yield* runWake("w2")).not.toContain(future);
      yield* TestClock.adjust(1);
      const atBoundary = yield* runWake("w3");
      expect(atBoundary).toContain(future);
      expect(atBoundary).not.toContain(ended);
      expect(queried).toBe(2);

      // Explicit recall keeps future facts (valid_at 15:01:05Z > settlement 15:01:02Z) and evaluates staleness at settlement clock.
      yield* TestClock.setTime(graphitiFixtureAt);
      queried = 0;
      explicitRequested = Promise.withResolvers<void>();
      holdExplicit = Promise.withResolvers<void>();
      const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot));
      const pending = yield* memory
        .recall(threadId, "Recall operational details.")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.forkChild);
      yield* Effect.promise(() => explicitRequested!.promise);
      yield* TestClock.adjust(2_000);
      holdExplicit.resolve();
      const settled = yield* Fiber.join(pending);
      const futureMatch = settled.matches.find(({ text }) => text.startsWith(future));
      expect(futureMatch).toBeDefined();
      expect(futureMatch?.stale).toBeUndefined();
      const endedMatch = settled.matches.find(({ text }) => text.startsWith(ended));
      expect(endedMatch).toBeDefined();
      expect(endedMatch?.stale).toBe("ended");
    }),
);

it.live(
  "recalls dated facts from the Bot's own graph and the shared one; the chief reads all",
  () =>
    Effect.gen(function* () {
      const graphiti = yield* graphitiFixture;
      graphiti.facts.get("nuko-shared")?.push({
        fact: "The production migration is running.",
        valid_at: "2026-01-01T00:00:00+00:00",
        invalid_at: null,
        // Learned in the future so status aging uses learned time, not valid_at.
        created_at: "2099-01-01T00:00:00+00:00",
      });
      const memory = BotMemory.make(
        { graphiti: graphiti.config },
        (caller) => Effect.succeed(caller === chiefId ? chief : bot),
        { listBots: () => Effect.succeed([chiefId, threadId, otherId]) },
      );

      const recalled = yield* memory.recall(threadId, "When did the deploy target change?");
      expect(recalled.matches).toEqual([
        {
          ...fromGraphiti("own", "The deploy target is Railway. (true since 2026-11-20)", threadId),
          said: "2026-11-29",
        },
        {
          ...fromGraphiti(
            "shared",
            "Releases ship on Thursdays. (learned 2026-11-28 10:00 UTC)",
            otherId,
          ),
          said: "2026-11-28",
        },
        {
          ...fromGraphiti("shared", "The production migration is running. (true since 2026-01-01)"),
          said: "2099-01-01",
        },
        {
          ...fromGraphiti(
            "own",
            "The deploy target is Fly.io. (true from 2026-11-01 15:00 UTC until 2026-11-20)",
            threadId,
          ),
          said: "2026-11-29",
          stale: "ended",
        },
      ]);
      expect(graphiti.searches.map(({ group }) => group).toSorted()).toEqual([
        "nuko-bot-bot-acme",
        "nuko-shared",
      ]);

      const plumber = {
        ...fromGraphiti(
          "own",
          "Tom booked the plumber. (no longer true since 2026-11-27)",
          otherId,
        ),
        said: "2026-11-26",
        stale: "ended",
      };
      expect((yield* memory.recall(chiefId, "Plumber")).matches).toContainEqual(plumber);
      expect((yield* memory.recall(chiefId, "Plumber", otherId)).matches).toEqual([plumber]);
    }),
);

const chat = (id: string, body: string, at: string) => ({
  group: "nuko-bot-bot-acme",
  id,
  body,
  source: "message",
  description:
    "Alex's chat with a Nuko bot (preserve service, account, machine, purpose scope and speaker)",
  author: threadId,
  at,
});

it.live("sends Alex's message and the Bot's reply as dated episodes, never a secret", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const turnMemory = makeTurnMemory({ graphiti: graphiti.config }, { background: inline });
    const previous = ownerSays("Where do we deploy?", "run-1");
    const reply = {
      ...ownerSays("We deploy to Fly.io.", "run-1"),
      role: "assistant" as const,
      createdBy: "agent" as const,
    };
    const now = ownerSays("We moved to Railway today.");

    yield* turnMemory(threadId, now, [previous, reply, now], "Prompt");
    yield* turnMemory(threadId, now, [previous, reply, now], "Prompt");

    const flagged = ownerSays("Use this token: ghp_abcdefghijklmnop1234", "run-2");
    const answer = {
      ...ownerSays("Saved the token ending 1234.", "run-2"),
      role: "assistant" as const,
      createdBy: "agent" as const,
    };
    const next = ownerSays("Thanks.");
    yield* turnMemory(threadId, flagged, [flagged], "Prompt");
    yield* turnMemory(threadId, next, [flagged, answer, next], "Prompt");

    expect(graphiti.episodes).toEqual([
      chat(reply.id, "Bot: We deploy to Fly.io.", DateTime.formatIso(reply.createdAt)),
      chat(now.id, "Alex: We moved to Railway today.", DateTime.formatIso(now.createdAt)),
      chat(next.id, "Alex: Thanks.", DateTime.formatIso(next.createdAt)),
    ]);
  }),
);

it.effect("keeps a write through an outage and retries it on a timer, once and in order", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
      background: inline,
    });
    const turnMemory = makeTurnMemory({ graphiti: graphiti.config }, { background: inline });
    const first = ownerSays("First, while Graphiti is down.");

    graphiti.setMode("down");
    yield* turnMemory(threadId, first, [first], "Prompt");
    yield* memory.remember(threadId, "A one-off note.");
    graphiti.setMode("up");
    const written = graphiti.nextEpisode();
    yield* TestClock.adjust("30 seconds");
    yield* Effect.promise(() => written);
    yield* Effect.promise(() => graphiti.nextEpisode());

    expect(graphiti.episodes.map(({ body }) => body)).toEqual([
      "Alex: First, while Graphiti is down.",
      "A one-off note.",
    ]);
  }),
);

it.live(
  "deduplicates identical saves, keeps distinct saves with unique ids, names the Bot that shared, and keeps refused shares and credentials out",
  () =>
    Effect.gen(function* () {
      const graphiti = yield* graphitiFixture;
      const hindsightNoShared = readMemoryConfig({
        NUKO_HINDSIGHT_URL: "http://127.0.0.1:9",
        NUKO_HINDSIGHT_BANK_PREFIX: "bot-",
      });
      const refusedMemory = BotMemory.make(
        { hindsight: hindsightNoShared, graphiti: graphiti.config },
        () => Effect.succeed(bot),
        { background: inline },
      );
      expect(
        (yield* Effect.flip(refusedMemory.share(threadId, "Publish on Thursdays."))).message,
      ).toBe("No shared memory bank is configured.");
      expect(graphiti.episodes).toEqual([]);

      const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
        background: inline,
        botName: () => Effect.succeed("Deploys"),
      });
      yield* memory.remember(threadId, "Acme tests in UTC.");
      yield* memory.remember(threadId, "Acme tests in UTC.");
      yield* memory.remember(threadId, "Acme builds on Linux.");
      yield* memory.share(threadId, "Publish on Thursdays.");
      expect(
        (yield* Effect.flip(memory.share(threadId, "DB_PASSWORD=hunter22secret"))).message,
      ).toBe("Memory does not keep text that looks like a credential.");

      expect(graphiti.episodes.map(({ group, body, author }) => ({ group, body, author }))).toEqual(
        [
          { group: "nuko-bot-bot-acme", body: "Acme tests in UTC.", author: threadId },
          { group: "nuko-bot-bot-acme", body: "Acme builds on Linux.", author: threadId },
          {
            group: "nuko-shared",
            body: "The Nuko bot “Deploys” shared this with every bot: Publish on Thursdays.",
            author: threadId,
          },
        ],
      );
      expect(new Set(graphiti.episodes.map(({ id }) => id)).size).toBe(3);
    }),
);

it.live("never searches with a query that holds a credential", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot));
    const turnMemory = makeTurnMemory({ graphiti: graphiti.config }, { background: inline });
    const query = "Is ghp_abcdefghijklmnop1234 still valid?";

    expect(yield* turnMemory(threadId, ownerSays(query), [], "Prompt")).toBe("Prompt");
    expect((yield* Effect.flip(memory.recall(threadId, query))).message).toBe(
      "Memory is not searched with text that looks like a credential.",
    );
    expect(graphiti.searches).toEqual([]);
    expect(graphiti.episodes).toEqual([]);
  }),
);

it.effect("adds Graphiti's facts to the turn and gives up on it after its budget", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(graphitiFixtureAt);
    const graphiti = yield* graphitiFixture;
    const turnMemory = makeTurnMemory({ graphiti: graphiti.config });

    const prompt = yield* turnMemory(threadId, ownerSays("Deploy?"), [], "Prompt");
    expect(prompt).toContain(String.raw`"The deploy target is Railway. (true since 2026-11-20)"`);

    graphiti.setMode("stalled");
    const turn = yield* turnMemory(threadId, ownerSays("Deploy?"), [], "Prompt").pipe(
      Effect.forkChild,
    );
    yield* Effect.promise(() => graphiti.requested);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(turn)).toBe("Prompt\n\n[Bot memory is unavailable for this turn.]");
  }),
);

it.live("ends the facts that repeat a line the Bot forgets, as of now", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    graphiti.facts.set("nuko-shared", [
      {
        fact: "The deploy target is still Railway.",
        valid_at: null,
        invalid_at: null,
        created_at: "2026-11-28T10:00:00+00:00",
      },
    ]);
    graphiti.facts.get("nuko-bot-bot-acme")?.push({
      uuid: "edge-railway-until",
      fact: "The deploy target is Railway",
      valid_at: "2026-11-20T00:00:00+00:00",
      invalid_at: "2099-01-01T00:00:00+00:00",
      created_at: "2026-11-29T07:54:55+00:00",
    });
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot));

    const receipt = yield* memory.forget(
      threadId,
      "The deploy target is Railway. (true since 2026-11-20)",
      "Moved to Fly.",
    );

    expect(graphiti.ends).toEqual(
      ["edge-railway", "edge-railway-until"].map((uuid) => ({
        group: "nuko-bot-bot-acme",
        uuid,
        reason: "Moved to Fly.",
      })),
    );
    expect(receipt).toEqual({
      forgotten: [
        { engine: "graphiti", memory: "own", text: "The deploy target is Railway." },
        { engine: "graphiti", memory: "own", text: "The deploy target is Railway" },
      ],
      unavailable: ["Graphiti's service is older than forgetting (update scripts/nuko/graphiti)."],
    });
  }),
);

it.live("takes back queued saves including quoted shared Bot names and flags attempted ones", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    let saves = 0;
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
      botName: () => Effect.succeed("Release “West”"),
      background: (write) => (saves++ === 0 ? Effect.forkDetach(write) : write),
    });

    graphiti.setMode("stalled");
    yield* memory.share(threadId, "Acme deploys on Thursdays.");
    yield* Effect.promise(() => graphiti.requested);
    yield* memory.share(threadId, "The staging deletion is running.");
    graphiti.setMode("up");
    const queuedReceipt = yield* memory.forget(
      threadId,
      "The staging deletion is running.",
      "Done.",
    );
    expect(queuedReceipt.forgotten).toContainEqual({
      engine: "graphiti",
      memory: "shared",
      text: "The staging deletion is running.",
    });

    const direct = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
      background: inline,
    });
    graphiti.setMode("down");
    yield* direct.remember(threadId, "The migration is running.");
    graphiti.setMode("up");
    const attempted = yield* direct.forget(threadId, "The migration is running.", "Done.");
    expect(attempted).toEqual({
      forgotten: [],
      unavailable: [
        "Graphiti may still be reading a save that repeats it. Forget it again in a few minutes.",
      ],
    });
  }),
);

const pathForgettingLine = "Keep the staging runbook at `/fixture/Nuko/Runbook.md`.";
const otherPathLine = "Keep the staging runbook at `/fixture/Nuko/runbook.md`.";

it.effect.each([
  { label: "case-different path", alternate: otherPathLine, endsAlternate: false },
  {
    label: "same path with different prose case",
    alternate: "KEEP THE STAGING RUNBOOK AT /fixture/Nuko/Runbook.md.",
    endsAlternate: true,
  },
])("Graphiti retirement preserves caseful paths: $label", ({ alternate, endsAlternate }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-05T09:30:00Z"));
    const url = new URL("https://graphiti-retire-path-fixture.invalid/");
    const group = `nuko-bot-${threadId}`;
    const at = "2026-12-04T08:00:00Z";
    const reason = "The exhibit changed its instructions.";
    const ends: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const target = new URL(request.url);
      const body: unknown = await request.json();
      if (target.pathname === "/v1/search") {
        return Response.json({
          facts: [
            {
              uuid: "alternate",
              fact: alternate,
              invalid_at: null,
              valid_at: null,
              created_at: at,
            },
            {
              uuid: "chosen",
              fact: pathForgettingLine,
              invalid_at: null,
              valid_at: null,
              created_at: at,
            },
          ],
        });
      }
      ends.push(body);
      return Response.json({ ended: true });
    };
    const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot));
    const receipt = yield* memory
      .forget(threadId, pathForgettingLine, reason, { ownOnly: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    expect(ends).toEqual(
      (endsAlternate ? ["alternate", "chosen"] : ["chosen"]).map((uuid) => ({
        group,
        uuid,
        reason,
      })),
    );
    expect(receipt).toEqual({
      forgotten: (endsAlternate ? [alternate, pathForgettingLine] : [pathForgettingLine]).map(
        (line) => fromGraphiti("own", line),
      ),
      unavailable: [],
    });
  }),
);

it.effect("Graphiti retirement leaves a different-case unsent path in the outbox", () => {
  const url = new URL("https://graphiti-retire-queued-path-fixture.invalid/");
  const head = "The exhibit handbook has a new introduction.";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const offered: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/v1/search") return Response.json({ facts: [] });
    const data = (await request.json()) as { body: string };
    offered.push(data.body);
    if (data.body === head) {
      entered.resolve();
      await release.promise;
    }
    return Response.json({ added: true });
  };
  return Effect.gen(function* () {
    const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot), {
      background: inline,
    });
    const drain = yield* memory.remember(threadId, head).pipe(Effect.forkChild);
    yield* Effect.promise(() => entered.promise);
    yield* memory.remember(threadId, otherPathLine);
    yield* memory.remember(threadId, pathForgettingLine);
    const receipt = yield* memory.forget(threadId, pathForgettingLine, "Superseded.", {
      ownOnly: true,
    });
    release.resolve();
    yield* Fiber.join(drain);
    expect(offered).toEqual([head, otherPathLine]);
    expect(receipt).toEqual({
      forgotten: [fromGraphiti("own", pathForgettingLine)],
      unavailable: [],
    });
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.ensuring(Effect.sync(() => release.resolve())),
  );
});

it.effect("ranks explicit Graphiti recall at settlement time", () =>
  Effect.gen(function* () {
    const cutoff = Date.parse("2026-12-05T09:30:00.000Z");
    yield* TestClock.setTime(cutoff - 2);
    const url = new URL("https://graphiti-settlement-fixture.invalid/");
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let seen = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = (await request.json()) as { readonly group?: string };
      seen += 1;
      if (seen === 2) requested.resolve();
      await release.promise;
      return Response.json({
        facts:
          body.group === `nuko-bot-${threadId}`
            ? [
                {
                  fact: "West entrance accepts deliveries.",
                  valid_at: null,
                  invalid_at: "2026-12-05T09:30:00.000Z",
                  created_at: "2026-12-05T08:00:00.000Z",
                },
                {
                  fact: "Orientation begins in the atrium.",
                  valid_at: null,
                  invalid_at: null,
                  created_at: "2026-12-05T08:00:00.000Z",
                },
              ]
            : [],
      });
    };
    const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot));
    const pending = yield* memory
      .recall(threadId, "deliveries")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.forkChild);
    yield* Effect.promise(() => requested.promise);
    yield* TestClock.adjust(2);
    release.resolve();
    const { matches } = yield* Fiber.join(pending);
    expect(
      matches.find(({ text }) => text.startsWith("West entrance accepts deliveries."))?.stale,
    ).toBe("ended");
  }),
);
