// oxlint-disable effecttsgo/node-builtin-import -- Uses loopback HTTP fixtures and temp dirs for replay tests.
import { NodeServices } from "@effect/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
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
  NUKO_LEGACY_KNOWN_MACHINES,
  NUKO_LEGACY_SERVICE_ACCOUNTS_BODY,
  nukoWriteLegacyServiceAccountsNote,
} from "../ownerMigration.ts";
import {
  nukoReadServiceAccountsNote,
  nukoSearchServiceAccountsNote,
  nukoWriteServiceAccountsNote,
  parseServiceAccountMappings,
  resetServiceAccountMappingsCacheForTest,
  SERVICE_ACCOUNTS_NOTE_SLUG,
} from "../serviceAccounts.ts";
import * as BotMemory from "./BotMemory.ts";
import {
  clearRecentRecallsForTest,
  getRecentAutoRetirements,
  memoryContradictsCorrection,
  parseMemoryCorrection,
  reconcileOwnerMemoryCorrection,
  restoreAutoRetiredMemory,
} from "./corrections.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { MemoryUnavailable, retireInBank } from "./hindsight.ts";
import { supportsObservationSummary } from "./hygiene.ts";
import { resetRetiredObservationsForTest } from "./retiredObservations.ts";
import { evaluateMemoryScope, formatMemoryWithScope, parseScopedMemory } from "./scope.ts";
import { appendRecall, makeTurnMemory, nukoPrepareTurnPrompt } from "./turnMemory.ts";
import { JULIO_OWNER, swapNukoOwner } from "../owner.ts";

beforeEach(() => swapNukoOwner(JULIO_OWNER));

const jwcBotId = ThreadId.make("bot-jwc-dec7");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };
const inline = (write: Effect.Effect<void>) => write;

const julioMsg = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

// Julio's install as the legacy migration leaves it: his machine names and service accounts.
const seedJulioInstall = () => {
  setSettingsMachineNames(NUKO_LEGACY_KNOWN_MACHINES);
  resetServiceAccountMappingsCacheForTest(NUKO_LEGACY_SERVICE_ACCOUNTS_BODY);
};
seedJulioInstall();

afterEach(() => {
  clearRecentRecallsForTest();
  resetRetiredObservationsForTest();
  seedJulioInstall();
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
      const bank = decodeURIComponent(url.split("/")[4] ?? "jwc");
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
    bots: new Map([[jwcBotId, { own: "jwc" }]]),
    reservedBanks: new Set(["jwc"]),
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
        const group = `nuko-bot-${jwcBotId}`;
        const opsRule = formatMemoryWithScope(
          "Run cua.getState() and select the ops@ Chrome profile by matching its extensionInstanceId and ops@ Gmail tab. Never select it by a bare browser ID.",
          {
            scope: {
              service: "Google, YouTube, Gmail",
              account: "ops@miamiweb.ai",
              machine: "OLED",
              purpose: "Google, YouTube, and Gmail browser tasks",
            },
            source: "Julio, Dec 7, 2026",
          },
        );
        const clerkRule = formatMemoryWithScope(
          "The JWC Clerk app is in the Miami Web AI (MWA) account; open dashboard.clerk.com in Ardia.",
          {
            scope: {
              service: "Clerk",
              account: "Miami Web AI (MWA)",
              machine: "OLED",
              purpose: "Clerk dashboard and SMS logs",
            },
            source: "Julio, Dec 7, 2026",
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

        // 1. Pre-turn recall for a Clerk browser task on the OLED omits the Google/YouTube ops@ rule.
        const clerkPrompt = yield* turnMemory(
          jwcBotId,
          julioMsg("m-clerk", "Check Clerk SMS delivery log in the browser on the OLED for JWC."),
          [],
          "Prompt",
        );
        expect(clerkPrompt).toContain("Ardia");
        expect(clerkPrompt).toContain("Scope: service=Clerk");
        expect(clerkPrompt).not.toContain("ops@ Chrome profile");

        // 2. Explicit recall marks the ops@ rule as applicable: false with its scope/source visible,
        //    and ranks the applicable Clerk rule ahead of it.
        const explicitClerk = yield* memory.recall(jwcBotId, "Clerk browser profile on the OLED");
        expect(explicitClerk.matches[0]?.scope?.service).toBe("Clerk");
        expect(explicitClerk.matches[0]?.applicable).toBeUndefined();
        const opsMatch = explicitClerk.matches.find((m) => m.text.includes("ops@ Chrome profile"));
        expect(opsMatch).toBeDefined();
        expect(opsMatch?.applicable).toBe(false);
        expect(opsMatch?.scope).toEqual({
          service: "Google, YouTube, Gmail",
          account: "ops@miamiweb.ai",
          machine: "OLED",
          purpose: "Google, YouTube, and Gmail browser tasks",
        });
        expect(opsMatch?.source).toBe("Julio, Dec 7, 2026");

        // 3. A YouTube browser task on the OLED recalls the ops@ rule as applicable with its scope visible.
        const youtubePrompt = yield* turnMemory(
          jwcBotId,
          julioMsg("m-yt", "Open YouTube Studio in the browser on the OLED."),
          [],
          "Prompt",
        );
        expect(youtubePrompt).toContain("ops@ Chrome profile");
        expect(youtubePrompt).toContain("Scope: service=Google, YouTube, Gmail");
        expect(youtubePrompt).not.toContain("dashboard.clerk.com");

        // 4. A generic browser query with no service named shows both lines WITH their scopes so the Bot can judge.
        const genericPrompt = yield* turnMemory(
          jwcBotId,
          julioMsg("m-gen", "Check browser tabs on the OLED."),
          [],
          "Prompt",
        );
        expect(genericPrompt).toContain("Scope: service=Google, YouTube, Gmail");
        expect(genericPrompt).toContain("Scope: service=Clerk");

        // 5. The seeded shared service-accounts note points Clerk -> MWA -> OLED -> Ardia
        //    and Google/YouTube/Gmail -> ops@miamiweb.ai -> OLED -> ops@ Chrome profile.
        const mappings = parseServiceAccountMappings(NUKO_LEGACY_SERVICE_ACCOUNTS_BODY);
        const clerkRow = mappings.find((row) => row.services.includes("Clerk"));
        expect(clerkRow).toMatchObject({
          account: "Miami Web AI (MWA)",
          machine: "OLED",
          browser: "Ardia",
        });
        const googleRow = mappings.find((row) => row.services.includes("YouTube"));
        expect(googleRow).toMatchObject({
          account: "ops@miamiweb.ai",
          machine: "OLED",
          browser: "ops@ Chrome profile",
        });
      }),
  );

  it.live(
    "automatic correction retires contradicted Graphiti fact AND Hindsight observation summary (through its source facts) and saves the right scoped fact",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${jwcBotId}`;
        const blanketGraphitiFact =
          "Run cua.getState() before browser actions and select the ops@ Chrome profile using its extensionInstanceId and ops@ Gmail tab.";
        const hindsightSummary =
          "On the OLED, select the ops@ Chrome profile by matching both its extensionInstanceId and its ops@ Gmail tab to avoid controlling the wrong profile.";
        const hindsightVerboseSource =
          "Before any browser action on the OLED, run cua.getState() and select the ops@ Chrome profile by matching both its extensionInstanceId (d7eddc38-2c32-4087-a176-b80745b082cf as of December 6, 2026) and its ops@ Gmail tab. Never select it by browser ID or put a bare browser ID in a worker brief.";
        const unrelatedSource = "The OLED runs macOS 15 with Chrome and Ardia installed.";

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

        // Turn 1: Before Julio's correction, a Clerk browser turn recalls the unscoped blanket rule.
        const turn1 = yield* turnMemory(
          jwcBotId,
          julioMsg("dec7-1", "Check Clerk SMS log in browser on the OLED."),
          [],
          "Prompt",
        );
        expect(turn1).toContain("ops@ Chrome profile");

        // Turn 2: Julio sends his real Dec 7 question-card correction.
        const julioCorrection =
          "> I can't see yet whether Clerk's text reached you. Its delivery log is only in Clerk's dashboard, the ops@ Chrome profile isn't signed in to dashboard.clerk.com, and the Clerk connector lacks log access.\n\nwhy ops ? i think we are still in mwa clerk kaccount use ardia";

        // Even during Turn 2's pre-turn recall, the contradicted blanket line is suppressed.
        const turn2Prompt = yield* turnMemory(
          jwcBotId,
          julioMsg("dec7-2", julioCorrection),
          [],
          "Prompt",
        );
        expect(turn2Prompt).not.toContain(blanketGraphitiFact);
        expect(turn2Prompt).not.toContain(hindsightSummary);

        // Automatic correction feedback runs without the Bot calling t3_bot_forget.
        const receipt = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: julioCorrection,
          messageId: "dec7-2",
          memory,
        });

        expect(receipt.applied).toBe(true);
        // Graphiti ended the blanket fact.
        expect(graphiti.ends.map((e) => e.uuid)).toContain("edge-blanket-ops");
        // Hindsight followed the observation summary back to its supporting source fact
        // and left the unrelated source fact untouched!
        expect(hindsight.invalidated).toContain("src-ops-verbose");
        expect(hindsight.invalidated).not.toContain("src-unrelated");
        // The corrected scoped fact for Clerk -> Ardia was saved.
        expect(receipt.saved).toHaveLength(1);
        expect(receipt.saved[0]).toContain(
          "[Scope: service=Clerk; account=MWA; machine=OLED | Source: Julio]",
        );
        expect(receipt.saved[0]).toContain("Ardia");
        expect(
          hindsight.retained.some(
            (text) => text.includes("service=Clerk") && text.includes("Ardia"),
          ),
        ).toBe(true);
        expect(
          graphiti.episodes.some(
            (ep) => ep.body.includes("service=Clerk") && ep.body.includes("Ardia"),
          ),
        ).toBe(true);
      }),
  );

  it.live(
    "narrowing correction retires blanket line, re-saves it scoped to its real service, and leaves already-narrowed rules alone",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${jwcBotId}`;
        const blanket =
          "Run cua.getState() before browser actions and select the ops@ Chrome profile.";
        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(group, [
          {
            uuid: "edge-blanket",
            fact: blanket,
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);

        const memory = BotMemory.make(
          { graphiti: graphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );

        const receipt = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText:
            "ops@ Chrome is only for Google, YouTube and Gmail on the OLED; for Clerk use Ardia.",
          messageId: "narrow-1",
          memory,
        });

        expect(receipt.applied).toBe(true);
        expect(graphiti.ends.map((e) => e.uuid)).toEqual(["edge-blanket"]);
        expect(receipt.narrowed).toHaveLength(1);
        expect(receipt.narrowed[0]).toContain("Scope: service=Google, YouTube, Gmail");
        expect(receipt.narrowed[0]).toContain("Source: Julio");
        expect(receipt.saved).toHaveLength(1);
        expect(receipt.saved[0]).toContain("Scope: service=Clerk");
        expect(receipt.saved[0]).toContain("Ardia");

        // An already-narrowed rule for Google/YouTube/Gmail must NOT be contradicted by a Clerk correction.
        const clerkCorrection = parseMemoryCorrection("why ops? Clerk uses Ardia");
        expect(clerkCorrection).not.toBeNull();
        expect(memoryContradictsCorrection(receipt.narrowed[0]!, clerkCorrection!)).toBe(false);
      }),
  );

  it.live("credits a correction's saved and narrowed facts to the owner by name, as written", () =>
    Effect.gen(function* () {
      const restore = swapNukoOwner({ name: "alex", pronouns: "they" });
      try {
        const graphiti = yield* graphitiFixture;
        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(`nuko-bot-${jwcBotId}`, [
          {
            uuid: "edge-blanket",
            fact: "Run cua.getState() before browser actions and select the ops@ Chrome profile.",
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);
        const memory = BotMemory.make(
          { graphiti: graphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );

        const receipt = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText:
            "ops@ Chrome is only for Google, YouTube and Gmail on the OLED; for Clerk use Ardia.",
          messageId: "narrow-alex",
          memory,
        });

        expect(receipt.narrowed[0]).toContain("Source: alex");
        expect(receipt.saved[0]).toContain("Source: alex");
        expect([...receipt.narrowed, ...receipt.saved].join("\n")).not.toContain("Julio");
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
          "On the OLED, select the ops@ Chrome profile by matching both its extensionInstanceId and its ops@ Gmail tab to avoid controlling the wrong profile.";
        const sourceA =
          "On the OLED, select the ops@ Chrome profile by matching its extensionInstanceId.";
        const sourceB =
          "Match the ops@ Gmail tab on the OLED to avoid controlling the wrong profile.";
        const unrelated = "Julio asked to check the church newsletter on Sunday.";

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
        const quotedWithMeta = `${summary} | When: December 6, 2026. | Where: OLED`;
        const retired = yield* retireInBank(
          hindsight.config,
          "jwc",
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
            "Julio asked to delete staging.",
            "Deletion of the staging cluster is running.",
          ),
        ).toBe(false);
      }),
  );

  it("does not trigger false corrections on ordinary questions, hypotheticals, or secrets", () => {
    expect(parseMemoryCorrection("Can we use Ardia for Clerk?")).toBeNull();
    expect(parseMemoryCorrection("What if we switched from Fly.io to Railway later?")).toBeNull();
    expect(parseMemoryCorrection("Check Clerk SMS logs on the OLED.")).toBeNull();
    expect(parseMemoryCorrection("why ops? use sk-ant-api03-secretvalue1234567890")).toBeNull();
    expect(evaluateMemoryScope("Always answer concisely.", "Check Clerk SMS log").status).toBe(
      "unscoped",
    );
    expect(
      parseScopedMemory("[Scope: service=Clerk; account=MWA | Source: Julio] Use Ardia."),
    ).toEqual({
      scope: { service: "Clerk", account: "MWA" },
      source: "Julio",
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

          // Julio's install has the legacy note the owner migration wrote.
          yield* nukoWriteLegacyServiceAccountsNote(tmpDir).pipe(Effect.provide(testLayer));
          const initial = yield* nukoReadServiceAccountsNote().pipe(Effect.provide(testLayer));
          expect(initial.slug).toBe(SERVICE_ACCOUNTS_NOTE_SLUG);
          expect(initial.body).toContain("Clerk");
          expect(initial.body).toContain("Ardia");
          expect(initial.body).toContain("ops@miamiweb.ai");

          // Updating the shared map adds a new mapping visible to every Bot and to scope evaluation.
          const updatedBody = `${initial.body.trimEnd()}\n| PostHog | JWC | OLED | Ardia | Analytics dashboard |\n`;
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
    "nukoPrepareTurnPrompt runs automatic memory correction on turn acceptance and does not mutate on dropped turns",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${jwcBotId}`;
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
          id: jwcBotId,
          lineage: { rootThreadId: jwcBotId, parentThreadId: null, relationshipToParent: null },
          botConfig,
        } as const;
        const msg = julioMsg("turn-corr-1", "why ops? Clerk uses Ardia");

        const prepared = yield* nukoPrepareTurnPrompt(thread, false, msg, [], msg.text).pipe(
          Effect.provide(memoryLayer),
        );

        // Before onTurnAccepted runs, nothing is retired or saved yet.
        expect(graphiti.ends).toHaveLength(0);
        expect(graphiti.episodes).toHaveLength(0);

        // Dropping the turn leaves memory untouched.
        yield* prepared.onTurnDropped.pipe(Effect.provide(memoryLayer));
        expect(graphiti.ends).toHaveLength(0);

        // Accepting the turn retires the blanket fact and saves the scoped Clerk -> Ardia fact.
        yield* prepared.onTurnAccepted.pipe(Effect.provide(memoryLayer));
        expect(graphiti.ends.map((e) => e.uuid)).toContain("edge-turn-blanket");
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
        const group = `nuko-bot-${jwcBotId}`;
        graphiti.facts.set("nuko-shared", []);

        const scopedText = formatMemoryWithScope(
          "Select the ops@ Chrome profile by matching its extensionInstanceId.",
          {
            scope: {
              service: "Google, YouTube, Gmail",
              account: "ops@miamiweb.ai",
              machine: "OLED",
            },
            source: "Julio",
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
        yield* memory.remember(jwcBotId, scopedText);
        expect(graphiti.episodes[0]?.scope).toEqual({
          service: "Google, YouTube, Gmail",
          account: "ops@miamiweb.ai",
          machine: "OLED",
        });
        expect(graphiti.episodes[0]?.source_label).toBe("Julio");
        expect(hindsight.retainedItems[0]?.metadata).toMatchObject({
          nuko_scope_service: "Google, YouTube, Gmail",
          nuko_scope_account: "ops@miamiweb.ai",
          nuko_scope_machine: "OLED",
          nuko_source: "Julio",
        });

        // Simulate BOTH Hindsight and Graphiti returning paraphrased text that DROPPED `[Scope: ...]`,
        // carrying scope/source only via engine metadata / episode records.
        hindsight.results.splice(0, hindsight.results.length, {
          id: "hs-paraphrased",
          text: "Use the ops@ Chrome profile on the OLED.",
          type: "world",
          metadata: hindsight.retainedItems[0]?.metadata,
        });
        graphiti.facts.set(group, [
          {
            uuid: "edge-paraphrased",
            fact: "Use the ops@ Chrome profile on the OLED.",
            valid_at: "2026-12-07T04:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T04:00:00+00:00",
            episodes: ["ep-1"],
            scopes: [
              {
                service: "Google, YouTube, Gmail",
                account: "ops@miamiweb.ai",
                machine: "OLED",
              },
            ],
            sources: ["Julio"],
          },
        ]);

        const turnMemory = makeTurnMemory(
          { graphiti: graphiti.config, hindsight: hindsight.config },
          { background: inline },
        );
        const clerkPrompt = yield* turnMemory(
          jwcBotId,
          julioMsg("para-clerk", "Check Clerk SMS log in browser on OLED."),
          [],
          "Prompt",
        );
        expect(clerkPrompt).not.toContain("ops@ Chrome profile");

        const explicitClerk = yield* memory.recall(jwcBotId, "Clerk browser on OLED");
        expect(explicitClerk.matches.length).toBeGreaterThan(0);
        for (const hit of explicitClerk.matches) {
          expect(hit.applicable).toBe(false);
          expect(hit.scope?.service).toBe("Google, YouTube, Gmail");
          expect(hit.source).toBe("Julio");
          expect(hit.text).toContain("Scope: service=Google, YouTube, Gmail");
        }
      }),
  );

  it.live(
    "S2/S3/S4/S5/S6/S7/S8: preserves full profile names, scope boundaries, observation sources, account/purpose precision, affirmative durability, retry on transient failure, and shared-bank narrowing",
    () =>
      Effect.gen(function* () {
        // S2: "ops@ Chrome is only for..." parses "ops@ Chrome" (not "Chrome") and does not touch unrelated Chrome rules or re-save Clerk rules under Google.
        const narrowParsed = parseMemoryCorrection(
          "ops@ Chrome is only for Google, YouTube and Gmail; for Clerk use Ardia.",
        );
        expect(narrowParsed?.rejected).toBe("ops@ Chrome");
        const unrelatedClerkChrome =
          "[Scope: service=Clerk] Open dashboard.clerk.com in Chrome on the old Mac.";
        expect(memoryContradictsCorrection(unrelatedClerkChrome, narrowParsed!)).toBe(false);

        // S3: Clerk correction for MWA on OLED must NOT retire a JWC/old-Mac rule or a prose Gmail-only rule.
        const clerkMwaOled = parseMemoryCorrection(
          "why ops? Clerk is in the MWA account on the OLED, use Ardia",
        );
        expect(clerkMwaOled).not.toBeNull();
        expect(
          memoryContradictsCorrection(
            "[Scope: service=Clerk; account=JWC; machine=old Mac] Use ops@ Chrome for Clerk.",
            clerkMwaOled!,
          ),
        ).toBe(false);
        expect(
          memoryContradictsCorrection(
            "Use the ops@ Chrome profile for Gmail and YouTube.",
            clerkMwaOled!,
          ),
        ).toBe(false);

        // S4: Retiring a Clerk observation must NOT invalidate a Gmail source with otherwise identical wording.
        expect(
          supportsObservationSummary(
            "On the OLED, use the ops@ Chrome profile for Gmail dashboard tasks.",
            "On the OLED, use the ops@ Chrome profile for Clerk dashboard tasks.",
          ),
        ).toBe(false);

        // S5: Complete emails must match exactly (`ops@example.com` != `ops@miamiweb.ai`), bare handles match prefix, and purpose mismatch flags out_of_scope.
        const opsRule =
          "[Scope: service=Gmail; account=ops@miamiweb.ai; machine=OLED] Use ops@ Chrome.";
        expect(evaluateMemoryScope(opsRule, "Check Gmail for ops@example.com").status).toBe(
          "out_of_scope",
        );
        expect(evaluateMemoryScope(opsRule, "Check Gmail for ops@").status).toBe("in_scope");
        const smsRule = "[Scope: service=Clerk; purpose=SMS delivery] Check ~/sms-logs in Ardia.";
        expect(evaluateMemoryScope(smsRule, "Check Clerk billing and invoices").status).toBe(
          "out_of_scope",
        );
        expect(evaluateMemoryScope(smsRule, "Check Clerk SMS delivery code").status).toBe(
          "in_scope",
        );

        // S6: Questions and one-off overrides must NOT mutate memory.
        expect(parseMemoryCorrection("Should we use Ardia instead of ops@?")).toBeNull();
        expect(parseMemoryCorrection("Use Ardia instead of ops@ for this one check.")).toBeNull();

        // S7: Transient engine failure must NOT consume messageId so retry succeeds after recovery.
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${jwcBotId}`;
        const sharedBlanket =
          "Before any browser action on the OLED, select the ops@ Chrome profile.";
        graphiti.facts.set(group, []);
        graphiti.facts.set("nuko-shared", [
          {
            uuid: "edge-shared-blanket",
            fact: sharedBlanket,
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);
        const memory = BotMemory.make(
          { graphiti: graphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );

        graphiti.setMode("down");
        const failedAttempt = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "ops@ Chrome is only for Google, YouTube and Gmail; for Clerk use Ardia.",
          messageId: "retry-msg-1",
          memory,
        });
        expect(failedAttempt.retired).toEqual([]);

        // S8: Recover engine, replay SAME messageId -> retires shared blanket AND writes narrowed rule back to SHARED bank!
        graphiti.setMode("up");
        const recovered = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "ops@ Chrome is only for Google, YouTube and Gmail; for Clerk use Ardia.",
          messageId: "retry-msg-1",
          memory,
        });
        expect(recovered.applied).toBe(true);
        expect(graphiti.ends.map((e) => e.uuid)).toContain("edge-shared-blanket");
        expect(recovered.narrowed).toHaveLength(1);
        expect(
          graphiti.episodes.some(
            (ep) =>
              ep.group === "nuko-shared" && ep.body.includes("service=Google, YouTube, Gmail"),
          ),
        ).toBe(true);
      }),
  );

  it.live(
    "Round 2 regressions (S1-S8, S10): multi-machine consensus scope, contiguous profile match, retire-only scope, metadata source isolation, named account mismatch, 'For now' guard, post-retire save retry, dual-bank narrowing, and unscoped-vs-scoped retirement isolation",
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
                    id: "g-oled",
                    text: "Use the ops@ Chrome profile on OLED.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "OLED" },
                  },
                  {
                    id: "g-oldmac",
                    text: "Use the ops@ Chrome profile on old Mac.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "old Mac" },
                  },
                ],
              },
            }),
          ),
        );
        const turnMulti = makeTurnMemory({ hindsight: hsMulti.config }, { background: inline });
        const clerkTurn = yield* turnMulti(
          jwcBotId,
          julioMsg("r2-s1", "Check Clerk SMS log in browser."),
          [],
          "Prompt",
        );
        expect(clerkTurn).not.toContain("ops@ Chrome profile");

        // S10: Retiring an unscoped line does NOT invalidate a metadata-scoped Gmail fact with identical wording.
        const unscopedRetire = yield* retireInBank(
          hsMulti.config,
          "jwc",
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
          "jwc",
          "[Scope: service=Clerk] Use the ops@ Chrome profile for dashboard tasks.",
          "Clerk uses Ardia.",
        );
        expect(hsMetaSrc.invalidated).toContain("src-clerk");
        expect(hsMetaSrc.invalidated).not.toContain("src-gmail-meta");

        // S2: Contiguous multi-word profile match does not retire scattered "Use ops@ in Ardia and open Chrome".
        const narrowOpsChrome = parseMemoryCorrection(
          "ops@ Chrome is only for Google, YouTube and Gmail.",
        );
        expect(
          memoryContradictsCorrection(
            "Use ops@ in Ardia and open Chrome for dashboards.",
            narrowOpsChrome!,
          ),
        ).toBe(false);

        // S3: Retire-only "Don't use ops@ for Clerk" keeps Clerk scope and never retires a Gmail-only rule.
        const dontUseClerk = parseMemoryCorrection("Don't use ops@ for Clerk.");
        expect(dontUseClerk?.replacementScope?.service).toBe("Clerk");
        expect(
          memoryContradictsCorrection(
            "[Scope: service=Gmail] Use ops@ Chrome for Gmail.",
            dontUseClerk!,
          ),
        ).toBe(false);

        // S5: Named account mismatch ("JWC account" vs MWA-scoped Clerk rule) flags out_of_scope.
        const mwaClerkRule =
          "[Scope: service=Clerk; account=Miami Web AI (MWA); machine=OLED] Open Clerk in Ardia.";
        expect(evaluateMemoryScope(mwaClerkRule, "Check Clerk in the JWC account").status).toBe(
          "out_of_scope",
        );
        expect(evaluateMemoryScope(mwaClerkRule, "Check Clerk in the MWA account").status).toBe(
          "in_scope",
        );

        // S6: "For now, use Ardia instead of ops@" is temporary and rejected.
        expect(parseMemoryCorrection("For now, use Ardia instead of ops@.")).toBeNull();

        // S7 + S8: When BOTH own and shared hold the blanket rule, each bank retires independently
        // and writes its narrowed rule back to its own bank; a failed narrowed save retries on replay.
        const ownRetired: string[] = [];
        const sharedRetired: string[] = [];
        const ownSaved: string[] = [];
        const sharedSaved: string[] = [];
        let failFirstSharedSave = true;
        const blanketText =
          "Before any browser action on the OLED, select the ops@ Chrome profile.";
        const dualMemory = {
          recall: () =>
            Effect.succeed({
              matches: [
                ...(sharedRetired.length === 0
                  ? [{ engine: "graphiti" as const, memory: "shared" as const, text: blanketText }]
                  : []),
                ...(ownRetired.length === 0
                  ? [{ engine: "graphiti" as const, memory: "own" as const, text: blanketText }]
                  : []),
              ],
              unavailable: [],
            }),
          forget: (_caller: ThreadId, text: string, _reason: string) => {
            const forgotten: Array<{ readonly memory: "own" | "shared"; readonly text: string }> =
              [];
            if (sharedRetired.length === 0) {
              sharedRetired.push(text);
              forgotten.push({ memory: "shared", text });
            }
            if (ownRetired.length === 0) {
              ownRetired.push(text);
              forgotten.push({ memory: "own", text });
            }
            return Effect.succeed({ forgotten, unavailable: [] });
          },
          remember: (_caller: ThreadId, text: string) => {
            ownSaved.push(text);
            return Effect.succeed({ saved: true });
          },
          share: (_caller: ThreadId, text: string) => {
            if (failFirstSharedSave) {
              failFirstSharedSave = false;
              return Effect.fail(new MemoryUnavailable());
            }
            sharedSaved.push(text);
            return Effect.succeed({ saved: true });
          },
        };

        const attempt1 = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "ops@ Chrome is only for Google, YouTube and Gmail.",
          messageId: "r2-s7-s8",
          memory: dualMemory,
        });
        expect(sharedRetired).toHaveLength(1);
        expect(ownRetired).toHaveLength(1);
        expect(ownSaved).toHaveLength(1);
        expect(sharedSaved).toHaveLength(0);
        expect(attempt1.narrowed).toHaveLength(1);

        // Replay SAME messageId after shared save recovers -> retries the pending shared narrowed write!
        const attempt2 = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "ops@ Chrome is only for Google, YouTube and Gmail.",
          messageId: "r2-s7-s8",
          memory: dualMemory,
        });
        expect(attempt2.narrowed).toHaveLength(1);
        expect(sharedSaved).toHaveLength(1);
        expect(sharedSaved[0]).toContain("Scope: service=Google, YouTube, Gmail");
        expect(ownSaved).toHaveLength(1);
      }),
  );

  it.live(
    "Round 3 regressions (S1, S3, S4, S5, S8, S10, S11): source-only headers, JWC retirement scope, body-only observation overlap, action-verb account queries, real BotMemory dual-bank narrowing, and symmetric scoped-vs-unscoped retirement",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${jwcBotId}`;

        // S1: Hindsight observation with source-only metadata still recovers Gmail scope from source_facts;
        // Graphiti fact with `[Source: Julio]` header and two Gmail episodes also injects `Scope: service=Gmail`.
        const hsSourceOnly = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-src-only",
                  text: "Use the ops@ Chrome profile for browser actions.",
                  type: "observation",
                  metadata: { nuko_source: "Julio" },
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
                    text: "Use the ops@ Chrome profile on OLED.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "OLED" },
                  },
                  {
                    id: "hs-g2",
                    text: "Use the ops@ Chrome profile on old Mac.",
                    metadata: { nuko_scope_service: "Gmail", nuko_scope_machine: "old Mac" },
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
            fact: "[Source: Julio] Use the ops@ Chrome profile for mail actions.",
            valid_at: "2026-12-07T04:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T04:00:00+00:00",
            episodes: ["ep-a", "ep-b"],
            scopes: [
              { service: "Gmail", machine: "OLED" },
              { service: "Gmail", machine: "old Mac" },
            ],
            sources: ["Julio"],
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
          jwcBotId,
          julioMsg("r3-s1", "Check Clerk SMS log in browser."),
          [],
          "Prompt",
        );
        expect(clerkRes).not.toContain("mail actions");

        const memBoth = BotMemory.make(
          { graphiti: graphiti.config, hindsight: hsSourceOnly.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );
        const explicitR3 = yield* memBoth.recall(jwcBotId, "Clerk browser");
        const gmailGraphiti = explicitR3.matches.find((m) => m.text.includes("mail actions"));
        expect(gmailGraphiti?.applicable).toBe(false);
        expect(gmailGraphiti?.scope?.service).toBe("Gmail");
        expect(gmailGraphiti?.text).toContain("Scope: service=Gmail");

        // S10: Retiring a Clerk-scoped target must NOT retire an identical unscoped fact in Hindsight or Graphiti.
        const scopedForget = yield* memBoth.forget(
          jwcBotId,
          "[Scope: service=Clerk] Use the ops@ Chrome profile for browser actions.",
          "Retire Clerk-scoped line only.",
        );
        expect(scopedForget.forgotten).toEqual([]);
        expect(hsSourceOnly.invalidated).not.toContain("fact-unscoped-blanket");
        expect(graphiti.ends.map((e) => e.uuid)).not.toContain("edge-unscoped-blanket");

        // S4 + New Finding (S11): Retiring a Clerk observation protects (a) a Gmail source carrying `[Source: Julio]`
        // and (b) an unrelated same-scope source `"Ardia is installed."` whose header words match the summary header.
        const hsObsProtect = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "obs-clerk-s11",
                  text: "[Scope: service=Clerk; account=MWA; machine=OLED | Source: Julio] Use the ops@ Chrome profile for dashboard tasks.",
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
                      nuko_scope_account: "MWA",
                      nuko_scope_machine: "OLED",
                      nuko_source: "Julio",
                    },
                  },
                  {
                    id: "src-gmail-source-header",
                    text: "[Source: Julio] Use the ops@ Chrome profile for dashboard tasks.",
                    metadata: { nuko_scope_service: "Gmail" },
                  },
                  {
                    id: "src-same-scope-unrelated",
                    text: "Ardia is installed.",
                    metadata: {
                      nuko_scope_service: "Clerk",
                      nuko_scope_account: "MWA",
                      nuko_scope_machine: "OLED",
                      nuko_source: "Julio",
                    },
                  },
                ],
              },
            }),
          ),
        );
        yield* retireInBank(
          hsObsProtect.config,
          "jwc",
          "[Scope: service=Clerk; account=MWA; machine=OLED | Source: Julio] Use the ops@ Chrome profile for dashboard tasks.",
          "Clerk uses Ardia.",
        );
        expect(hsObsProtect.invalidated).toEqual(["src-clerk-real"]);

        // S3: Retire-only correction with named account ("Don't use ops@ for Clerk in the JWC account")
        // keeps `account: "JWC"` and protects an MWA-scoped Clerk rule.
        const jwcRetireOnly = parseMemoryCorrection("Don't use ops@ for Clerk in the JWC account.");
        expect(jwcRetireOnly?.replacementScope).toMatchObject({
          service: "Clerk",
          account: "JWC",
        });
        expect(
          memoryContradictsCorrection(
            "[Scope: service=Clerk; account=Miami Web AI (MWA)] Use ops@ Chrome for Clerk.",
            jwcRetireOnly!,
          ),
        ).toBe(false);

        // S5: "Check Clerk account settings" does NOT treat "Check" as an account name.
        const mwaClerk =
          "[Scope: service=Clerk; account=Miami Web AI (MWA); machine=OLED] Open Clerk in Ardia.";
        expect(evaluateMemoryScope(mwaClerk, "Check Clerk account settings").status).toBe(
          "in_scope",
        );
        expect(evaluateMemoryScope(mwaClerk, "Check Clerk in the JWC account").status).toBe(
          "out_of_scope",
        );

        // S8: Real `BotMemory` + `graphitiFixture` with identical blanket rule in BOTH own and shared banks:
        // despite production recall deduplication, BOTH copies are retired and BOTH banks get the narrowed rule.
        const dualGraphiti = yield* graphitiFixture;
        const dualBlanket =
          "Before any browser action on the OLED, select the ops@ Chrome profile.";
        dualGraphiti.facts.set(group, [
          {
            uuid: "edge-own-dup",
            fact: dualBlanket,
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);
        dualGraphiti.facts.set("nuko-shared", [
          {
            uuid: "edge-shared-dup",
            fact: dualBlanket,
            valid_at: "2026-12-06T12:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-06T12:00:00+00:00",
          },
        ]);
        const realDualMemory = BotMemory.make(
          { graphiti: dualGraphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );
        const dualReceipt = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "ops@ Chrome is only for Google, YouTube and Gmail.",
          messageId: "r3-s8-real",
          memory: realDualMemory,
        });
        expect(dualReceipt.applied).toBe(true);
        expect(dualGraphiti.ends.map((e) => e.uuid).toSorted()).toEqual([
          "edge-own-dup",
          "edge-shared-dup",
        ]);
        expect(
          dualGraphiti.episodes.some(
            (ep) => ep.group === group && ep.body.includes("service=Google, YouTube, Gmail"),
          ),
        ).toBe(true);
        expect(
          dualGraphiti.episodes.some(
            (ep) =>
              ep.group === "nuko-shared" && ep.body.includes("service=Google, YouTube, Gmail"),
          ),
        ).toBe(true);

        // Round 4 fixes (S3, S4, S5, S10):
        // S3: `Don't use jwc@ for Clerk in the JWC account` keeps `account: "JWC"` and protects MWA Clerk rules.
        const jwcHandleCorr = parseMemoryCorrection("Don't use jwc@ for Clerk in the JWC account.");
        expect(jwcHandleCorr?.replacementScope).toMatchObject({ service: "Clerk", account: "JWC" });
        expect(
          memoryContradictsCorrection(
            "[Scope: service=Clerk; account=Miami Web AI (MWA)] Use jwc@ for Clerk.",
            jwcHandleCorr!,
          ),
        ).toBe(false);

        // S5: Multi-word service names ("App Store Connect account settings") do not extract "Connect" as an account.
        const ascMwa =
          "[Scope: service=App Store Connect; account=Miami Web AI (MWA)] Open App Store Connect in Ardia.";
        expect(evaluateMemoryScope(ascMwa, "Check App Store Connect account settings").status).toBe(
          "in_scope",
        );

        // S4 + S10: Documented Hindsight GET /memories/{id} shape (source_memories WITHOUT metadata, while
        // /recall's source_facts carries metadata): retiring a Clerk observation protects BOTH its Gmail
        // metadata source (even with `[Source: Julio]` header) AND an identical unscoped source fact.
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
                    text: "[Source: Julio] Use the ops@ Chrome profile for dashboard tasks.",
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
          "jwc",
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
        const group = `nuko-bot-${jwcBotId}`;
        const retiredSyncLine =
          "To sync wacli on Julio's MacBook Pro OLED, submit the nuko.wacli-sync job with `launchctl submit -l nuko.wacli-sync -o /tmp/wacli-sync.log -e /tmp/wacli-sync.log -- /opt/homebrew/bin/wacli sync --once --idle-exit 45s`.";
        const expiredOnlyLine =
          "Run `launchctl remove nuko.wacli-sync` before sending with wacli on the OLED.";
        const activeRule =
          "Do not run `wacli sync` in any form on Julio's OLED Mac, including through `launchctl submit -l nuko.wacli-sync`.";
        const resavedRule =
          "On Julio's OLED Mac, read wacli using `WACLI_READONLY=1 /opt/homebrew/bin/wacli ...`.";
        const futureInvalidRule =
          "Keep temporary wacli debug logging enabled until the future cutoff.";
        const sharedProhibition =
          "Shared policy: coordinate OLED wacli maintenance before restarting the daemon.";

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
          jwcBotId,
          julioMsg("wacli-stale-check", "How do we sync wacli on the OLED?"),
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
        expect(topOfTurn).toContain("coordinate OLED wacli maintenance");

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

  it.live(
    "automatic correction keeps valid wacli prohibition on continuous-sync updates, saves new facts beside it when unsure, and supports undo of auto-retirements",
    () =>
      Effect.gen(function* () {
        const graphiti = yield* graphitiFixture;
        const group = `nuko-bot-${jwcBotId}`;
        const validProhibition =
          "Do not run `wacli sync` in any form on Julio's OLED Mac, including through `launchctl submit -l nuko.wacli-sync`.";
        const oldPrescriptive =
          "To sync wacli on Julio's MacBook Pro OLED, submit the nuko.wacli-sync job with `launchctl submit -l nuko.wacli-sync -- /opt/homebrew/bin/wacli sync --once`.";

        graphiti.facts.set("nuko-shared", []);
        graphiti.facts.set(group, [
          {
            uuid: "edge-no-wacli-sync",
            fact: validProhibition,
            valid_at: "2026-12-07T00:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T00:00:00+00:00",
          },
          {
            uuid: "edge-old-submit-job",
            fact: oldPrescriptive,
            valid_at: "2026-12-02T17:13:00+00:00",
            invalid_at: null,
            created_at: "2026-12-02T17:13:00+00:00",
          },
        ]);

        const memory = BotMemory.make(
          { graphiti: graphiti.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );

        // 1. A related fact change ("continuous sync started") does NOT retire the rule.
        const statusUpdate = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText:
            "Since December 7, 2026, at 4 PM ET, continuous wacli sync has started on Julio's OLED Mac.",
          messageId: "wacli-fact-1",
          memory,
        });
        expect(statusUpdate.applied).toBe(false);
        expect(graphiti.ends).toEqual([]);

        // 2. A vague mode-change ("switched from manual to continuous") does NOT retire anything.
        const vagueSwitch = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "We switched wacli sync from manual to continuous on Julio's OLED Mac.",
          messageId: "wacli-fact-2",
          memory,
        });
        expect(vagueSwitch.applied).toBe(false);
        expect(graphiti.ends).toEqual([]);

        // 3. When unsure about the rejected term ("manual") but given a concrete new service,
        //    keep the old lines intact and save the new fact beside them.
        const unsureKeepOld = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText:
            "We switched wacli sync from manual to com.judiazm.wacli-sync on Julio's OLED Mac.",
          messageId: "wacli-fact-3",
          memory,
        });
        expect(unsureKeepOld.retired).toEqual([]);
        expect(graphiti.ends).toEqual([]);
        expect(unsureKeepOld.saved).toHaveLength(1);
        expect(unsureKeepOld.saved[0]).toContain("com.judiazm.wacli-sync");

        // 4. Even an explicit replacement of `nuko.wacli-sync` retires ONLY the old prescriptive
        //    `submit nuko.wacli-sync` rule and NEVER retires the `"Do not run wacli sync..."` prohibition!
        const explicitReplace = yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "Don't use nuko.wacli-sync, use com.judiazm.wacli-sync on the OLED.",
          messageId: "wacli-fact-4",
          memory,
        });
        expect(explicitReplace.applied).toBe(true);
        expect(graphiti.ends.map((e) => e.uuid)).toEqual(["edge-old-submit-job"]);
        expect(graphiti.ends.map((e) => e.uuid)).not.toContain("edge-no-wacli-sync");

        // 5. Cheap undo (F3 + F4): automatic retirement records the line, refuses to clear when the
        //    engine still recalls it as ended (F4), and clears once verified current.
        const retiredLog = getRecentAutoRetirements(jwcBotId);
        expect(retiredLog).toHaveLength(1);
        expect(retiredLog[0]?.memory).toBe("own");
        expect(retiredLog[0]?.text).toContain("launchctl submit -l nuko.wacli-sync");

        // Simulate Graphiti keeping the edge ended while Hindsight still holds an older un-ended copy ->
        // dual-engine recall must apply the same ended-suppression rules as turn recall, so undo
        // reports false & keeps the record instead of letting the old Hindsight copy mask Graphiti's end!
        graphiti.facts.set(group, [
          {
            uuid: "edge-old-submit-job",
            fact: oldPrescriptive,
            valid_at: "2026-12-02T17:13:00+00:00",
            invalid_at: "2026-12-07T21:29:00+00:00",
            created_at: "2026-12-02T17:13:00+00:00",
          },
        ]);
        const hsDualRestore = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            startHindsightObservationServer({
              results: [
                {
                  id: "hs-old-pre-end",
                  text: oldPrescriptive,
                  type: "world",
                  mentioned_at: "2026-12-04T15:57:00+00:00",
                },
              ],
              sources: {},
            }),
          ),
        );
        const dualRestoreMemory = BotMemory.make(
          { graphiti: graphiti.config, hindsight: hsDualRestore.config },
          () => Effect.succeed(botConfig),
          { background: inline },
        );
        // Simulate neither engine's search returning the new save on recall (Hindsight holds only the
        // old pre-end copy; Graphiti acknowledges the save but its search misses the new fact).
        const originalPush = hsDualRestore.results.push.bind(hsDualRestore.results);
        hsDualRestore.results.push = () => hsDualRestore.results.length;
        graphiti.setIndexing(false);
        const episodesBeforeBlocked = graphiti.episodes.length;
        const blockedRestore = yield* restoreAutoRetiredMemory({
          botThreadId: jwcBotId,
          retirementId: retiredLog[0]!.id,
          memory: dualRestoreMemory,
        });
        expect(blockedRestore.restored).toBe(false);
        expect(getRecentAutoRetirements(jwcBotId)).toHaveLength(1);
        // The blocked attempt still delivered the restored line to Graphiti.
        expect(graphiti.episodes.length).toBe(episodesBeforeBlocked + 1);
        const restoredEpisode = graphiti.episodes.at(-1)!.id;
        hsDualRestore.results.push = originalPush;
        graphiti.setIndexing(true);

        // Once search returns the restored line as current, from the episode the blocked attempt
        // delivered, undo succeeds and clears its record.
        graphiti.facts.set(group, [
          {
            uuid: "edge-old-submit-job-restored",
            fact: oldPrescriptive,
            valid_at: "2026-12-08T01:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-08T01:00:00+00:00",
            episodes: [restoredEpisode],
          },
        ]);
        const episodesBeforeRestore = graphiti.episodes.length;
        const restored = yield* restoreAutoRetiredMemory({
          botThreadId: jwcBotId,
          retirementId: retiredLog[0]!.id,
          memory,
        });
        expect(restored.restored).toBe(true);
        // The blocked attempt already delivered the line, so the retry sends no duplicate episode.
        expect(graphiti.episodes.length).toBe(episodesBeforeRestore);
        expect(
          graphiti.episodes.filter(({ body }) =>
            body.includes("launchctl submit -l nuko.wacli-sync"),
          ),
        ).toHaveLength(1);
        expect(getRecentAutoRetirements(jwcBotId)).toEqual([]);

        // F3: Metadata-scoped shared rule retired by correction keeps its recovered scope in the undo log & restore.
        graphiti.facts.set(group, []);
        graphiti.facts.set("nuko-shared", [
          {
            uuid: "edge-shared-meta-clerk",
            fact: "Use the ops@ Chrome profile for dashboard checks.",
            valid_at: "2026-12-07T00:00:00+00:00",
            invalid_at: null,
            created_at: "2026-12-07T00:00:00+00:00",
            episodes: ["ep-meta-1"],
            scopes: [{ service: "Clerk", machine: "OLED" }],
            sources: ["Julio"],
          },
        ]);
        yield* reconcileOwnerMemoryCorrection({
          botThreadId: jwcBotId,
          messageText: "For Clerk on the OLED, use Ardia instead of ops@ Chrome.",
          messageId: "wacli-f3-meta-undo",
          memory,
        });
        const metaRetired = getRecentAutoRetirements(jwcBotId);
        expect(metaRetired).toHaveLength(1);
        expect(metaRetired[0]?.memory).toBe("shared");
        expect(metaRetired[0]?.text).toContain("Scope: service=Clerk; machine=OLED");
        expect(metaRetired[0]?.text).toContain("Source: Julio");
      }),
  );
});
