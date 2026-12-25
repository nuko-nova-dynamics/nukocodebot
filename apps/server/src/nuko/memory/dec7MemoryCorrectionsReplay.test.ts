// oxlint-disable effecttsgo/node-builtin-import -- Uses loopback HTTP fixtures and temp dirs for replay tests.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../../config.ts";
import { setSettingsMachineNames } from "../machineNames.ts";
import {
  nukoReadServiceAccountsNote,
  nukoSearchServiceAccountsNote,
  nukoWriteServiceAccountsNote,
  parseServiceAccountMappings,
  resetServiceAccountMappingsCacheForTest,
  SERVICE_ACCOUNTS_DEFAULT_SUMMARY,
  SERVICE_ACCOUNTS_DEFAULT_TITLE,
  SERVICE_ACCOUNTS_NOTE_SLUG,
} from "../serviceAccounts.ts";
import * as BotMemory from "./BotMemory.ts";
import { resetMemoryControlStoreForTest } from "./controlRules.ts";
import { parseMemoryCorrection, saveOwnerCorrection } from "./corrections.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { retireInBank } from "./hindsight.ts";
import { supportsObservationSummary } from "./hygiene.ts";
import { resetMemoryProvenanceForTest } from "./provenance.ts";
import { resetRetiredObservationsForTest } from "./retiredObservations.ts";
import { evaluateMemoryScope, formatMemoryWithScope, parseScopedMemory } from "./scope.ts";
import { appendRecall, makeTurnMemory, nukoPrepareTurnPrompt } from "./turnMemory.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { swapBotDecidesOffTheRecord } from "./offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

beforeEach(() => swapNukoOwner(TEST_OWNER));

const churchBotId = ThreadId.make("bot-church-dec7");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };
const inline = (write: Effect.Effect<void>) => write;

const ownerMsg = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

// An install shaped like the one these corrections came from: its machine names and the
// service-accounts note the legacy migration writes, with fixture names.
const KNOWN_MACHINES = [
  "laptop",
  "build-box",
  "model-box",
  "home-server",
  "spare-box",
  "old laptop",
];
const SERVICE_ACCOUNTS_BODY = `# Service Accounts and Browsers

Check this shared list before any browser or desktop work, and update it with \`t3_bot_note_write\` (\`slug: "${SERVICE_ACCOUNTS_NOTE_SLUG}"\`) when Alex corrects a mapping. Keep one row per service/account with columns: Service | Account | Machine | Browser / Profile | Notes. Never store secrets or credentials here.

| Service | Account | Machine | Browser / Profile | Notes |
| --- | --- | --- | --- | --- |
| Clerk | Example Studio (EXS) | laptop | Ardia | EC app (Example Church); ops@ Chrome is not signed in to dashboard.clerk.com (Alex, Dec 7, 2026). |
| Google, YouTube, Gmail | ops@example.com | laptop | ops@ Chrome profile | Match by extensionInstanceId and its ops@ Gmail tab; never select by a bare browser ID. |
`;
const seedOwnerInstall = () => {
  setSettingsMachineNames(KNOWN_MACHINES);
  resetServiceAccountMappingsCacheForTest(SERVICE_ACCOUNTS_BODY);
};
seedOwnerInstall();

afterEach(() => {
  resetMemoryControlStoreForTest();
  resetMemoryProvenanceForTest();
  resetRetiredObservationsForTest();
  seedOwnerInstall();
});

async function startHindsightObservationServer(initial: {
  readonly results: Array<{
    readonly id: string;
    readonly text: string;
    readonly type?: "world" | "experience" | "observation";
    readonly mentioned_at?: string | undefined;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  }>;
  readonly sources: Readonly<
    Record<
      string,
      ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      }>
    >
  >;
  readonly omitDetailSourceMetadata?: boolean | undefined;
}) {
  const results: Array<{
    readonly id: string;
    readonly text: string;
    readonly type?: "world" | "experience" | "observation";
    readonly mentioned_at?: string | undefined;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  }> = [...initial.results];
  const invalidated: string[] = [];
  const retained: string[] = [];
  const retainedItems: Array<{
    readonly content: string;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  }> = [];
  const server = NodeHttp.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw === "" ? undefined : (JSON.parse(raw) as Record<string, unknown>);
    const url = request.url ?? "";
    response.setHeader("content-type", "application/json");

    if (url.endsWith("/recall")) {
      const sourceFactsMap: Record<
        string,
        {
          readonly id: string;
          readonly text: string;
          readonly metadata?: Readonly<Record<string, unknown>> | undefined;
        }
      > = {};
      const active = results
        .filter((entry) => {
          if (invalidated.includes(entry.id)) return false;
          if (entry.type === "observation") {
            const srcs = initial.sources[entry.id] ?? [];
            if (srcs.length > 0 && srcs.every((s) => invalidated.includes(s.id))) return false;
          }
          return true;
        })
        .map((entry) => {
          if (entry.type !== "observation") return entry;
          const srcs = (initial.sources[entry.id] ?? []).filter((s) => !invalidated.includes(s.id));
          for (const src of srcs) sourceFactsMap[src.id] = src;
          return { ...entry, source_fact_ids: srcs.map((s) => s.id) };
        });
      response.end(JSON.stringify({ results: active, source_facts: sourceFactsMap }));
      return;
    }
    if (request.method === "GET") {
      const id = decodeURIComponent(url.split("/").at(-1) ?? "");
      const detailSources = (initial.sources[id] ?? []).map((src) =>
        initial.omitDetailSourceMetadata ? { id: src.id, text: src.text } : src,
      );
      response.end(JSON.stringify({ source_memories: detailSources }));
      return;
    }
    if (request.method === "PATCH") {
      const id = decodeURIComponent(url.split("/").at(-1) ?? "");
      invalidated.push(id);
      response.end(JSON.stringify({ state: "invalidated" }));
      return;
    }
    if (url.endsWith("/memories") && request.method === "POST") {
      const items =
        (body?.items as
          | Array<{ content?: string; metadata?: Readonly<Record<string, unknown>> }>
          | undefined) ?? [];
      for (const item of items) {
        if (typeof item.content === "string") {
          retained.push(item.content);
          retainedItems.push({ content: item.content, metadata: item.metadata });
          results.push({
            id: `retained-${retained.length}`,
            text: item.content,
            type: "world",
            metadata: item.metadata,
          });
        }
      }
      const bank = decodeURIComponent(url.split("/")[4] ?? "church");
      response.end(JSON.stringify({ success: true, bank_id: bank, items_count: 1, async: false }));
      return;
    }
    response.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP server.");
  const config = {
    url: new URL(`http://127.0.0.1:${address.port}`),
    key: Redacted.make("test-key"),
    bots: new Map([[churchBotId, { own: "church" }]]),
    reservedBanks: new Set(["church"]),
    validBanks: true,
  };
  return {
    config,
    invalidated,
    retained,
    retainedItems,
    results,
    [Symbol.asyncDispose]: () => {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    },
  };
}

describe("Dec 7 memory scope, correction feedback, and service-account map", () => {
  it.live(
    "Dec 7 replay: scoped ops@ rule is excluded/flagged not applicable on a Clerk task while the shared map points to Ardia",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${churchBotId}`;
        const opsRule = formatMemoryWithScope(
          "Run cua.getState() and select the ops@ Chrome profile by matching its extensionInstanceId and ops@ Gmail tab. Never select it by a bare browser ID.",
          {
            scope: {
              service: "Google, YouTube, Gmail",
              account: "ops@example.com",
              machine: "laptop",
              purpose: "Google, YouTube, and Gmail browser tasks",
            },
            source: "Alex, Dec 7, 2026",
          },
        );
        const clerkRule = formatMemoryWithScope(
          "The EC Clerk app is in the Example Studio (EXS) account; open dashboard.clerk.com in Ardia.",
          {
            scope: {
              service: "Clerk",
              account: "Example Studio (EXS)",
              machine: "laptop",
              purpose: "Clerk dashboard and SMS logs",
            },
            source: "Alex, Dec 7, 2026",
          },
        );

        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(group, [
          {
            uuid: "edge-ops-scoped",
            fact: opsRule,
            valid_at: "2026-12-07T04:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T04:00:00+00:00",
          },
          {
            uuid: "edge-clerk-scoped",
            fact: clerkRule,
            valid_at: "2026-12-07T04:30:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T04:30:00+00:00",
          },
        ]);

        const memory = BotMemory.make(
          { graphiti: graphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );
        const turnMemory = makeTurnMemory({ graphiti: graphiti.config }, { background: inline });

        // 1. Pre-turn recall for a Clerk browser task on the laptop omits the Google/YouTube ops@ rule.
        const clerkPrompt = yield* turnMemory(
          churchBotId,
          ownerMsg("m-clerk", "Check Clerk SMS delivery log in the browser on the laptop for EC."),
          [],
          "Prompt",
        );
        expect(clerkPrompt).toContain("Ardia");
        expect(clerkPrompt).toContain("Scope: service=Clerk");
        expect(clerkPrompt).not.toContain("ops@ Chrome profile");

        // 2. Explicit recall marks the ops@ rule as applicable: false with its scope/source visible,
        //    and ranks the applicable Clerk rule ahead of it.
        const explicitClerk = yield* memory.recall(
          churchBotId,
          "Clerk browser profile on the laptop",
        );
        expect(explicitClerk.matches[0]?.scope?.service).toBe("Clerk");
        expect(explicitClerk.matches[0]?.applicable).toBeUndefined();
        const opsMatch = explicitClerk.matches.find((m) => m.text.includes("ops@ Chrome profile"));
        expect(opsMatch).toBeDefined();
        expect(opsMatch?.applicable).toBe(false);
        expect(opsMatch?.scope).toEqual({
          service: "Google, YouTube, Gmail",
          account: "ops@example.com",
          machine: "laptop",
          purpose: "Google, YouTube, and Gmail browser tasks",
        });
        expect(opsMatch?.source).toBe("Alex, Dec 7, 2026");

        // 3. A YouTube browser task on the laptop recalls the ops@ rule as applicable with its scope visible.
        const youtubePrompt = yield* turnMemory(
          churchBotId,
          ownerMsg("m-yt", "Open YouTube Studio in the browser on the laptop."),
          [],
          "Prompt",
        );
        expect(youtubePrompt).toContain("ops@ Chrome profile");
        expect(youtubePrompt).toContain("Scope: service=Google, YouTube, Gmail");
        expect(youtubePrompt).not.toContain("dashboard.clerk.com");

        // 4. A generic browser query with no service named shows both lines WITH their scopes so the Bot can judge.
        const genericPrompt = yield* turnMemory(
          churchBotId,
          ownerMsg("m-gen", "Check browser tabs on the laptop."),
          [],
          "Prompt",
        );
        expect(genericPrompt).toContain("Scope: service=Google, YouTube, Gmail");
        expect(genericPrompt).toContain("Scope: service=Clerk");

        // 5. The seeded shared service-accounts note points Clerk -> EXS -> laptop -> Ardia
        //    and Google/YouTube/Gmail -> ops@example.com -> laptop -> ops@ Chrome profile.
        const mappings = parseServiceAccountMappings(SERVICE_ACCOUNTS_BODY);
        const clerkRow = mappings.find((row) => row.services.includes("Clerk"));
        expect(clerkRow).toMatchObject({
          account: "Example Studio (EXS)",
          machine: "laptop",
          browser: "Ardia",
        });
        const googleRow = mappings.find((row) => row.services.includes("YouTube"));
        expect(googleRow).toMatchObject({
          account: "ops@example.com",
          machine: "laptop",
          browser: "ops@ Chrome profile",
        });
      }),
  );

  it.live(
    "the owner's Dec 7 correction reaches later Clerk turns in the owner's words, stays out of Gmail turns, and ends no memory",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${churchBotId}`;
        const blanketGraphitiFact =
          "Run cua.getState() before browser actions and select the ops@ Chrome profile using its extensionInstanceId and ops@ Gmail tab.";
        const hindsightSummary =
          "On the laptop, select the ops@ Chrome profile by matching both its extensionInstanceId and its ops@ Gmail tab to avoid controlling the wrong profile.";
        const hindsightVerboseSource =
          "Before any browser action on the laptop, run cua.getState() and select the ops@ Chrome profile by matching both its extensionInstanceId (bfd8a8a9-6cc5-437c-816f-815593efad77 as of December 6, 2026) and its ops@ Gmail tab. Never select it by browser ID or put a bare browser ID in a worker brief.";
        const unrelatedSource = "The laptop runs macOS 15 with Chrome and Ardia installed.";

        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(group, [
          {
            uuid: "edge-blanket-ops",
            fact: blanketGraphitiFact,
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);

        const hindsight = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-ops-summary",
                  text: hindsightSummary,
                  type: "observation",
                },
              ],
              sources: {
                "obs-ops-summary": [
                  { id: "src-ops-verbose", text: hindsightVerboseSource },
                  { id: "src-unrelated", text: unrelatedSource },
                ],
              },
            }),
          ),
        );

        const settings = { graphiti: graphiti.config, hindsight: hindsight.config };
        const memory = BotMemory.make(settings, () => Effect.succeed(botConfig), {
          background: inline,
        });
        const turnMemory = makeTurnMemory(settings, { background: inline });

        // Turn 1: Before Alex's correction, a Clerk browser turn recalls the unscoped blanket rule.
        const turn1 = yield* turnMemory(
          churchBotId,
          ownerMsg("dec7-1", "Check Clerk SMS log in browser on the laptop."),
          [],
          "Prompt",
        );
        expect(turn1).toContain("ops@ Chrome profile");

        // Turn 2: Alex sends his real Dec 7 question-card correction.
        const ownerCorrection =
          "> I can't see yet whether Clerk's text reached you. Its delivery log is only in Clerk's dashboard, the ops@ Chrome profile isn't signed in to dashboard.clerk.com, and the Clerk connector lacks log access.\n\nwhy ops ? i think we are still in exs clerk kaccount use ardia";

        // The Bot sees the wrong lines beside the correction, so it can forget them.
        const turn2Prompt = yield* turnMemory(
          churchBotId,
          ownerMsg("dec7-2", ownerCorrection),
          [],
          "Prompt",
        );
        expect(turn2Prompt).toContain("ops@ Chrome profile");

        yield* saveOwnerCorrection({
          botThreadId: churchBotId,
          messageText: ownerCorrection,
          messageId: "dec7-2",
          memory,
        });

        expect(graphiti.ends).toEqual([]);
        expect(hindsight.invalidated).toEqual([]);
        const clerkTurn = yield* turnMemory(
          churchBotId,
          ownerMsg("dec7-3", "Check Clerk SMS log in browser on the laptop."),
          [],
          "Prompt",
        );
        expect(clerkTurn).toContain("[Scope: service=Clerk; account=EXS | Source: Alex]");
        expect(clerkTurn).toContain("use ardia");
        const gmailTurn = yield* turnMemory(
          churchBotId,
          ownerMsg("dec7-4", "Check Gmail in browser on the laptop."),
          [],
          "Prompt",
        );
        expect(gmailTurn).not.toContain("use ardia");
      }),
  );

  it.live("credits a saved correction to the owner by name, as written", () =>
    Effect.gen(function* () {
      const restore = swapNukoOwner({ name: "alex", pronouns: "they" });
      try {
        const graphiti = yield* graphitiFixture;
        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(`nuko-bot-${churchBotId}`, []);
        const memory = BotMemory.make(
          { graphiti: graphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );

        yield* saveOwnerCorrection({
          botThreadId: churchBotId,
          messageText:
            "ops@ Chrome is only for Google, YouTube and Gmail on the laptop; for Clerk use Ardia.",
          messageId: "narrow-alex",
          memory,
        });

        expect(graphiti.episodes.map(({ body }) => body)).toEqual([
          "[Scope: service=Clerk; machine=laptop | Source: alex] ops@ Chrome is only for Google, YouTube and Gmail on the laptop; for Clerk use Ardia.",
        ]);
      } finally {
        restore();
      }
    }),
  );

  it.live(
    "Hindsight forget handles split multi-source observation summaries and trailing | When: annotations while protecting unrelated facts",
    () =>
      Effect.gen(function* () {
        const summary =
          "On the laptop, select the ops@ Chrome profile by matching both its extensionInstanceId and its ops@ Gmail tab to avoid controlling the wrong profile.";
        const sourceA =
          "On the laptop, select the ops@ Chrome profile by matching its extensionInstanceId.";
        const sourceB =
          "Match the ops@ Gmail tab on the laptop to avoid controlling the wrong profile.";
        const unrelated = "Alex asked to check the church newsletter on Sunday.";

        const hindsight = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [{ id: "obs-split", text: summary, type: "observation" }],
              sources: {
                "obs-split": [
                  { id: "src-a", text: sourceA },
                  { id: "src-b", text: sourceB },
                  { id: "src-unrelated", text: unrelated },
                ],
              },
            }),
          ),
        );

        // Quoting the summary with a trailing `| When: ... | Where: …` suffix still retires both supporting sources.
        const quotedWithMeta = `${summary} | When: December 6, 2026. | Where: laptop`;
        const retired = yield* retireInBank(
          hindsight.config,
          "church",
          quotedWithMeta,
          "Too broad; replaced by per-service rule.",
        );
        expect(retired.retired).toEqual([summary]);
        expect(retired.failures).toEqual([]);
        expect(hindsight.invalidated.toSorted()).toEqual(["src-a", "src-b"]);
        expect(hindsight.invalidated).not.toContain("src-unrelated");

        // Guard: an observation whose source fact says something genuinely different is NOT retired.
        expect(
          supportsObservationSummary(
            "Alex asked to delete staging.",
            "Deletion of the staging cluster is running.",
          ),
        ).toBe(false);
      }),
  );

  it("does not trigger false corrections on ordinary questions, hypotheticals, or secrets", () => {
    expect(parseMemoryCorrection("Can we use Ardia for Clerk?")).toBeNull();
    expect(parseMemoryCorrection("What if we switched from Fly.io to Railway later?")).toBeNull();
    expect(parseMemoryCorrection("Check Clerk SMS logs on the laptop.")).toBeNull();
    expect(parseMemoryCorrection("why ops? use sk-ant-api03-secretvalue1234567890")).toBeNull();
    expect(evaluateMemoryScope("Always answer concisely.", "Check Clerk SMS log").status).toBe(
      "unscoped",
    );
    expect(
      parseScopedMemory("[Scope: service=Clerk; account=EXS | Source: Alex] Use Ardia."),
    ).toEqual({
      scope: { service: "Clerk", account: "EXS" },
      source: "Alex",
      body: "Use Ardia.",
      hasStructuredHeader: true,
    });
  });

  it.effect(
    "shared service-accounts note persists across Bots, rejects secrets, and updates live scope detection",
    () =>
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-svc-accounts-"));
        try {
          const testLayer = ServerConfig.layerTest(tmpDir, tmpDir).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          // The install has the note the legacy owner migration writes.
          yield* nukoWriteServiceAccountsNote({
            title: SERVICE_ACCOUNTS_DEFAULT_TITLE,
            summary: SERVICE_ACCOUNTS_DEFAULT_SUMMARY,
            body: SERVICE_ACCOUNTS_BODY,
          }).pipe(Effect.provide(testLayer));
          const initial = yield* nukoReadServiceAccountsNote().pipe(Effect.provide(testLayer));
          expect(initial.slug).toBe(SERVICE_ACCOUNTS_NOTE_SLUG);
          expect(initial.body).toContain("Clerk");
          expect(initial.body).toContain("Ardia");
          expect(initial.body).toContain("ops@example.com");

          // Updating the shared map adds a new mapping visible to every Bot and to scope evaluation.
          const updatedBody = `${initial.body.trimEnd()}\n| PostHog | EC | laptop | Ardia | Analytics dashboard |\n`;
          yield* nukoWriteServiceAccountsNote({
            title: initial.title,
            summary: initial.summary,
            body: updatedBody,
          }).pipe(Effect.provide(testLayer));

          const reread = yield* nukoReadServiceAccountsNote().pipe(Effect.provide(testLayer));
          expect(reread.body).toContain("PostHog");
          const searchHit = yield* nukoSearchServiceAccountsNote("PostHog").pipe(
            Effect.provide(testLayer),
          );
          expect(searchHit?.slug).toBe(SERVICE_ACCOUNTS_NOTE_SLUG);
          expect(searchHit?.excerpt).toContain("PostHog");

          // Secrets are refused.
          const secretRejected = yield* Effect.flip(
            nukoWriteServiceAccountsNote({
              title: initial.title,
              summary: initial.summary,
              body: "Clerk token sk-ant-api03-secretvalue1234567890",
            }).pipe(Effect.provide(testLayer)),
          );
          expect(secretRejected).toContain("secrets");
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "nukoPrepareTurnPrompt saves a correction once the turn is accepted, not on a dropped turn, and ends no memory",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${churchBotId}`;
        const blanket =
          "Run cua.getState() before browser actions and select the ops@ Chrome profile.";
        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(group, [
          {
            uuid: "edge-turn-blanket",
            fact: blanket,
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);

        const memoryLayer = Layer.succeed(
          BotMemory.BotMemory,
          BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(botConfig), {
            background: inline,
          }),
        );
        const thread = {
          id: churchBotId,
          lineage: { rootThreadId: churchBotId, parentThreadId: null, relationshipToParent: null },
          botConfig,
        } as const;
        const msg = ownerMsg("turn-corr-1", "why ops? Clerk uses Ardia");

        const prepared = yield* nukoPrepareTurnPrompt(thread, false, msg, [], msg.text).pipe(
          Effect.provide(memoryLayer),
        );

        // Before onTurnAccepted runs, nothing is saved yet.
        expect(graphiti.episodes).toHaveLength(0);

        yield* prepared.onTurnAccepted.pipe(Effect.provide(memoryLayer));
        expect(graphiti.ends).toEqual([]);
        expect(
          graphiti.episodes.some(
            (ep) => ep.body.includes("service=Clerk") && ep.body.includes("Ardia"),
          ),
        ).toBe(true);
      }),
  );

  it.live(
    "S1: recovers scope and source from Hindsight metadata and Graphiti episode scopes even when recalled text is paraphrased",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${churchBotId}`;
        graphiti.facts.set("nuko-shared", []);

        const scopedText = formatMemoryWithScope(
          "Select the ops@ Chrome profile by matching its extensionInstanceId.",
          {
            scope: {
              service: "Google, YouTube, Gmail",
              account: "ops@example.com",
              machine: "laptop",
            },
            source: "Alex",
          },
        );

        const hindsight = yield* Effect.acquireDisposable(
          Effect.promise(() => startHindsightObservationServer({ results: [], sources: {} })),
        );
        const memory = BotMemory.make(
          { graphiti: graphiti.config, hindsight: hindsight.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );

        // Save via memory.remember (persists scope/source to Graphiti episode payload + Hindsight metadata).
        yield* memory.remember(churchBotId, scopedText);
        expect(graphiti.episodes[0]?.scope).toEqual({
          service: "Google, YouTube, Gmail",
          account: "ops@example.com",
          machine: "laptop",
        });
        expect(graphiti.episodes[0]?.source_label).toBe("Alex");
        expect(hindsight.retainedItems[0]?.metadata).toMatchObject({
          nuko_scope_service: "Google, YouTube, Gmail",
          nuko_scope_account: "ops@example.com",
          nuko_scope_machine: "laptop",
          nuko_source: "Alex",
        });

        // Simulate BOTH Hindsight and Graphiti returning paraphrased text that DROPPED `[Scope: ...]`,
        // carrying scope/source only via engine metadata / episode records.
        hindsight.results.splice(0, hindsight.results.length, {
          id: "hs-paraphrased",
          text: "Use the ops@ Chrome profile on the laptop.",
          type: "world",
          metadata: hindsight.retainedItems[0]?.metadata,
        });
        graphiti.facts.set(group, [
          {
            uuid: "edge-paraphrased",
            fact: "Use the ops@ Chrome profile on the laptop.",
            valid_at: "2026-12-07T04:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T04:00:00+00:00",
            episodes: ["ep-1"],
            scopes: [
              {
                service: "Google, YouTube, Gmail",
                account: "ops@example.com",
                machine: "laptop",
              },
            ],
            sources: ["Alex"],
          },
        ]);

        const turnMemory = makeTurnMemory(
          { graphiti: graphiti.config, hindsight: hindsight.config },
          { background: inline },
        );
        const clerkPrompt = yield* turnMemory(
          churchBotId,
          ownerMsg("para-clerk", "Check Clerk SMS log in browser on laptop."),
          [],
          "Prompt",
        );
        expect(clerkPrompt).not.toContain("ops@ Chrome profile");

        const explicitClerk = yield* memory.recall(churchBotId, "Clerk browser on laptop");
        expect(explicitClerk.matches.length).toBeGreaterThan(0);
        for (const hit of explicitClerk.matches) {
          expect(hit.applicable).toBe(false);
          expect(hit.scope?.service).toBe("Google, YouTube, Gmail");
          expect(hit.source).toBe("Alex");
          expect(hit.text).toContain("Scope: service=Google, YouTube, Gmail");
        }
      }),
  );

  it("S4/S5/S6: preserves observation sources, account/purpose precision, and affirmative durability", () => {
    // S4: Retiring a Clerk observation must NOT invalidate a Gmail source with otherwise identical wording.
    expect(
      supportsObservationSummary(
        "On the laptop, use the ops@ Chrome profile for Gmail dashboard tasks.",
        "On the laptop, use the ops@ Chrome profile for Clerk dashboard tasks.",
      ),
    ).toBe(false);

    // S5: Complete emails must match exactly (`ops@other.example.com` != `ops@example.com`), bare handles match prefix, and purpose mismatch flags out_of_scope.
    const opsRule =
      "[Scope: service=Gmail; account=ops@example.com; machine=laptop] Use ops@ Chrome.";
    expect(evaluateMemoryScope(opsRule, "Check Gmail for ops@other.example.com").status).toBe(
      "out_of_scope",
    );
    expect(evaluateMemoryScope(opsRule, "Check Gmail for ops@").status).toBe("in_scope");
    const smsRule = "[Scope: service=Clerk; purpose=SMS delivery] Check ~/sms-logs in Ardia.";
    expect(evaluateMemoryScope(smsRule, "Check Clerk billing and invoices").status).toBe(
      "out_of_scope",
    );
    expect(evaluateMemoryScope(smsRule, "Check Clerk SMS delivery code").status).toBe("in_scope");

    // S6: Questions and one-off overrides must NOT mutate memory.
    expect(parseMemoryCorrection("Should we use Ardia instead of ops@?")).toBeNull();
    expect(parseMemoryCorrection("Use Ardia instead of ops@ for this one check.")).toBeNull();
  });

  it.live(
    "Round 2 regressions (S1, S3-S6, S10): multi-machine consensus scope, retire-only scope, metadata source isolation, named account mismatch, 'For now' guard, and unscoped-vs-scoped retirement isolation",
    () =>
      Effect.gen(function* () {
        // S1: Hindsight summary from two Gmail facts on different machines keeps `service: Gmail`.
        const hsMulti = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-gmail-multi",
                  text: "Use the ops@ Chrome profile for browser actions.",
                  type: "observation",
                },
                {
                  id: "fact-gmail-meta",
                  text: "Use the ops@ Chrome profile for browser actions.",
                  type: "world",
                  metadata: { nuko_scope_service: "Gmail" },
                },
              ],
              sources: {
                "obs-gmail-multi": [
                  {
                    id: "g-laptop",
                    text: "Use the ops@ Chrome profile on laptop.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "laptop" },
                  },
                  {
                    id: "g-oldlaptop",
                    text: "Use the ops@ Chrome profile on old laptop.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "old laptop" },
                  },
                ],
              },
            }),
          ),
        );
        const turnMulti = makeTurnMemory({ hindsight: hsMulti.config }, { background: inline });
        const clerkTurn = yield* turnMulti(
          churchBotId,
          ownerMsg("r2-s1", "Check Clerk SMS log in browser."),
          [],
          "Prompt",
        );
        expect(clerkTurn).not.toContain("ops@ Chrome profile");

        // S10: Retiring an unscoped line does NOT invalidate a metadata-scoped Gmail fact with identical wording.
        const unscopedRetire = yield* retireInBank(
          hsMulti.config,
          "church",
          "Use the ops@ Chrome profile for browser actions.",
          "Retire unscoped blanket line.",
        );
        expect(unscopedRetire.retired).toEqual([]);
        expect(hsMulti.invalidated).not.toContain("fact-gmail-meta");

        // S4: Retiring a Clerk observation does NOT invalidate a Gmail source whose scope lives only in metadata.
        const hsMetaSrc = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-clerk",
                  text: "[Scope: service=Clerk] Use the ops@ Chrome profile for dashboard tasks.",
                  type: "observation",
                },
              ],
              sources: {
                "obs-clerk": [
                  {
                    id: "src-clerk",
                    text: "Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: { nuko_scope_service: "Clerk" },
                  },
                  {
                    id: "src-gmail-meta",
                    text: "Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: { nuko_scope_service: "Gmail" },
                  },
                ],
              },
            }),
          ),
        );
        yield* retireInBank(
          hsMetaSrc.config,
          "church",
          "[Scope: service=Clerk] Use the ops@ Chrome profile for dashboard tasks.",
          "Clerk uses Ardia.",
        );
        expect(hsMetaSrc.invalidated).toContain("src-clerk");
        expect(hsMetaSrc.invalidated).not.toContain("src-gmail-meta");

        // S3: Retire-only "Don't use ops@ for Clerk" keeps Clerk scope.
        expect(parseMemoryCorrection("Don't use ops@ for Clerk.")?.scope?.service).toBe("Clerk");

        // S5: Named account mismatch ("EC account" vs EXS-scoped Clerk rule) flags out_of_scope.
        const studioClerkRule =
          "[Scope: service=Clerk; account=Example Studio (EXS); machine=laptop] Open Clerk in Ardia.";
        expect(evaluateMemoryScope(studioClerkRule, "Check Clerk in the EC account").status).toBe(
          "out_of_scope",
        );
        expect(evaluateMemoryScope(studioClerkRule, "Check Clerk in the EXS account").status).toBe(
          "in_scope",
        );

        // S6: "For now, use Ardia instead of ops@" is temporary and rejected.
        expect(parseMemoryCorrection("For now, use Ardia instead of ops@.")).toBeNull();
      }),
  );

  it.live(
    "Round 3 regressions (S1, S3, S4, S5, S10, S11): source-only headers, EC correction scope, body-only observation overlap, action-verb account queries, and symmetric scoped-vs-unscoped retirement",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${churchBotId}`;

        // S1: Hindsight observation with source-only metadata still recovers Gmail scope from source_facts;
        // Graphiti fact with `[Source: Alex]` header and two Gmail episodes also injects `Scope: service=Gmail`.
        const hsSourceOnly = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-src-only",
                  text: "Use the ops@ Chrome profile for browser actions.",
                  type: "observation",
                  metadata: { nuko_source: "Alex" },
                },
                {
                  id: "fact-unscoped-blanket",
                  text: "Use the ops@ Chrome profile for browser actions.",
                  type: "world",
                },
              ],
              sources: {
                "obs-src-only": [
                  {
                    id: "hs-g1",
                    text: "Use the ops@ Chrome profile on laptop.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "laptop" },
                  },
                  {
                    id: "hs-g2",
                    text: "Use the ops@ Chrome profile on old laptop.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "old laptop" },
                  },
                ],
              },
            }),
          ),
        );
        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(group, [
          {
            uuid: "edge-source-only-header",
            fact: "[Source: Alex] Use the ops@ Chrome profile for mail actions.",
            valid_at: "2026-12-07T04:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T04:00:00+00:00",
            episodes: ["ep-a", "ep-b"],
            scopes: [
              { service: "Gmail", machine: "laptop" },
              { service: "Gmail", machine: "old laptop" },
            ],
            sources: ["Alex"],
          },
          {
            uuid: "edge-unscoped-blanket",
            fact: "Use the ops@ Chrome profile for browser actions.",
            valid_at: "2026-12-06T04:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T04:00:00+00:00",
          },
        ]);
        const turnBoth = makeTurnMemory(
          { graphiti: graphiti.config, hindsight: hsSourceOnly.config },
          { background: inline },
        );
        const clerkRes = yield* turnBoth(
          churchBotId,
          ownerMsg("r3-s1", "Check Clerk SMS log in browser."),
          [],
          "Prompt",
        );
        expect(clerkRes).not.toContain("mail actions");

        const memBoth = BotMemory.make(
          { graphiti: graphiti.config, hindsight: hsSourceOnly.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );
        const explicitR3 = yield* memBoth.recall(churchBotId, "Clerk browser");
        const gmailGraphiti = explicitR3.matches.find((m) => m.text.includes("mail actions"));
        expect(gmailGraphiti?.applicable).toBe(false);
        expect(gmailGraphiti?.scope?.service).toBe("Gmail");
        expect(gmailGraphiti?.text).toContain("Scope: service=Gmail");

        // S10: Retiring a Clerk-scoped target must NOT retire an identical unscoped fact in Hindsight or Graphiti.
        const scopedForget = yield* memBoth.forget(
          churchBotId,
          "[Scope: service=Clerk] Use the ops@ Chrome profile for browser actions.",
          "Retire Clerk-scoped line only.",
        );
        expect(scopedForget.forgotten).toEqual([]);
        expect(hsSourceOnly.invalidated).not.toContain("fact-unscoped-blanket");
        expect(graphiti.ends.map((e) => e.uuid)).not.toContain("edge-unscoped-blanket");

        // S4 + New Finding (S11): Retiring a Clerk observation protects (a) a Gmail source carrying `[Source: Alex]`
        // and (b) an unrelated same-scope source `"Ardia is installed."` whose header words match the summary header.
        const hsObsProtect = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-clerk-s11",
                  text: "[Scope: service=Clerk; account=EXS; machine=laptop | Source: Alex] Use the ops@ Chrome profile for dashboard tasks.",
                  type: "observation",
                },
              ],
              sources: {
                "obs-clerk-s11": [
                  {
                    id: "src-clerk-real",
                    text: "Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: {
                      nuko_scope_service: "Clerk",
                      nuko_scope_account: "EXS",
                      nuko_scope_machine: "laptop",
                      nuko_source: "Alex",
                    },
                  },
                  {
                    id: "src-gmail-source-header",
                    text: "[Source: Alex] Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: { nuko_scope_service: "Gmail" },
                  },
                  {
                    id: "src-same-scope-unrelated",
                    text: "Ardia is installed.",
                    metadata: {
                      nuko_scope_service: "Clerk",
                      nuko_scope_account: "EXS",
                      nuko_scope_machine: "laptop",
                      nuko_source: "Alex",
                    },
                  },
                ],
              },
            }),
          ),
        );
        yield* retireInBank(
          hsObsProtect.config,
          "church",
          "[Scope: service=Clerk; account=EXS; machine=laptop | Source: Alex] Use the ops@ Chrome profile for dashboard tasks.",
          "Clerk uses Ardia.",
        );
        expect(hsObsProtect.invalidated).toEqual(["src-clerk-real"]);

        // S3: Retire-only correction with a named account keeps `account: "EC"`.
        expect(
          parseMemoryCorrection("Don't use ops@ for Clerk in the EC account.")?.scope,
        ).toMatchObject({ service: "Clerk", account: "EC" });

        // S5: "Check Clerk account settings" does NOT treat "Check" as an account name.
        const studioClerk =
          "[Scope: service=Clerk; account=Example Studio (EXS); machine=laptop] Open Clerk in Ardia.";
        expect(evaluateMemoryScope(studioClerk, "Check Clerk account settings").status).toBe(
          "in_scope",
        );
        expect(evaluateMemoryScope(studioClerk, "Check Clerk in the EC account").status).toBe(
          "out_of_scope",
        );

        // Round 4 fixes (S3, S4, S5, S10):
        // S3: `Don't use church@ for Clerk in the EC account` keeps `account: "EC"`.
        expect(
          parseMemoryCorrection("Don't use church@ for Clerk in the EC account.")?.scope,
        ).toMatchObject({ service: "Clerk", account: "EC" });

        // S5: Multi-word service names ("App Store Connect account settings") do not extract "Connect" as an account.
        const ascStudio =
          "[Scope: service=App Store Connect; account=Example Studio (EXS)] Open App Store Connect in Ardia.";
        expect(
          evaluateMemoryScope(ascStudio, "Check App Store Connect account settings").status,
        ).toBe("in_scope");

        // S4 + S10: Documented Hindsight GET /memories/{id} shape (source_memories WITHOUT metadata, while
        // /recall's source_facts carries metadata): retiring a Clerk observation protects BOTH its Gmail
        // metadata source (even with `[Source: Alex]` header) AND an identical unscoped source fact.
        const hsDocShape = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-doc-shape",
                  text: "[Scope: service=Clerk] Use the ops@ Chrome profile for dashboard tasks.",
                  type: "observation",
                },
              ],
              sources: {
                "obs-doc-shape": [
                  {
                    id: "src-doc-clerk",
                    text: "Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: { nuko_scope_service: "Clerk" },
                  },
                  {
                    id: "src-doc-gmail",
                    text: "[Source: Alex] Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: { nuko_scope_service: "Gmail" },
                  },
                  {
                    id: "src-doc-unscoped",
                    text: "Use the ops@ Chrome profile for dashboard tasks.",
                  },
                ],
              },
              omitDetailSourceMetadata: true,
            }),
          ),
        );
        yield* retireInBank(
          hsDocShape.config,
          "church",
          "[Scope: service=Clerk] Use the ops@ Chrome profile for dashboard tasks.",
          "Clerk uses Ardia.",
        );
        expect(hsDocShape.invalidated).toEqual(["src-doc-clerk"]);
      }),
  );

  it.live(
    "top-of-turn memory drops ended/retired wacli lines across Graphiti (invalid_at/expired_at), Hindsight duplicates, and appendRecall while keeping newer re-saves",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${churchBotId}`;
        const retiredSyncLine =
          "To sync wacli on Alex's MacBook Pro laptop, submit the nuko.wacli-sync job with `launchctl submit -l nuko.wacli-sync -o /tmp/wacli-sync.log -e /tmp/wacli-sync.log -- /opt/homebrew/bin/wacli sync --once --idle-exit 45s`.";
        const expiredOnlyLine =
          "Run `launchctl remove nuko.wacli-sync` before sending with wacli on the laptop.";
        const activeRule =
          "Do not run `wacli sync` in any form on Alex's laptop, including through `launchctl submit -l nuko.wacli-sync`.";
        const resavedRule =
          "On Alex's laptop, read wacli using `WACLI_READONLY=1 /opt/homebrew/bin/wacli ...`.";
        const futureInvalidRule =
          "Keep temporary wacli debug logging enabled until the future cutoff.";
        const sharedProhibition =
          "Shared policy: coordinate laptop wacli maintenance before restarting the daemon.";

        graphiti.facts.set("nuko-shared", [
          {
            uuid: "edge-shared-active",
            fact: sharedProhibition,
            valid_at: "2026-12-07T00:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T00:00:00+00:00",
          },
        ]);
        graphiti.facts.set(group, [
          {
            uuid: "edge-wacli-retired",
            fact: retiredSyncLine,
            valid_at: null,
            invalid_at: "2026-12-07T21:29:00+00:00",
            created_at: "2026-12-02T17:13:00+00:00",
          },
          {
            uuid: "edge-wacli-expired-only",
            fact: expiredOnlyLine,
            valid_at: null,
            invalid_at: null,
            expired_at: "2026-12-07T21:29:00+00:00",
            created_at: "2026-12-04T15:57:00+00:00",
          },
          {
            // F1: past `expired_at` with future `invalid_at` must NOT end the fact early.
            uuid: "edge-wacli-future-invalid",
            fact: futureInvalidRule,
            valid_at: "2026-12-07T00:00:00+00:00",
            invalid_at: "2099-12-31T00:00:00+00:00",
            expired_at: "2026-12-07T10:00:00+00:00",
            created_at: "2026-12-07T00:00:00+00:00",
          },
          {
            // F2: ending only the Bot's `own` copy must NOT suppress the active `shared` copy.
            uuid: "edge-own-ended-copy",
            fact: sharedProhibition,
            valid_at: null,
            invalid_at: "2026-12-07T21:29:00+00:00",
            created_at: "2026-12-02T00:00:00+00:00",
          },
          {
            uuid: "edge-wacli-resaved-old-end",
            fact: resavedRule,
            valid_at: null,
            invalid_at: "2026-12-07T18:00:00+00:00",
            created_at: "2026-12-05T10:00:00+00:00",
          },
          {
            uuid: "edge-wacli-active",
            fact: activeRule,
            valid_at: "2026-12-07T00:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T00:00:00+00:00",
          },
        ]);

        // Hindsight still holds an older un-ended copy of the retired wacli sync line AND a newer re-save.
        const hindsight = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "hs-stale-copy",
                  text: retiredSyncLine,
                  type: "world",
                  mentioned_at: "2026-12-04T15:57:00+00:00",
                },
                {
                  id: "hs-newer-resave",
                  text: resavedRule,
                  type: "world",
                  mentioned_at: "2026-12-08T01:30:00+00:00",
                },
              ],
              sources: {},
            }),
          ),
        );

        const turnMemory = makeTurnMemory(
          { graphiti: graphiti.config, hindsight: hindsight.config },
          { background: inline },
        );
        const topOfTurn = yield* turnMemory(
          churchBotId,
          ownerMsg("wacli-stale-check", "How do we sync wacli on the laptop?"),
          [],
          "Prompt",
        );

        // Both the Graphiti-ended copy AND Hindsight's older un-ended duplicate are dropped,
        // and the expired_at-only line is dropped too.
        expect(topOfTurn).not.toContain("sync --once");
        expect(topOfTurn).not.toContain("launchctl remove nuko.wacli-sync");
        // Active rules, future-invalid facts (F1), active shared copies (F2), and newer re-saves survive.
        expect(topOfTurn).toContain("Do not run `wacli sync`");
        expect(topOfTurn).toContain("WACLI_READONLY=1");
        expect(topOfTurn).toContain("temporary wacli debug logging");
        expect(topOfTurn).toContain("coordinate laptop wacli maintenance");

        // Direct `appendRecall` also drops stale ("ended" / "old status") matches.
        const appended = appendRecall(
          "Prompt",
          [
            {
              engine: "graphiti",
              memory: "own",
              text: `${retiredSyncLine} (no longer true since 2026-12-07 21:29 UTC)`,
              stale: "ended",
            },
            {
              engine: "hindsight",
              memory: "own",
              text: expiredOnlyLine,
              stale: "old status",
            },
            {
              engine: "graphiti",
              memory: "own",
              text: activeRule,
            },
          ],
          [],
        );
        expect(appended).not.toContain("sync --once");
        expect(appended).not.toContain("launchctl remove");
        expect(appended).toContain("Do not run `wacli sync`");
      }),
  );
});
