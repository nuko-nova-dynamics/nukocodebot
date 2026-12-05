import { expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import { readMemoryConfig } from "./config.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { makeTurnMemory } from "./turnMemory.ts";

const threadId = ThreadId.make("bot-acme");
const otherId = ThreadId.make("bot-other");
const chiefId = ThreadId.make("bot-chief");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const chief: ThreadBotConfig = { enabled: true, muteChildren: true, chief: true };
const inline = (write: Effect.Effect<void>) => write;

let messageCount = 0;
function julioSays(text: string, runId: string | null = null) {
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

const graphitiValidityCases = {
  started: "The workshop uses metric measurements.",
  future: "The ferry uses a revised boarding order.",
  unknown: "Blueprints live in the cabinet.",
  invalid: "The observatory moved to the valley.",
  ended: "Store receipts in the blue binder.",
};
const graphitiFixtureAt = Date.parse("2026-12-04T15:01:00.000Z");
const graphitiValidityFixture = (rankFutureCopyFirst = false) => {
  const url = new URL("https://graphiti-fixture.invalid/");
  const queriedGroups: string[] = [];
  const facts = (
    Object.entries(graphitiValidityCases) as Array<[keyof typeof graphitiValidityCases, string]>
  ).map(([key, fact]) => ({
    fact,
    valid_at: {
      started: "2026-12-04T15:00:00.000Z",
      future: "2026-12-04T15:01:02.000Z",
      unknown: null,
      invalid: "unknown date",
      ended: "2026-12-04T15:00:00.000Z",
    }[key],
    invalid_at: key === "ended" ? "2026-12-04T15:01:00.000Z" : null,
    created_at: "2026-12-04T14:00:00.000Z",
  }));
  if (rankFutureCopyFirst) {
    facts.unshift({ ...facts[0]!, valid_at: "2026-12-04T15:03:00.000Z" });
  }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== new URL("v1/search", url).href || request.method !== "POST")
      throw new Error("Unexpected fixture Graphiti request");
    const body: unknown = await request.json();
    if (typeof body !== "object" || body === null || !("group" in body))
      throw new Error("Missing fixture Graphiti group");
    if (body.group !== "nuko-bot-bot-acme" && body.group !== "nuko-shared")
      throw new Error("Unexpected fixture Graphiti group");
    queriedGroups.push(body.group);
    return Response.json({ facts: body.group === "nuko-bot-bot-acme" ? facts : [] });
  };
  const turnMemory = makeTurnMemory({ graphiti: { url } }, { background: () => Effect.void });
  const render = (id: string, wake = false) =>
    turnMemory(
      threadId,
      {
        id: MessageId.make(id),
        text: "Recall operational details for the exhibit.",
        role: "user",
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
  const read = (id: string, wake = false) =>
    render(id, wake).pipe(
      Effect.map((prompt) =>
        Object.entries(graphitiValidityCases)
          .filter(([, fact]) => prompt.includes(fact))
          .map(([key]) => key),
      ),
    );
  const explicit = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot))
    .recall(threadId, "Recall operational details for the exhibit.")
    .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { render, read, explicit, queriedGroups };
};

it.effect("adds only Graphiti facts valid at the exact turn time", () =>
  Effect.gen(function* () {
    const { read, queriedGroups } = graphitiValidityFixture();
    yield* TestClock.setTime(graphitiFixtureAt);
    const before = yield* read("graphiti-before-validity");
    yield* TestClock.adjust(1_999);
    const lastEarlyTurn = yield* read("graphiti-last-early");
    yield* TestClock.adjust(1);
    const atStart = yield* read("graphiti-at-validity");

    expect(queriedGroups).toHaveLength(6); // Three fresh turns, own and shared.
    // A non-null timestamp we cannot parse is still treated like the existing unknown start.
    expect([before, lastEarlyTurn, atStart]).toEqual([
      ["started", "unknown", "invalid"],
      ["started", "unknown", "invalid"],
      ["started", "future", "unknown", "invalid"],
    ]);
  }),
);

it.effect(
  "keeps the Graphiti wake cache before validity without hiding the new fact at its start",
  () =>
    Effect.gen(function* () {
      const { read, queriedGroups } = graphitiValidityFixture();
      yield* TestClock.setTime(graphitiFixtureAt);
      const cold = yield* read("graphiti-wake-cold", true);
      yield* TestClock.adjust(1_999);
      const hit = yield* read("graphiti-wake-hit", true);
      expect(queriedGroups).toHaveLength(2); // The earlier wake is served from cache.
      yield* TestClock.adjust(1);
      const atStart = yield* read("graphiti-wake-at-validity", true);
      expect(queriedGroups).toHaveLength(2); // Even the boundary does not need another read.
      expect([cold, hit, atStart]).toEqual([
        ["started", "unknown", "invalid"],
        ["started", "unknown", "invalid"],
        ["started", "future", "unknown", "invalid"],
      ]);
    }),
);

it.effect("does not let a future Graphiti copy hide a dated current copy", () =>
  Effect.gen(function* () {
    const { render } = graphitiValidityFixture(true);
    yield* TestClock.setTime(graphitiFixtureAt);
    const prompt = yield* render("graphiti-rank-before");
    expect(
      prompt.split("\n").filter((line) => line.includes(graphitiValidityCases.started)),
    ).toEqual([
      JSON.stringify(`${graphitiValidityCases.started} (true since 2026-12-04 15:00 UTC)`),
    ]);
  }),
);

it.effect("keeps dated future facts and the same fields in explicit Graphiti search", () =>
  Effect.gen(function* () {
    const { explicit } = graphitiValidityFixture();
    yield* TestClock.setTime(graphitiFixtureAt);
    const result = yield* explicit;
    expect(
      result.matches.find(({ text }) => text.startsWith(graphitiValidityCases.future)),
    ).toEqual(
      fromGraphiti(
        "own",
        `${graphitiValidityCases.future} (true since 2026-12-04 15:01 UTC)`,
        threadId,
      ),
    );
    expect(result.unavailable).toEqual([]);
  }),
);

it.live(
  "recalls dated facts from the Bot's own graph and the shared one; the chief reads all",
  () =>
    Effect.gen(function* () {
      const graphiti = yield* graphitiFixture;
      const memory = BotMemory.make(
        { graphiti: graphiti.config },
        (caller) => Effect.succeed(caller === chiefId ? chief : bot),
        { listBots: () => Effect.succeed([chiefId, threadId, otherId]) },
      );

      // A fact that ended comes after those still true.
      expect(yield* memory.recall(threadId, "When did the deploy target change?")).toEqual({
        matches: [
          fromGraphiti("own", "The deploy target is Railway. (true since 2026-11-20)", threadId),
          fromGraphiti(
            "shared",
            "Releases ship on Thursdays. (learned 2026-11-28 10:00 UTC)",
            otherId,
          ),
          {
            ...fromGraphiti(
              "own",
              "The deploy target is Fly.io. (true from 2026-11-01 15:00 UTC until 2026-11-20)",
              threadId,
            ),
            stale: "ended",
          },
        ],
        unavailable: [],
      });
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
  description: "Julio's chat with a Nuko bot",
  author: threadId,
  at,
});

it.live("sends Julio's message and the Bot's reply as dated episodes, never a secret", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const turnMemory = makeTurnMemory({ graphiti: graphiti.config }, { background: inline });
    const previous = julioSays("Where do we deploy?", "run-1");
    const reply = {
      ...julioSays("We deploy to Fly.io.", "run-1"),
      role: "assistant" as const,
      createdBy: "agent" as const,
    };
    const now = julioSays("We moved to Railway today.");

    yield* turnMemory(threadId, now, [previous, reply, now], "Prompt");
    yield* turnMemory(threadId, now, [previous, reply, now], "Prompt");

    // A message that holds a secret stays out, and so does the Bot's reply to it.
    const flagged = julioSays("Use this token: ghp_abcdefghijklmnop1234", "run-2");
    const answer = {
      ...julioSays("Saved the token ending 1234.", "run-2"),
      role: "assistant" as const,
      createdBy: "agent" as const,
    };
    const next = julioSays("Thanks.");
    yield* turnMemory(threadId, flagged, [flagged], "Prompt");
    yield* turnMemory(threadId, next, [flagged, answer, next], "Prompt");

    expect(graphiti.episodes).toEqual([
      chat(reply.id, "Bot: We deploy to Fly.io.", DateTime.formatIso(reply.createdAt)),
      chat(now.id, "Julio: We moved to Railway today.", DateTime.formatIso(now.createdAt)),
      chat(next.id, "Julio: Thanks.", DateTime.formatIso(next.createdAt)),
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
    const first = julioSays("First, while Graphiti is down.");

    graphiti.setMode("down");
    yield* turnMemory(threadId, first, [first], "Prompt");
    yield* memory.remember(threadId, "A one-off note.");
    graphiti.setMode("up");
    // Nothing else is written; the outbox tries again by itself.
    const written = graphiti.nextEpisode();
    yield* TestClock.adjust("30 seconds");
    yield* Effect.promise(() => written);
    yield* Effect.promise(() => graphiti.nextEpisode());

    expect(graphiti.episodes.map(({ body }) => body)).toEqual([
      "Julio: First, while Graphiti is down.",
      "A one-off note.",
    ]);
  }),
);

it.live("keeps each save, names the Bot that shared, and keeps credentials out", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
      background: inline,
      botName: () => Effect.succeed("Deploys"),
    });

    yield* memory.remember(threadId, "Acme tests in UTC.");
    // Saving it again later is a new save with its own time, not a resend.
    yield* memory.remember(threadId, "Acme tests in UTC.");
    yield* memory.share(threadId, "Publish on Thursdays.");
    expect((yield* Effect.flip(memory.share(threadId, "DB_PASSWORD=hunter22secret"))).message).toBe(
      "Memory does not keep text that looks like a credential.",
    );

    expect(graphiti.episodes.map(({ group, body, author }) => ({ group, body, author }))).toEqual([
      { group: "nuko-bot-bot-acme", body: "Acme tests in UTC.", author: threadId },
      { group: "nuko-bot-bot-acme", body: "Acme tests in UTC.", author: threadId },
      {
        group: "nuko-shared",
        body: "The Nuko bot “Deploys” shared this with every bot: Publish on Thursdays.",
        author: threadId,
      },
    ]);
    expect(new Set(graphiti.episodes.map(({ id }) => id)).size).toBe(3);
    expect(graphiti.episodes[2]?.description).toBe("Shared by The Nuko bot “Deploys”");
  }),
);

it.live("sends nothing when the tool refuses a share", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const hindsight = readMemoryConfig({
      NUKO_HINDSIGHT_URL: "http://127.0.0.1:9",
      NUKO_HINDSIGHT_BANK_PREFIX: "bot-",
    });
    const memory = BotMemory.make(
      { hindsight, graphiti: graphiti.config },
      () => Effect.succeed(bot),
      { background: inline },
    );

    expect((yield* Effect.flip(memory.share(threadId, "Publish on Thursdays."))).message).toBe(
      "No shared memory bank is configured.",
    );
    expect(graphiti.episodes).toEqual([]);
  }),
);

it.live("never searches with a query that holds a credential", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot));
    const turnMemory = makeTurnMemory({ graphiti: graphiti.config }, { background: inline });
    const query = "Is ghp_abcdefghijklmnop1234 still valid?";

    expect(yield* turnMemory(threadId, julioSays(query), [], "Prompt")).toBe("Prompt");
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

    const prompt = yield* turnMemory(threadId, julioSays("Deploy?"), [], "Prompt");
    expect(prompt).toContain(String.raw`"The deploy target is Railway. (true since 2026-11-20)"`);

    graphiti.setMode("stalled");
    const turn = yield* turnMemory(threadId, julioSays("Deploy?"), [], "Prompt").pipe(
      Effect.forkChild,
    );
    yield* Effect.promise(() => graphiti.requested);
    yield* TestClock.adjust("2 seconds");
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
    // Due to end later, so still true now.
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
    // The shared fact has no id: the service predates forgetting.
    expect(receipt).toEqual({
      forgotten: [
        { engine: "graphiti", memory: "own", text: "The deploy target is Railway." },
        { engine: "graphiti", memory: "own", text: "The deploy target is Railway" },
      ],
      unavailable: ["Graphiti's service is older than forgetting (update scripts/nuko/graphiti)."],
    });
  }),
);

const pathForgettingLine = "Keep the staging runbook at `/fixture/Nuko/Runbook.md`.";
const otherPathLine = "Keep the staging runbook at `/fixture/Nuko/runbook.md`.";

it.effect.each([
  {
    label: "case-different path",
    alternate: otherPathLine,
    endsAlternate: false,
  },
  {
    label: "same path with different prose case and formatting",
    alternate: "KEEP THE STAGING RUNBOOK AT /fixture/Nuko/Runbook.md.",
    endsAlternate: true,
  },
])("Graphiti retirement matches the chosen absolute path: $label", ({ alternate, endsAlternate }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-05T09:30:00Z"));
    const url = new URL("https://graphiti-retire-path-fixture.invalid/");
    const group = `nuko-bot-${threadId}`;
    const at = "2026-12-04T08:00:00Z";
    const reason = "The exhibit changed its instructions.";
    const edge = (uuid: string, fact: string, invalid_at: string | null = null) => ({
      uuid,
      fact,
      invalid_at,
      valid_at: null,
      created_at: at,
    });
    const searches: unknown[] = [];
    const ends: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const target = new URL(request.url);
      if (target.origin !== url.origin || request.method !== "POST") {
        throw new Error("Unexpected fixture request");
      }
      const body: unknown = await request.json();
      if (target.pathname === "/v1/search") {
        searches.push(body);
        return Response.json({
          facts: [
            edge("alternate", alternate),
            edge("chosen", pathForgettingLine),
            edge("already-ended", pathForgettingLine, at),
          ],
        });
      }
      if (target.pathname === "/v1/facts/end") {
        ends.push(body);
        return Response.json({ ended: true });
      }
      throw new Error("Unexpected fixture operation");
    };
    const memory = BotMemory.make({ graphiti: { url } }, () => Effect.succeed(bot));
    const receipt = yield* memory
      .forget(threadId, pathForgettingLine, reason, { ownOnly: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));

    expect(searches).toEqual([{ group, query: pathForgettingLine, limit: 10 }]);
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
    const target = new URL(request.url);
    if (target.origin !== url.origin || request.method !== "POST") {
      throw new Error("Unexpected fixture request");
    }
    if (target.pathname === "/v1/search") return Response.json({ facts: [] });
    if (target.pathname !== "/v1/episodes") throw new Error("Unexpected fixture operation");
    const data: unknown = await request.json();
    if (
      typeof data !== "object" ||
      data === null ||
      !("group" in data) ||
      data.group !== `nuko-bot-${threadId}` ||
      !("body" in data) ||
      typeof data.body !== "string"
    ) {
      throw new Error("Unexpected fixture episode");
    }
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
    expect(offered).toEqual([head]);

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

it.live(
  "takes back a save Graphiti has not received, and says it may still hold one it was sent",
  () =>
    Effect.gen(function* () {
      const graphiti = yield* graphitiFixture;
      const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
        background: inline,
      });

      graphiti.setMode("down");
      yield* memory.remember(threadId, "The staging deletion is running.");
      graphiti.setMode("up");
      const receipt = yield* memory.forget(threadId, "The staging deletion is running.", "Done.");
      // The next save sends what is still queued; the forgotten one is no longer there.
      yield* memory.remember(threadId, "Acme deploys on Thursdays.");

      // The failed send may have reached Graphiti, so the line is not reported gone.
      expect(receipt).toEqual({
        forgotten: [],
        unavailable: [
          "Graphiti may still be reading a save that repeats it. Forget it again in a few minutes.",
        ],
      });
      expect(graphiti.episodes.map(({ body }) => body)).toEqual(["Acme deploys on Thursdays."]);
    }),
);

it.live("takes back a queued shared save from a Bot whose name has quotes", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    let saves = 0;
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot), {
      botName: () => Effect.succeed("Release “West”"),
      // The first save holds Graphiti's line open; the second then waits in the outbox, never sent.
      background: (write) => (saves++ === 0 ? Effect.forkDetach(write) : write),
    });

    graphiti.setMode("stalled");
    yield* memory.share(threadId, "Acme deploys on Thursdays.");
    yield* Effect.promise(() => graphiti.requested);
    yield* memory.share(threadId, "The staging deletion is running.");
    graphiti.setMode("up");
    const receipt = yield* memory.forget(threadId, "The staging deletion is running.", "Done.");

    expect(receipt.forgotten).toContainEqual({
      engine: "graphiti",
      memory: "shared",
      text: "The staging deletion is running.",
    });
  }),
);

it.live("ages a status line from when Graphiti learned it, not when the work began", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    graphiti.facts.set("nuko-shared", [
      {
        fact: "The production migration is running.",
        valid_at: "2026-01-01T00:00:00+00:00",
        invalid_at: null,
        // Learned after any run of this test, so never more than a day old.
        created_at: "2099-01-01T00:00:00+00:00",
      },
    ]);
    const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(bot));

    const { matches } = yield* memory.recall(threadId, "migration");
    expect(matches.find(({ text }) => text.startsWith("The production migration"))?.stale).toBe(
      undefined,
    );
  }),
);
