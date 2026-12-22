import { afterEach, expect, it } from "@effect/vitest";
import { ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import type { MemorySettings } from "./config.ts";
import { resetMemoryContentHashesForTest } from "./contentHashes.ts";
import { listActiveControlRules, resetMemoryControlStoreForTest } from "./controlRules.ts";
import { formatMemoryWithScope, parseScopedMemory, type MemoryScope } from "./scope.ts";

afterEach(() => {
  resetMemoryContentHashesForTest();
  resetMemoryControlStoreForTest();
});

const botId = ThreadId.make("forget-recalled-fixture");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const bank = "fixture-own";
const sharedBank = "fixture-shared";
const hindsightUrl = new URL("https://forget-recalled-hindsight.invalid/");
const graphitiUrl = new URL("https://forget-recalled-graphiti.invalid/");
const settings: MemorySettings = {
  graphiti: { url: graphitiUrl },
  hindsight: {
    url: hindsightUrl,
    bots: new Map([[botId, { own: bank }]]),
    shared: sharedBank,
    reservedBanks: new Set([bank, sharedBank]),
    validBanks: true,
  },
};

interface HindsightFact {
  readonly bank: string;
  readonly id: string;
  readonly text: string;
  readonly metadata: Record<string, unknown>;
  readonly document_id: string;
  readonly mentioned_at: string;
  invalidated: boolean;
}

interface GraphitiFact {
  readonly group: string;
  readonly uuid: string;
  readonly fact: string;
  readonly valid_at: string;
  invalid_at: string | null;
  readonly created_at: string;
  readonly episodes: ReadonlyArray<string>;
  readonly scopes?: ReadonlyArray<MemoryScope>;
  readonly sources?: ReadonlyArray<string>;
}

/** The fields of the requests Nuko sends to either service that this fake reads. */
interface RequestBody {
  readonly items: ReadonlyArray<{
    readonly content: string;
    readonly document_id: string;
    readonly metadata?: Record<string, unknown>;
  }>;
  readonly group: string;
  readonly uuid: string;
  readonly id: string;
  readonly body: string;
  readonly at: string;
  readonly scope?: MemoryScope;
  readonly source_label?: string;
}

/**
 * Hindsight and Graphiti as the memory services behave: each keeps what a save says without its
 * scope header (Hindsight in metadata, Graphiti on the episode), and a forget marks it no longer true.
 */
function memoryServices() {
  const hindsight: HindsightFact[] = [];
  const graphiti: GraphitiFact[] = [];
  let ids = 0;
  let graphitiSearchDown = false;
  const episodeWaiters: { readonly count: number; readonly resolve: () => void }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = (request.method === "GET" ? {} : await request.json()) as RequestBody;
    if (url.origin === hindsightUrl.origin) {
      const inBank = decodeURIComponent(url.pathname.split("/")[4] ?? "");
      if (url.pathname.endsWith("/memories/recall")) {
        return Response.json({
          results: hindsight.filter((fact) => fact.bank === inBank && !fact.invalidated),
        });
      }
      if (request.method === "PATCH") {
        const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        for (const fact of hindsight) if (fact.id === id) fact.invalidated = true;
        return Response.json({});
      }
      if (url.pathname.endsWith("/memories")) {
        const [item] = body.items;
        if (item === undefined) throw new Error("A retain sends one item.");
        hindsight.push({
          bank: inBank,
          id: `h-${++ids}`,
          text: parseScopedMemory(item.content).body,
          metadata: item.metadata ?? {},
          document_id: item.document_id,
          mentioned_at: SAVED_AT,
          invalidated: false,
        });
        return Response.json({ success: true, bank_id: inBank, items_count: 1, async: false });
      }
    }
    if (url.origin === graphitiUrl.origin) {
      if (url.pathname === "/v1/search") {
        if (graphitiSearchDown) return new Response(null, { status: 503 });
        return Response.json({ facts: graphiti.filter((fact) => fact.group === body.group) });
      }
      if (url.pathname === "/v1/facts/end") {
        for (const fact of graphiti) if (fact.uuid === body.uuid) fact.invalid_at = FORGOTTEN_AT;
        return Response.json({ ended: true });
      }
      if (url.pathname === "/v1/episodes") {
        graphiti.push({
          group: body.group,
          uuid: `g-${++ids}`,
          fact: parseScopedMemory(
            body.body.replace(/^A Nuko bot shared this with every bot: /u, ""),
          ).body,
          valid_at: body.at,
          invalid_at: null,
          created_at: body.at,
          episodes: [body.id],
          ...(body.scope === undefined ? {} : { scopes: [body.scope] }),
          ...(body.source_label === undefined ? {} : { sources: [body.source_label] }),
        });
        for (const waiter of episodeWaiters.filter(({ count }) => graphiti.length >= count)) {
          waiter.resolve();
        }
        return Response.json({ added: true });
      }
    }
    throw new Error(`Unexpected memory request ${request.method} ${request.url}`);
  };
  /** Settles once Graphiti holds `count` saved episodes. */
  const episodesSaved = (count: number) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) =>
          graphiti.length >= count ? resolve() : episodeWaiters.push({ count, resolve }),
        ),
    );
  return {
    fetch,
    hindsight,
    graphiti,
    episodesSaved,
    setGraphitiSearchDown: (down: boolean) => {
      graphitiSearchDown = down;
    },
  };
}

const SAVED_AT = "2026-12-10T00:29:00.000Z";
const FORGOTTEN_AT = "2026-12-10T02:29:00.000Z";

const withServices = <A, E>(
  test: (services: ReturnType<typeof memoryServices>) => Effect.Effect<A, E>,
) =>
  Effect.suspend(() => {
    const services = memoryServices();
    return TestClock.setTime(Date.parse(SAVED_AT)).pipe(
      Effect.andThen(test(services)),
      Effect.provideService(FetchHttpClient.Fetch, services.fetch),
    );
  });

const rule = "The fixture lab must never use vendor outputs as training data.";
const scope = { service: "VendorAPI", purpose: "fixture lab training data" };
const scoped = formatMemoryWithScope(rule, { scope, source: "Terms page read Dec 9" });

const query = "vendor outputs training data";
const makeMemory = (only?: "hindsight" | "graphiti") =>
  BotMemory.make(
    only === undefined ? settings : { [only]: settings[only] },
    () => Effect.succeed(bot),
    { background: (write) => write },
  );

it.effect.each([
  { label: "Hindsight's line with its scope header", recalledFrom: "hindsight", withHeader: true },
  { label: "Hindsight's line without it", recalledFrom: "hindsight", withHeader: false },
  {
    label: "Graphiti's dated line with its scope header",
    recalledFrom: "graphiti",
    withHeader: true,
  },
  { label: "Graphiti's dated line without it", recalledFrom: "graphiti", withHeader: false },
] as const)(
  "forgets a scoped line quoted as recall returned it: $label",
  ({ recalledFrom, withHeader }) =>
    withServices((services) =>
      Effect.gen(function* () {
        const memory = makeMemory();
        yield* memory.remember(botId, scoped);
        yield* services.episodesSaved(1);

        // Recall shows one line per fact; this is the copy one engine holds, as the Bot reads it.
        const [line, ...others] = (yield* makeMemory(recalledFrom).recall(botId, query)).matches;
        expect(others).toEqual([]);
        expect(line?.text).toMatch(
          /^\[Scope: service=VendorAPI; purpose=fixture lab training data/u,
        );
        if (recalledFrom === "graphiti") expect(line?.text).toMatch(/\(true since [^)]+\)$/u);

        // What a Bot passes: the recalled line, decorations and all, with or without its header.
        const recalledText =
          recalledFrom === "hindsight" ? `${line!.text} | When: 2026-12-10` : line!.text;
        const quote = withHeader ? recalledText : parseScopedMemory(recalledText).body;
        // As `t3_bot_forget` calls it.
        const receipt = yield* memory.forget(botId, quote, "Alex retired this rule.", {
          ownOnly: true,
          quoteMayOmitScope: true,
        });
        const named = withHeader ? rule : formatMemoryWithScope(rule, { scope });
        expect(receipt).toEqual({
          forgotten: [
            { engine: "hindsight", memory: "own", text: named },
            { engine: "graphiti", memory: "own", text: named },
          ],
          unavailable: [],
        });
        expect(listActiveControlRules(botId).map((saved) => saved.scope)).toContainEqual(scope);

        yield* TestClock.setTime(Date.parse(FORGOTTEN_AT) + 60_000);
        const current = yield* memory.recall(botId, query, undefined, { includeStale: false });
        expect(current.matches).toEqual([]);
        const all = yield* memory.recall(botId, query);
        expect(all.matches.filter(({ stale }) => stale === undefined)).toEqual([]);
      }),
    ),
);

it.effect(
  "asks for the scope header when own and shared memory hold the line under two scopes",
  () =>
    withServices((services) =>
      Effect.gen(function* () {
        const memory = makeMemory();
        yield* memory.remember(botId, scoped);
        yield* memory.share(
          botId,
          formatMemoryWithScope(rule, { scope: { service: "OtherAPI" }, source: "Terms page" }),
        );
        yield* services.episodesSaved(2);

        const receipt = yield* memory.forget(botId, rule, "Alex retired this rule.", {
          quoteMayOmitScope: true,
        });
        expect(receipt).toEqual({
          forgotten: [],
          unavailable: [
            "Memory holds this line under more than one scope; quote it with its [Scope: …] prefix, as recall shows it.",
          ],
        });
        expect(services.hindsight.every(({ invalidated }) => !invalidated)).toBe(true);
        expect(services.graphiti.every(({ invalid_at }) => invalid_at === null)).toBe(true);
      }),
    ),
);

it.effect("forgets nothing for a quote without its scope header when an engine cannot search", () =>
  withServices((services) =>
    Effect.gen(function* () {
      const memory = makeMemory();
      yield* memory.remember(botId, scoped);
      yield* services.episodesSaved(1);
      services.setGraphitiSearchDown(true);

      const receipt = yield* memory.forget(botId, rule, "Alex retired this rule.", {
        ownOnly: true,
        quoteMayOmitScope: true,
      });
      expect(receipt).toEqual({
        forgotten: [],
        unavailable: [
          "Memory could not check every copy of this line, so it forgot nothing; quote it with its [Scope: …] prefix, as recall shows it, or try again.",
        ],
      });
      expect(services.hindsight.every(({ invalidated }) => !invalidated)).toBe(true);
    }),
  ),
);

it.effect("forgets the current scoped line, not an expired unscoped copy that says the same", () =>
  withServices((services) =>
    Effect.gen(function* () {
      const memory = makeMemory();
      yield* memory.remember(botId, rule, undefined, "2026-12-08");
      yield* memory.remember(botId, scoped);
      yield* services.episodesSaved(2);

      const receipt = yield* memory.forget(botId, rule, "Alex retired this rule.", {
        ownOnly: true,
        quoteMayOmitScope: true,
      });
      expect(receipt).toEqual({
        forgotten: [
          { engine: "hindsight", memory: "own", text: formatMemoryWithScope(rule, { scope }) },
          { engine: "graphiti", memory: "own", text: formatMemoryWithScope(rule, { scope }) },
        ],
        unavailable: [],
      });
    }),
  ),
);

it.effect("keeps a Graphiti fact's own | When: text when its dated line is quoted", () =>
  withServices((services) =>
    Effect.gen(function* () {
      const memory = makeMemory("graphiti");
      const timed = "Send the vendor invoice | When: after billing closes.";
      const plain = "Send the vendor invoice.";
      yield* memory.remember(botId, formatMemoryWithScope(timed, { scope }));
      yield* memory.remember(botId, formatMemoryWithScope(plain, { scope }));
      yield* services.episodesSaved(2);
      const line = (yield* memory.recall(botId, "vendor invoice")).matches.find(({ text }) =>
        text.includes("billing closes"),
      );
      expect(line?.text).toMatch(/\| When: after billing closes\. \(true since [^)]+\)$/u);

      const receipt = yield* memory.forget(botId, line!.text, "Billing moved.", {
        ownOnly: true,
        quoteMayOmitScope: true,
      });
      expect(receipt).toEqual({
        forgotten: [{ engine: "graphiti", memory: "own", text: timed }],
        unavailable: [],
      });
    }),
  ),
);

it.effect("does not let a quote of an expired line reach a current scoped copy", () =>
  withServices((services) =>
    Effect.gen(function* () {
      // Saves with an end date are named by the time; this one must not reuse another test's.
      yield* TestClock.adjust("1 second");
      const memory = makeMemory();
      yield* memory.remember(botId, rule, undefined, "2026-12-08");
      yield* memory.remember(botId, scoped);
      yield* services.episodesSaved(2);

      const receipt = yield* memory.forget(
        botId,
        `${rule} (until 2026-12-08)`,
        "Alex retired this rule.",
        { ownOnly: true, quoteMayOmitScope: true },
      );
      expect(receipt.unavailable).toEqual([]);
      // Only the expired, unscoped copies; the current scoped ones stay.
      expect(
        services.hindsight.find(({ metadata }) => metadata.nuko_scope_service)?.invalidated,
      ).toBe(false);
      expect(services.graphiti.find(({ scopes }) => scopes !== undefined)?.invalid_at).toBeNull();
    }),
  ),
);

it.effect.each([
  { label: "a closed range infers no scope", until: "2026-12-10 00:00 UTC", reachesScoped: false },
  { label: "an open range still does", until: "2026-12-11", reachesScoped: true },
])("quotes Graphiti's 'true from … until …' line: $label", ({ until, reachesScoped }) =>
  withServices((services) =>
    Effect.gen(function* () {
      const memory = makeMemory();
      yield* memory.remember(botId, scoped);
      yield* services.episodesSaved(1);

      const receipt = yield* memory.forget(
        botId,
        `${rule} (true from 2026-12-01 until ${until})`,
        "Alex retired this rule.",
        { ownOnly: true, quoteMayOmitScope: true },
      );
      expect(receipt.forgotten.length > 0).toBe(reachesScoped);
    }),
  ),
);
