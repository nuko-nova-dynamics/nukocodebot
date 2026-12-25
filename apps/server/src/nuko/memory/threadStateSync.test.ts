import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { DEFAULT_RSI_MEMORY_POLICY } from "@t3tools/contracts/nuko/rsi";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { detectClaimRelationship } from "../rsi/knowledge.ts";
import * as BotMemory from "./BotMemory.ts";
import { type EngineMemoryMatch, type MemoryEngine, mergeRecalls } from "./engines.ts";
import { graphitiEngine } from "./graphiti.ts";
import { attachOutboxStore, makeOutboxStore } from "./outbox.ts";
import { supersedesPendingState } from "./stateTransition.ts";
import {
  extractRunStateChange,
  makeThreadStateSyncState,
  resolveOwningBotsForThread,
  shouldSkipSyncedThread,
  type SyncRememberInput,
  syncBotThreadStatesPass,
  syncSaveId,
} from "./threadStateSync.ts";
import { makeTurnMemory } from "./turnMemory.ts";

const homeEnvId = EnvironmentId.make("env-laptop");
const laptopEnvId = EnvironmentId.make("00000000-0000-4000-8000-000000000001");
const churchProjectId = ProjectId.make("00000000-0000-4000-8000-000000000002");
const churchBotId = ThreadId.make("00000000-0000-4000-8000-000000000003");
const nicoBotId = ThreadId.make("bot-82051165");
const orchestratorThreadId = ThreadId.make("mcp:launch:training-orchestrator-468");

const churchBotConfig: ThreadBotConfig = {
  enabled: true,
  muteChildren: false,
  projects: [{ environmentId: laptopEnvId, projectId: churchProjectId }],
};

const nicoBotConfig: ThreadBotConfig = {
  enabled: true,
  muteChildren: true,
  chief: true,
  projects: [{ environmentId: laptopEnvId, projectId: churchProjectId }],
};

describe("stateTransition superseding", () => {
  it("supersedes older pending/excluded claims when a newer completed state shares domain anchors", () => {
    const oldSpectrumPending =
      "The Training orchestrator owns the setup of Cloudflare Spectrum for live ingest, which is not yet set up and costs $1 per GB with no usage included. (true since 2026-12-07 23:33 UTC)";
    const oldSandboxExcludes =
      "The approved acme-media-server-sandbox deployment excludes Cloudflare Spectrum, live ingest and Pro. (true since 2026-12-07 21:38 UTC)";
    const oldSandboxNoIngest = "Worker acme-media-server-sandbox will not handle live ingest.";
    const oldProWaiting =
      "Sam needs to convince Riley and justify the increase in cost for the Cloudflare Pro plan.";
    const oldProProposed =
      "The proposed live-class setup requires training.example.org to be on Cloudflare Pro or higher.";

    const proPurchased =
      "On Dec 7, 2026 at 6:32 PM ET, Sam bought Cloudflare Pro for the training.example.org zone on the church's account, billed annually ($240/yr).";
    const goLiveOutcome =
      '[Source: Thread "Acme Training orchestrator" on MacBook Pro laptop] Live classes now work from start to finish on acme-media-server-sandbox; Cloudflare Spectrum live ingest at live.training.example.org is live with a valid Let\'s Encrypt certificate.';
    const mayPurchase = "Cloudflare Pro for training.example.org was bought on May 5, 2026.";

    expect(supersedesPendingState(proPurchased, oldProWaiting)).toBe(true);
    expect(supersedesPendingState(proPurchased, oldProProposed)).toBe(true);
    expect(supersedesPendingState(mayPurchase, oldProProposed)).toBe(true);
    // Buying Pro alone must NOT falsely supersede Spectrum live-ingest setup.
    expect(supersedesPendingState(proPurchased, oldSpectrumPending)).toBe(false);

    // Going live with Spectrum + live ingest supersedes all three older pending/excluded claims.
    expect(supersedesPendingState(goLiveOutcome, oldSpectrumPending)).toBe(true);
    expect(supersedesPendingState(goLiveOutcome, oldSandboxExcludes)).toBe(true);
    expect(supersedesPendingState(goLiveOutcome, oldSandboxNoIngest)).toBe(true);

    // Unrelated work by the same orchestrator or conflicting environment qualifiers must NOT supersede.
    expect(
      supersedesPendingState(
        "The Training orchestrator deployed the upload processor.",
        oldSpectrumPending,
      ),
    ).toBe(false);
    expect(
      supersedesPendingState(
        "Production live ingest at live.training.example.org is live.",
        "Sandbox live ingest at live.training.example.org is not yet set up.",
      ),
    ).toBe(false);
    expect(
      supersedesPendingState(
        "Live ingest at live.training.example.org is live.",
        "The live.training.example.org certificate is not yet renewed.",
      ),
    ).toBe(false);

    // Knowledge contradiction detection also recognizes pending-vs-completed transitions.
    expect(detectClaimRelationship(oldSpectrumPending, goLiveOutcome)).toBe("contradiction");

    // Coexisting facts (earlier milestone or negated statement) must NOT supersede or contradict.
    expect(
      supersedesPendingState(
        "Cloudflare Spectrum was approved.",
        "Cloudflare Spectrum is not yet set up.",
      ),
    ).toBe(false);
    expect(
      detectClaimRelationship(
        "Cloudflare Spectrum is not yet set up.",
        "Cloudflare Spectrum was approved.",
      ),
    ).toBe("distinct");
    expect(
      supersedesPendingState(
        "Cloudflare Spectrum has not been deployed.",
        "Cloudflare Spectrum is not yet set up.",
      ),
    ).toBe(false);
    expect(
      supersedesPendingState(
        "No Cloudflare Spectrum updates were deployed.",
        "Cloudflare Spectrum is not yet deployed.",
      ),
    ).toBe(false);
    expect(
      supersedesPendingState(
        "Cloudflare Spectrum was probably deployed.",
        "Cloudflare Spectrum is not yet deployed.",
      ),
    ).toBe(false);
    expect(
      detectClaimRelationship(
        "Cloudflare Spectrum is not yet deployed. Cloudflare Pro is not yet purchased.",
        "Cloudflare Spectrum is live.",
      ),
    ).toBe("distinct");

    // Distinct domain subjects sharing only environment qualifier + generic noun ("API") must NOT supersede.
    expect(
      supersedesPendingState(
        "Staging billing API was deployed.",
        "Staging payments API is not yet deployed.",
      ),
    ).toBe(false);
    expect(
      supersedesPendingState(
        "Staging billing API was deployed.",
        "Staging billing API is not yet deployed.",
      ),
    ).toBe(true);
    expect(
      detectClaimRelationship(
        "Cloudflare Spectrum is not yet set up.",
        "Cloudflare Spectrum has not been deployed.",
      ),
    ).toBe("distinct");

    // Clause-level environment check: a production deploy must not supersede staging even if
    // another clause in the same note mentions staging.
    expect(
      supersedesPendingState(
        "Production deploy succeeded for app.example.com. Staging is not yet deployed.",
        "Staging deploy for app.example.com is not yet set up.",
      ),
    ).toBe(false);
    expect(
      detectClaimRelationship(
        "Staging deploy for app.example.com is not yet set up.",
        "Production deploy succeeded for app.example.com. Staging is not yet deployed.",
      ),
    ).toBe("distinct");

    // Standing conditional instructions are never treated as pending state claims.
    expect(
      supersedesPendingState(
        "Cloudflare Spectrum is set up and live.",
        "If Cloudflare Spectrum is not yet set up, use the fallback.",
      ),
    ).toBe(false);

    // Exact single-subject transitions supersede the matching pending claim.
    expect(supersedesPendingState("Spectrum is live.", "Spectrum is not yet live.")).toBe(true);
    expect(
      supersedesPendingState("Cloudflare Spectrum is live.", "Spectrum is not yet live."),
    ).toBe(true);

    // Explicit identifiers (PR / issue numbers) must agree when both claims contain them.
    expect(
      supersedesPendingState(
        "Acme live viewer counts PR #622 was merged.",
        "Acme live viewer counts PR #621 is not yet merged.",
      ),
    ).toBe(false);
    expect(
      supersedesPendingState(
        "Acme live viewer counts PR #622 was merged.",
        "Acme live viewer counts PR #622 is not yet merged.",
      ),
    ).toBe(true);

    // Mixed note carrying both an unaffected fact and a resolved pending clause:
    // supersedesPendingState stays false (so RSI doesn't contradict the whole note), while
    // recall trims only the resolved pending clause and preserves the unaffected fact.
    const mixedNote =
      "Cloudflare Pro was purchased yesterday for training.example.org. Cloudflare Spectrum for live ingest is not yet set up.";
    expect(
      supersedesPendingState(
        "Cloudflare Spectrum live ingest at live.training.example.org is live.",
        mixedNote,
      ),
    ).toBe(false);
    const mixedMerged = mergeRecalls(
      [
        {
          groups: [
            [
              {
                engine: "hindsight",
                memory: "own",
                bot: churchBotId,
                text: mixedNote,
                observedAt: Date.parse("2026-12-07T23:33:00.000Z"),
                reportedAt: Date.parse("2026-12-07T23:33:00.000Z"),
              },
              {
                engine: "hindsight",
                memory: "own",
                bot: churchBotId,
                text: "Cloudflare Spectrum live ingest at live.training.example.org is live.",
                observedAt: Date.parse("2026-12-08T01:58:00.000Z"),
                reportedAt: Date.parse("2026-12-08T01:58:00.000Z"),
              },
            ],
          ],
          unavailable: [],
          down: false,
        },
      ],
      "current",
      undefined,
      Date.parse("2026-12-08T02:00:00.000Z"),
    );
    expect(mixedMerged.matches).toHaveLength(2);
    expect(mixedMerged.matches.some((m) => m.text.includes("Cloudflare Pro was purchased"))).toBe(
      true,
    );
    expect(mixedMerged.matches.some((m) => m.text.includes("not yet set up"))).toBe(false);
  });

  it("respects original completion timestamps over delayed ingestion and ignores future-valid completions", () => {
    const nowMs = Date.parse("2026-12-08T02:30:00.000Z");

    // Delayed ingestion: go-live occurred at 01:00Z (ingested at 02:30Z), rollback occurred at 01:15Z.
    // The delayed go-live MUST NOT supersede the newer rollback.
    const delayedGoLiveVsRollback = mergeRecalls(
      [
        {
          groups: [
            [
              {
                engine: "hindsight",
                memory: "own",
                bot: churchBotId,
                text: "Cloudflare Spectrum live ingest is not yet set up after rollback.",
                observedAt: Date.parse("2026-12-08T01:15:00.000Z"),
                reportedAt: Date.parse("2026-12-08T01:15:00.000Z"),
              },
              {
                engine: "hindsight",
                memory: "own",
                bot: churchBotId,
                text: "Cloudflare Spectrum live ingest is live.",
                observedAt: Date.parse("2026-12-08T01:00:00.000Z"),
                reportedAt: Date.parse("2026-12-08T02:30:00.000Z"),
              },
            ],
          ],
          unavailable: [],
          down: false,
        },
      ],
      "current",
      undefined,
      nowMs,
    );
    expect(delayedGoLiveVsRollback.matches.some((m) => m.text.includes("not yet set up"))).toBe(
      true,
    );

    // Future-valid completion (validFrom tomorrow) MUST NOT suppress a current pending fact.
    const futureValidVsCurrent = mergeRecalls(
      [
        {
          groups: [
            [
              {
                engine: "graphiti",
                memory: "own",
                bot: churchBotId,
                text: "Cloudflare Spectrum live ingest is not yet set up.",
                observedAt: Date.parse("2026-12-08T01:00:00.000Z"),
                reportedAt: Date.parse("2026-12-08T01:00:00.000Z"),
              },
              {
                engine: "graphiti",
                memory: "own",
                bot: churchBotId,
                text: "Cloudflare Spectrum live ingest is live.",
                validFrom: Date.parse("2026-12-10T00:00:00.000Z"),
                observedAt: Date.parse("2026-12-10T00:00:00.000Z"),
                reportedAt: Date.parse("2026-12-08T02:00:00.000Z"),
              },
            ],
          ],
          unavailable: [],
          down: false,
        },
      ],
      "current",
      (match) => match.validFrom === undefined || match.validFrom <= nowMs,
      nowMs,
    );
    expect(futureValidVsCurrent.matches).toHaveLength(1);
    expect(futureValidVsCurrent.matches[0]?.text).toContain("not yet set up");
  });
});

describe("extractRunStateChange & thread ownership", () => {
  it("extracts concise state changes, skips waiting chatter and secrets, and routes to specialist Bot", () => {
    const extracted = extractRunStateChange({
      threadTitle: "Acme Training orchestrator: build the courses module (issue #468)",
      machineLabel: "Alex's MacBook Pro laptop Touch",
      completedAt: "2026-12-08T01:58:33.110Z",
      userMessages: ["Approved, deploy sandbox live"],
      finalAssistantMessage:
        "Live classes now work from start to finish on the test site. The sandbox server acme-media-server-sandbox is redeployed with the live container and Cloudflare Spectrum live ingest at live.training.example.org has a valid Let's Encrypt certificate.",
    });
    expect(extracted).toContain(
      '[Source: Thread "Acme Training orchestrator: build the courses module (issue #468)" on Alex\'s MacBook Pro laptop Touch]',
    );
    expect(extracted).toContain("live.training.example.org");

    // Pure polling/waiting chatter is skipped.
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: [],
        finalAssistantMessage:
          "Still building. I'll check again every 30 seconds for up to 8 minutes.",
      }),
    ).toBeNull();

    // Non-affirmative replies, speculative checks, and negative answers to questions are skipped.
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: [],
        finalAssistantMessage: "I’ll check whether Cloudflare Pro was purchased.",
      }),
    ).toBeNull();
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: ["Was Cloudflare Pro purchased?"],
        finalAssistantMessage: "No.",
      }),
    ).toBeNull();
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: ["Has Spectrum been deployed?"],
        finalAssistantMessage: "Yes, I’ll check whether Spectrum is deployed.",
      }),
    ).toBeNull();
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: [],
        finalAssistantMessage: "Yes, Cloudflare Spectrum is probably deployed.",
      }),
    ).toBeNull();
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: [],
        finalAssistantMessage: "No Cloudflare Spectrum updates were deployed.",
      }),
    ).toBeNull();
    // Preserves issue/PR number markers while stripping Markdown headings.
    const extractedPr = extractRunStateChange({
      threadTitle: "Acme Training orchestrator",
      completedAt: "2026-12-08T01:14:00.000Z",
      userMessages: [],
      finalAssistantMessage: "## Update\nMerged #622 for Acme live viewer counts.",
    });
    expect(extractedPr).toContain("Merged #622 for Acme live viewer counts.");
    expect(extractedPr).not.toContain("##");
    expect(
      supersedesPendingState(extractedPr!, "Acme live viewer counts PR #621 is not yet merged."),
    ).toBe(false);
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: ["Was Cloudflare Pro purchased?"],
        finalAssistantMessage: "Yes, done.",
      }),
    ).toContain("Was Cloudflare Pro purchased: Yes, done.");
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: ["Was Cloudflare Spectrum deployed?"],
        finalAssistantMessage: "Confirmed.",
      }),
    ).toContain("Was Cloudflare Spectrum deployed: Confirmed.");
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: ["Was Cloudflare Spectrum deployed?"],
        finalAssistantMessage: "Yes, deployed.",
      }),
    ).toContain("Was Cloudflare Spectrum deployed: Yes, deployed.");
    // Preserves bullet-item boundaries when Markdown list items omit terminal punctuation.
    const bulletExtracted = extractRunStateChange({
      threadTitle: "Acme Training orchestrator",
      completedAt: "2026-12-08T01:14:00.000Z",
      userMessages: [],
      finalAssistantMessage:
        "- Cloudflare Spectrum is deployed\n- Cloudflare Pro is not yet purchased",
    });
    expect(bulletExtracted).toContain("Cloudflare Spectrum is deployed");
    expect(bulletExtracted).not.toContain("not yet purchased");

    // Bare subject-free confirmations without a user prompt are skipped.
    expect(
      extractRunStateChange({
        threadTitle: "Acme Training orchestrator",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: [],
        finalAssistantMessage: "Confirmed.",
      }),
    ).toBeNull();

    // Secret-bearing output is never saved.
    expect(
      extractRunStateChange({
        threadTitle: "Deploy",
        completedAt: "2026-12-08T01:14:00.000Z",
        userMessages: [],
        finalAssistantMessage:
          "Deployed using CLOUDFLARE_API_TOKEN=sk-proj-secret1234567890abcdef.",
      }),
    ).toBeNull();

    // Specialist Bot owns the project thread ahead of chief Bot.
    const owners = resolveOwningBotsForThread({
      bots: [
        {
          id: nicoBotId,
          title: "Nico",
          providerInstanceId: ProviderInstanceId.make("claude"),
          botConfig: nicoBotConfig,
        },
        {
          id: churchBotId,
          title: "Acme",
          providerInstanceId: ProviderInstanceId.make("claude"),
          botConfig: churchBotConfig,
        },
      ],
      environmentId: laptopEnvId,
      homeEnvironmentId: homeEnvId,
      projectId: churchProjectId,
    });
    expect(owners.map((b) => b.id)).toEqual([churchBotId]);

    expect(
      shouldSkipSyncedThread({
        environmentId: laptopEnvId,
        threadId: ThreadId.make("sol-r1"),
        title: "Sol review round 1: PR #639",
      }),
    ).toBe(true);
    expect(
      shouldSkipSyncedThread({
        environmentId: laptopEnvId,
        threadId: ThreadId.make("sub-1"),
        title: "Wire Formación events",
        relationshipToParent: "subagent",
      }),
    ).toBe(true);
    expect(
      shouldSkipSyncedThread({
        environmentId: laptopEnvId,
        threadId: ThreadId.make("remote-bot-1"),
        title: "Remote Bot",
        nukoBot: true,
      }),
    ).toBe(true);
  });
});

describe("end-to-end unwatched orchestrator sync + recall superseding (Dec 7-8 Acme replay)", () => {
  it.effect(
    "syncs a completed linked orchestrator go-live into the owning Bot's memory and ranks it ahead of stale pending lines",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));

        // In-memory store backing a fake dual-engine (Graphiti + Hindsight) recall/save setup.
        const graphitiFacts: EngineMemoryMatch[] = [
          {
            engine: "graphiti",
            memory: "own",
            bot: churchBotId,
            text: "The Training orchestrator owns the setup of Cloudflare Spectrum for live ingest, which is not yet set up and costs $1 per GB with no usage included. (true since 2026-12-07 23:33 UTC)",
            reportedAt: Date.parse("2026-12-07T23:33:36.000Z"),
            observedAt: Date.parse("2026-12-07T23:33:21.000Z"),
            validFrom: Date.parse("2026-12-07T23:33:21.000Z"),
          },
          {
            engine: "graphiti",
            memory: "own",
            bot: churchBotId,
            text: "The approved acme-media-server-sandbox deployment excludes Cloudflare Spectrum, live ingest and Pro. (true since 2026-12-07 21:38 UTC)",
            reportedAt: Date.parse("2026-12-07T21:39:13.000Z"),
            observedAt: Date.parse("2026-12-07T21:38:40.000Z"),
            validFrom: Date.parse("2026-12-07T21:38:40.000Z"),
          },
        ];
        const hindsightFacts: EngineMemoryMatch[] = [
          {
            engine: "hindsight",
            memory: "own",
            bot: churchBotId,
            text: "Worker acme-media-server-sandbox will not handle live ingest.",
            reportedAt: Date.parse("2026-12-07T21:38:29.000Z"),
            observedAt: Date.parse("2026-12-07T21:38:29.000Z"),
          },
        ];

        const graphitiEngine: MemoryEngine = {
          name: "graphiti",
          recall: () => Effect.succeed({ groups: [graphitiFacts], unavailable: [], down: false }),
          save: (bot, memory, text, _botName, _saveId, _until, options) =>
            Effect.sync(() => {
              const at =
                options?.occurredAt !== undefined
                  ? Date.parse(options.occurredAt)
                  : Date.parse("2026-12-08T02:00:00.000Z");
              // Append at the END of the group (worst raw rank) to prove superseding promotes it ahead of older lines.
              graphitiFacts.push({
                engine: "graphiti",
                memory,
                bot,
                text,
                reportedAt: Date.parse("2026-12-08T02:00:00.000Z"),
                observedAt: at,
                validFrom: at,
              });
              return true;
            }),
        };
        const hindsightEngine: MemoryEngine = {
          name: "hindsight",
          recall: () => Effect.succeed({ groups: [hindsightFacts], unavailable: [], down: false }),
          save: (bot, memory, text, _botName, _saveId, _until, options) =>
            Effect.sync(() => {
              const at =
                options?.occurredAt !== undefined
                  ? Date.parse(options.occurredAt)
                  : Date.parse("2026-12-08T02:00:00.000Z");
              hindsightFacts.push({
                engine: "hindsight",
                memory,
                bot,
                text,
                reportedAt: Date.parse("2026-12-08T02:00:00.000Z"),
                observedAt: at,
              });
              return true;
            }),
        };

        const memory = BotMemory.make({}, () => Effect.succeed(churchBotConfig), {
          engines: [hindsightEngine, graphitiEngine],
          background: (write) => write,
        });

        // BEFORE sync: the old pending/excluded lines appear as current.
        const before = yield* memory.recall(
          churchBotId,
          "Cloudflare Pro churchtraining Spectrum purchased live",
        );
        expect(before.matches.every((m) => m.stale === undefined)).toBe(true);
        expect(before.matches[0]?.text).toContain("excludes Cloudflare Spectrum, live ingest");

        // Linked orchestrator on laptop Mac (NOT watched by Acme Bot anymore) completed a go-live run.
        let readCalls = 0;
        const forwarding = {
          call: () =>
            Effect.succeed({
              projectId: churchProjectId,
              currentThreadId: null,
              threads: [
                {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Acme Training orchestrator: build the courses module (issue #468)",
                  updatedAt: "2026-12-08T01:58:40.000Z",
                  relationshipToParent: null,
                  archived: false,
                },
              ],
              nextCursor: null,
              total: 1,
            }) as never,
          readThread: () => {
            readCalls += 1;
            return Effect.succeed({
              thread: {
                threadId: orchestratorThreadId,
                projectId: churchProjectId,
                title: "Acme Training orchestrator: build the courses module (issue #468)",
                updatedAt: "2026-12-08T01:58:40.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: [
                {
                  runId: RunId.make("run:orch:340"),
                  ordinal: 340,
                  status: "completed",
                  completedAt: "2026-12-08T01:58:33.110Z",
                },
              ],
              items: [
                {
                  itemId: "item-u-340",
                  position: 1,
                  runId: RunId.make("run:orch:340"),
                  type: "user_message",
                  text: "Approved, turn on live classes on sandbox.",
                  textTruncated: false,
                },
                {
                  itemId: "item-a-340",
                  position: 2,
                  runId: RunId.make("run:orch:340"),
                  type: "assistant_message",
                  text: "Live classes now work from start to finish on acme-media-server-sandbox. Cloudflare Spectrum live ingest at live.training.example.org is live with a valid Let's Encrypt certificate.",
                  textTruncated: false,
                },
              ],
              earlierPosition: null,
            }) as never;
          },
        };

        const syncState = makeThreadStateSyncState();
        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: churchBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({ botThreadId, text, saveId, occurredAt }: SyncRememberInput) =>
            memory
              .remember(botThreadId, text, saveId, undefined, { occurredAt, durable: true })
              .pipe(
                Effect.as(true),
                Effect.catchCause(() => Effect.succeed(false)),
              ),
          linked: {
            forwarding: forwarding as never,
            links: {
              list: Effect.succeed([
                {
                  environmentId: laptopEnvId,
                  label: "Alex's MacBook Pro laptop Touch",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        // Run silent sync pass: captures the go-live state change without waking the Bot.
        const firstPass = yield* syncBotThreadStatesPass(deps, syncState);
        expect(firstPass.synced).toBe(1);
        expect(readCalls).toBe(1);

        // Second pass with unchanged thread updatedAt is a complete no-op (zero reads, zero writes).
        const secondPass = yield* syncBotThreadStatesPass(deps, syncState);
        expect(secondPass.synced).toBe(0);
        expect(readCalls).toBe(1);

        // AFTER sync (even <24h later, at 4:37 PM ET on Dec 8!):
        yield* TestClock.setTime(Date.parse("2026-12-08T21:37:35.000Z"));

        // 1. Explicit t3_bot_recall ranks the synced go-live fact FIRST as current,
        //    and demotes all three stale pending/excluded lines to stale: "ended" at the bottom.
        const after = yield* memory.recall(
          churchBotId,
          "Cloudflare Pro churchtraining Spectrum purchased live",
        );
        expect(after.matches[0]?.stale).toBeUndefined();
        expect(after.matches[0]?.text).toContain("live.training.example.org is live");
        const staleLines = after.matches.filter((m) => m.stale === "ended");
        expect(staleLines.length).toBe(3);
        expect(staleLines.some((m) => m.text.includes("not yet set up"))).toBe(true);
        expect(staleLines.some((m) => m.text.includes("excludes Cloudflare Spectrum"))).toBe(true);
        expect(staleLines.some((m) => m.text.includes("will not handle live ingest"))).toBe(true);

        // With includeStale: false, only the current go-live fact is returned.
        const currentOnly = yield* memory.recall(
          churchBotId,
          "Cloudflare Pro churchtraining Spectrum purchased live",
          undefined,
          { includeStale: false },
        );
        expect(currentOnly.matches).toHaveLength(1);
        expect(currentOnly.matches[0]?.text).toContain("live.training.example.org is live");

        // 2. Top-of-turn recall (both default and RSI policy paths) injects ONLY the live fact
        //    and drops the superseded "not yet set up" line.
        const turnMsg = {
          id: MessageId.make("m-dec8-live"),
          role: "user" as const,
          text: "Didn't we set up Cloudflare Spectrum live ingest on live.training.example.org?",
          runId: null,
          streaming: false,
          createdBy: "user" as const,
          creationSource: "web" as const,
        };
        const turnDefault = makeTurnMemory(
          {},
          { engines: [hindsightEngine, graphitiEngine], background: (w) => w },
        );
        const defaultPrompt = yield* turnDefault(churchBotId, turnMsg, [turnMsg], "Base prompt");
        expect(defaultPrompt).toContain("live.training.example.org is live");
        expect(defaultPrompt).not.toContain("not yet set up");
        expect(defaultPrompt).not.toContain("excludes Cloudflare Spectrum");

        const turnRsi = makeTurnMemory(
          {},
          {
            engines: [hindsightEngine, graphitiEngine],
            background: (w) => w,
            policy: DEFAULT_RSI_MEMORY_POLICY,
          },
        );
        const rsiPrompt = yield* turnRsi(churchBotId, turnMsg, [turnMsg], "Base prompt");
        expect(rsiPrompt).toContain("live.training.example.org is live");
        expect(rsiPrompt).not.toContain("not yet set up");
        expect(rsiPrompt).not.toContain("excludes Cloudflare Spectrum");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "does not advance watermark when memory save fails transiently so next pass retries",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));
        let failSave = true;
        const saved: string[] = [];

        const forwarding = {
          call: () =>
            Effect.succeed({
              projectId: churchProjectId,
              currentThreadId: null,
              threads: [
                {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Acme Training orchestrator",
                  updatedAt: "2026-12-08T01:58:40.000Z",
                  relationshipToParent: null,
                  archived: false,
                },
              ],
              nextCursor: null,
              total: 1,
            }) as never,
          readThread: () =>
            Effect.succeed({
              thread: {
                threadId: orchestratorThreadId,
                projectId: churchProjectId,
                title: "Acme Training orchestrator",
                updatedAt: "2026-12-08T01:58:40.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: [
                {
                  runId: RunId.make("run:orch:340"),
                  ordinal: 340,
                  status: "completed",
                  completedAt: "2026-12-08T01:58:33.110Z",
                },
              ],
              items: [
                {
                  itemId: "item-a-340",
                  position: 1,
                  runId: RunId.make("run:orch:340"),
                  type: "assistant_message",
                  text: "Cloudflare Pro for training.example.org was purchased and live.training.example.org is live.",
                  textTruncated: false,
                },
              ],
              earlierPosition: null,
            }) as never,
        };

        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: churchBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({ text }: SyncRememberInput) =>
            Effect.sync(() => {
              if (failSave) return false;
              saved.push(text);
              return true;
            }),
          linked: {
            forwarding,
            links: {
              list: Effect.succeed([
                {
                  environmentId: laptopEnvId,
                  label: "laptop Mac",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        const state = makeThreadStateSyncState();
        const first = yield* syncBotThreadStatesPass(deps, state);
        expect(first.synced).toBe(0);
        expect(saved).toHaveLength(0);

        failSave = false;
        const second = yield* syncBotThreadStatesPass(deps, state);
        expect(second.synced).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toContain("live.training.example.org is live");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "local sync processes intermediate completed runs in ordinal order without crowding from unowned threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));

        const localProjectId = ProjectId.make("proj-local-acme");
        const otherProjectId = ProjectId.make("proj-unowned");
        const localBotConfig: ThreadBotConfig = {
          enabled: true,
          muteChildren: false,
          projects: [{ environmentId: homeEnvId, projectId: localProjectId }],
        };

        // Insert 1,050 older unowned runs to prove SQL ownership filtering prevents crowding.
        for (let i = 0; i < 1_050; i += 1) {
          const tid = `unowned-thread-${i}`;
          const ts = DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-12-08T00:10:00.000Z") + i * 1_000),
          );
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES (${tid}, ${otherProjectId}, ${`Other ${i}`}, 'claude', 'full-access', 'default', ${ts}, ${ts}, ${JSON.stringify({ lineage: {} })})
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES (${`run-unowned-${i}`}, ${tid}, 1, 'claude', 'completed', ${ts}, ${ts}, '{}')
          `;
        }

        // Owned thread completed TWO runs between polls: run 1 = go-live, run 2 = routine follow-up.
        const ownedThread = ThreadId.make("local-owned-1");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${ownedThread}, ${localProjectId}, 'Local Acme deploy', 'claude', 'full-access', 'default', '2026-12-08T01:20:00.000Z', '2026-12-08T01:40:00.000Z', ${JSON.stringify({ lineage: {} })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES
            ('run-1', ${ownedThread}, 1, 'claude', 'completed', '2026-12-08T01:25:00.000Z', '2026-12-08T01:30:00.000Z', '{}'),
            ('run-2', ${ownedThread}, 2, 'claude', 'completed', '2026-12-08T01:35:00.000Z', '2026-12-08T01:40:00.000Z', '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES
            ('msg-1', ${ownedThread}, 'run-1', 'assistant', 0, '2026-12-08T01:30:00.000Z', '2026-12-08T01:30:00.000Z', ${JSON.stringify({ text: "Cloudflare Spectrum live ingest at live.training.example.org is live." })}),
            ('msg-2', ${ownedThread}, 'run-2', 'assistant', 0, '2026-12-08T01:40:00.000Z', '2026-12-08T01:40:00.000Z', ${JSON.stringify({ text: "Sure, happy to help anytime!" })})
        `;

        const saved: Array<{ readonly text: string; readonly occurredAt: string }> = [];
        const pass = yield* syncBotThreadStatesPass({
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: localBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({ text, occurredAt }) =>
            Effect.sync(() => {
              saved.push({ text, occurredAt });
              return true;
            }),
        });

        expect(pass.synced).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0]?.text).toContain("live.training.example.org is live");
        expect(saved[0]?.occurredAt).toBe("2026-12-08T01:30:00.000Z");

        // Verify a transient SQL error reading local messages preserves the watermark for retry.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('run-3', ${ownedThread}, 3, 'claude', 'completed', '2026-12-08T01:50:00.000Z', '2026-12-08T01:55:00.000Z', '{}')
        `;
        yield* sql`DROP TABLE orchestration_v2_projection_messages`;
        const failedReadPass = yield* syncBotThreadStatesPass({
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: localBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: () => Effect.succeed(true),
        });
        expect(failedReadPass.synced).toBe(0);
        const wm = yield* sql<{ readonly last_run_ordinal: number }>`
          SELECT last_run_ordinal FROM nuko_bot_thread_memory_sync WHERE thread_id = ${ownedThread}
        `;
        expect(wm[0]?.last_run_ordinal).toBe(2);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "linked sync pages backward, reads truncated reply continuations, skips remote Bots, and never checkpoints uninspected runs",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));
        const remoteBotThreadId = ThreadId.make("remote-bot-thread");
        let allowBackPage = false;

        const forwarding = {
          call: () =>
            Effect.succeed({
              projectId: churchProjectId,
              currentThreadId: null,
              threads: [
                {
                  threadId: remoteBotThreadId,
                  projectId: churchProjectId,
                  title: "Remote Acme Bot",
                  updatedAt: "2026-12-08T01:59:00.000Z",
                  nukoBot: true,
                  relationshipToParent: null,
                },
                {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Acme Training orchestrator",
                  updatedAt: "2026-12-08T01:58:40.000Z",
                  relationshipToParent: null,
                },
              ],
              nextCursor: null,
              total: 2,
            }) as never,
          readThread: (_scope: unknown, _env: unknown, input: Record<string, unknown>) => {
            expect(input.threadId).not.toBe(remoteBotThreadId);
            if (input.itemId === "item-run-10" && input.textOffset === 50) {
              return Effect.succeed({
                thread: {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Acme Training orchestrator",
                  updatedAt: "2026-12-08T01:58:40.000Z",
                  activeRunId: null,
                  relationshipToParent: null,
                  archived: false,
                },
                recentRuns: [],
                items: [
                  {
                    itemId: "item-run-10",
                    position: 2,
                    runId: RunId.make("run:10"),
                    type: "assistant_message",
                    text: " Cloudflare Spectrum live ingest at live.training.example.org is live.",
                    textTruncated: false,
                    nextTextOffset: null,
                  },
                ],
                earlierPosition: null,
              }) as never;
            }
            if (input.beforePosition === 5) {
              if (!allowBackPage) return Effect.fail("transient peer error") as never;
              return Effect.succeed({
                thread: {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Acme Training orchestrator",
                  updatedAt: "2026-12-08T01:58:40.000Z",
                  activeRunId: null,
                  relationshipToParent: null,
                  archived: false,
                },
                recentRuns: [],
                items: [
                  {
                    itemId: "item-run-10",
                    position: 2,
                    runId: RunId.make("run:10"),
                    type: "assistant_message",
                    text: "Finished the verification steps for sandbox deploy.",
                    textTruncated: true,
                    nextTextOffset: 50,
                  },
                ],
                earlierPosition: null,
              }) as never;
            }
            return Effect.succeed({
              thread: {
                threadId: orchestratorThreadId,
                projectId: churchProjectId,
                title: "Acme Training orchestrator",
                updatedAt: "2026-12-08T01:58:40.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: [
                {
                  runId: RunId.make("run:10"),
                  ordinal: 10,
                  status: "completed",
                  completedAt: "2026-12-08T01:50:00.000Z",
                },
                {
                  runId: RunId.make("run:11"),
                  ordinal: 11,
                  status: "completed",
                  completedAt: "2026-12-08T01:58:00.000Z",
                },
              ],
              items: [
                {
                  itemId: "item-run-11",
                  position: 6,
                  runId: RunId.make("run:11"),
                  type: "assistant_message",
                  text: "Sounds good, standing by.",
                  textTruncated: false,
                },
              ],
              earlierPosition: 5,
            }) as never;
          },
        };

        const saved: string[] = [];
        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: churchBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({ text }: { readonly text: string }) =>
            Effect.sync(() => {
              saved.push(text);
              return true;
            }),
          linked: {
            forwarding: forwarding as never,
            links: {
              list: Effect.succeed([
                {
                  environmentId: laptopEnvId,
                  label: "laptop Mac",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        // Pass 1: backward page for run 10 fails -> watermark MUST NOT advance past run 10.
        const state = makeThreadStateSyncState();
        const first = yield* syncBotThreadStatesPass(deps, state);
        expect(first.synced).toBe(0);
        expect(saved).toHaveLength(0);

        // Pass 2: clear peer backoff and let backward page + continuation succeed -> run 10 outcome is synced.
        state.peerBackoff.clear();
        allowBackPage = true;
        const second = yield* syncBotThreadStatesPass(deps, state);
        expect(second.synced).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toContain("live.training.example.org is live");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "Graphiti-only durable remember stages the episode in SQLite outbox before advancing the watermark",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));
        const store = yield* makeOutboxStore();
        let failOutboxAdd = true;
        yield* attachOutboxStore({
          ...store,
          add: (engine, destination, items) =>
            failOutboxAdd ? Effect.succeed(false) : store.add(engine, destination, items),
        });

        const gEngine = graphitiEngine({
          url: new URL("http://127.0.0.1:1/"),
          key: Redacted.make("test-key"),
        });
        const memory = BotMemory.make({}, () => Effect.succeed(churchBotConfig), {
          engines: [gEngine],
        });

        const forwarding = {
          call: () =>
            Effect.succeed({
              projectId: churchProjectId,
              currentThreadId: null,
              threads: [
                {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Acme Training orchestrator",
                  updatedAt: "2026-12-08T01:58:40.000Z",
                  relationshipToParent: null,
                },
              ],
              nextCursor: null,
              total: 1,
            }) as never,
          readThread: () =>
            Effect.succeed({
              thread: {
                threadId: orchestratorThreadId,
                projectId: churchProjectId,
                title: "Acme Training orchestrator",
                updatedAt: "2026-12-08T01:58:40.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: [
                {
                  runId: RunId.make("run:340"),
                  ordinal: 340,
                  status: "completed",
                  completedAt: "2026-12-08T01:58:33.110Z",
                },
              ],
              items: [
                {
                  itemId: "item-340",
                  position: 1,
                  runId: RunId.make("run:340"),
                  type: "assistant_message",
                  text: "Cloudflare Spectrum live ingest at live.training.example.org is live.",
                  textTruncated: false,
                },
              ],
              earlierPosition: null,
            }) as never,
        };

        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: churchBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({
            botThreadId,
            text,
            saveId,
            occurredAt,
          }: {
            readonly botThreadId: ThreadId;
            readonly text: string;
            readonly saveId: string;
            readonly occurredAt: string;
          }) =>
            memory
              .remember(botThreadId, text, saveId, undefined, { occurredAt, durable: true })
              .pipe(
                Effect.as(true),
                Effect.catchCause(() => Effect.succeed(false)),
              ),
          linked: {
            forwarding: forwarding as never,
            links: {
              list: Effect.succeed([
                {
                  environmentId: laptopEnvId,
                  label: "laptop Mac",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        const state = makeThreadStateSyncState();
        // 1. Outbox SQLite add fails -> watermark MUST NOT advance.
        const failedPass = yield* syncBotThreadStatesPass(deps, state);
        expect(failedPass.synced).toBe(0);
        const wmBefore = yield* sql<{ readonly last_run_ordinal: number }>`
          SELECT last_run_ordinal FROM nuko_bot_thread_memory_sync
        `;
        expect(wmBefore).toHaveLength(0);

        // 2. Outbox SQLite add succeeds -> episode is durably in nuko_memory_outbox with stable ID & occurredAt.
        failOutboxAdd = false;
        const okPass = yield* syncBotThreadStatesPass(deps, state);
        expect(okPass.synced).toBe(1);
        const expectedEpisodeId = `saved-${churchBotId}-${syncSaveId(churchBotId, laptopEnvId, orchestratorThreadId, 340)}`;
        const outboxRows = yield* sql<{ readonly id: string; readonly item_json: string }>`
          SELECT id, item_json FROM nuko_memory_outbox WHERE id = ${expectedEpisodeId}
        `;
        expect(outboxRows).toHaveLength(1);
        expect(JSON.parse(outboxRows[0]!.item_json).at).toBe("2026-12-08T01:58:33.110Z");
        const wmAfter = yield* sql<{ readonly last_run_ordinal: number }>`
          SELECT last_run_ordinal FROM nuko_bot_thread_memory_sync
        `;
        expect(wmAfter[0]?.last_run_ordinal).toBe(340);

        // 3. Even when another saver succeeds, durable remember MUST fail if any saver rejects staging.
        const dualMemory = BotMemory.make({}, () => Effect.succeed(churchBotConfig), {
          engines: [
            {
              name: "hindsight",
              recall: () => Effect.succeed({ groups: [], unavailable: [], down: false }),
              save: () => Effect.succeed(true),
            },
            {
              name: "graphiti",
              recall: () => Effect.succeed({ groups: [], unavailable: [], down: false }),
              save: () => Effect.succeed(false),
            },
          ],
        });
        const dualResult = yield* dualMemory
          .remember(
            churchBotId,
            "Cloudflare Spectrum live ingest is live.",
            "dual-save-1",
            undefined,
            {
              durable: true,
            },
          )
          .pipe(Effect.result);
        expect(dualResult._tag).toBe("Failure");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "linked discovery times out a hung peer and rotates discovery across projects and pages",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));
        const hungEnvId = EnvironmentId.make("env-hung-peer");
        const projA = ProjectId.make("proj-a");
        const projB = ProjectId.make("proj-b");
        const multiProjectBot: ThreadBotConfig = {
          enabled: true,
          muteChildren: false,
          projects: [
            { environmentId: hungEnvId, projectId: projA },
            { environmentId: laptopEnvId, projectId: projB },
          ],
        };

        const seenCursors: number[] = [];
        const forwarding = {
          call: (
            _scope: unknown,
            _tool: unknown,
            envId: EnvironmentId,
            args: Record<string, unknown>,
          ) => {
            if (envId === hungEnvId) return Effect.never as never;
            const cursor = (args.cursor as number | undefined) ?? 0;
            seenCursors.push(cursor);
            return Effect.succeed({
              projectId: projB,
              currentThreadId: null,
              threads:
                cursor === 0
                  ? [
                      {
                        threadId: ThreadId.make("page-1-thread"),
                        projectId: projB,
                        title: "Page 1 thread",
                        updatedAt: "2026-12-08T01:58:00.000Z",
                        relationshipToParent: null,
                      },
                    ]
                  : [
                      {
                        threadId: ThreadId.make("page-2-thread"),
                        projectId: projB,
                        title: "Page 2 thread",
                        updatedAt: "2026-12-08T01:55:00.000Z",
                        relationshipToParent: null,
                      },
                    ],
              nextCursor: cursor === 0 ? 15 : null,
              total: 2,
            }) as never;
          },
          readThread: (_scope: unknown, _envId: EnvironmentId, input: Record<string, unknown>) =>
            Effect.succeed({
              thread: {
                threadId: input.threadId,
                projectId: projB,
                title: String(input.threadId),
                updatedAt: "2026-12-08T01:58:00.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: [
                {
                  runId: RunId.make(`run-${String(input.threadId)}`),
                  ordinal: 1,
                  status: "completed",
                  completedAt: "2026-12-08T01:57:00.000Z",
                },
              ],
              items: [
                {
                  itemId: `item-${String(input.threadId)}`,
                  position: 1,
                  runId: RunId.make(`run-${String(input.threadId)}`),
                  type: "assistant_message",
                  text: `Deployment ${String(input.threadId)} is live on training.example.org.`,
                  textTruncated: false,
                },
              ],
              earlierPosition: null,
            }) as never,
        };

        const saved: string[] = [];
        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: multiProjectBot,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          linkedRpcTimeoutMs: 50,
          remember: ({ text }: { readonly text: string }) =>
            Effect.sync(() => {
              saved.push(text);
              return true;
            }),
          linked: {
            forwarding: forwarding as never,
            links: {
              list: Effect.succeed([
                {
                  environmentId: hungEnvId,
                  label: "Hung Peer",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
                {
                  environmentId: laptopEnvId,
                  label: "laptop Mac",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        const state = makeThreadStateSyncState();
        // Run pass 1 concurrently with advancing TestClock so the 50ms RPC timeout fires on hungEnvId.
        const pass1Fiber = yield* Effect.forkChild(syncBotThreadStatesPass(deps, state));
        yield* TestClock.adjust("100 millis");
        const pass1 = yield* Fiber.await(pass1Fiber);
        expect(pass1._tag).toBe("Success");
        if (pass1._tag === "Success") expect(pass1.value.synced).toBe(1);
        expect(state.peerBackoff.has(hungEnvId)).toBe(true);
        expect(saved.some((s) => s.includes("page-1-thread"))).toBe(true);

        // Pass 2 skips backed-off hungEnvId and visits page 2 (cursor 15) of projB!
        const pass2 = yield* syncBotThreadStatesPass(deps, state);
        expect(pass2.synced).toBe(1);
        expect(seenCursors).toEqual([0, 15]);
        expect(saved.some((s) => s.includes("page-2-thread"))).toBe(true);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "linked sync preserves truncated reply cursor across passes and checkpoints only after the final chunk",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));
        // Simulate a 6-chunk reply (> 4 continuations per pass) whose outcome sits in the final chunk.
        const chunks = [
          "Chunk 0 intro. ",
          "Chunk 1 log. ",
          "Chunk 2 log. ",
          "Chunk 3 log. ",
          "Chunk 4 log. ",
          "Cloudflare Spectrum live ingest at live.training.example.org is live.",
        ];
        const forwarding = {
          call: () =>
            Effect.succeed({
              projectId: churchProjectId,
              currentThreadId: null,
              threads: [
                {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Long deploy reply",
                  updatedAt: "2026-12-08T01:58:00.000Z",
                  relationshipToParent: null,
                },
              ],
              nextCursor: null,
              total: 1,
            }) as never,
          readThread: (_scope: unknown, _env: unknown, input: Record<string, unknown>) => {
            if (input.itemId === "item-long" && typeof input.textOffset === "number") {
              const idx = input.textOffset;
              const isLast = idx >= chunks.length - 1;
              return Effect.succeed({
                thread: {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Long deploy reply",
                  updatedAt: "2026-12-08T01:58:00.000Z",
                  activeRunId: null,
                  relationshipToParent: null,
                  archived: false,
                },
                recentRuns: [],
                items: [
                  {
                    itemId: "item-long",
                    position: 1,
                    runId: RunId.make("run:long"),
                    type: "assistant_message",
                    text: chunks[idx] ?? "",
                    textTruncated: !isLast,
                    nextTextOffset: isLast ? null : idx + 1,
                  },
                ],
                earlierPosition: null,
              }) as never;
            }
            return Effect.succeed({
              thread: {
                threadId: orchestratorThreadId,
                projectId: churchProjectId,
                title: "Long deploy reply",
                updatedAt: "2026-12-08T01:58:00.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: [
                {
                  runId: RunId.make("run:long"),
                  ordinal: 50,
                  status: "completed",
                  completedAt: "2026-12-08T01:57:00.000Z",
                },
              ],
              items: [
                {
                  itemId: "item-long",
                  position: 1,
                  runId: RunId.make("run:long"),
                  type: "assistant_message",
                  text: chunks[0],
                  textTruncated: true,
                  nextTextOffset: 1,
                },
              ],
              earlierPosition: null,
            }) as never;
          },
        };

        const saved: string[] = [];
        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: churchBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({ text }: SyncRememberInput) =>
            Effect.sync(() => {
              saved.push(text);
              return true;
            }),
          linked: {
            forwarding: forwarding as never,
            links: {
              list: Effect.succeed([
                {
                  environmentId: laptopEnvId,
                  label: "laptop Mac",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        const state = makeThreadStateSyncState();
        // Pass 1 reads chunks 0..4 (still truncated!) -> MUST NOT checkpoint watermark yet.
        const pass1 = yield* syncBotThreadStatesPass(deps, state);
        expect(pass1.synced).toBe(0);
        expect(saved).toHaveLength(0);
        const wm1 = yield* sql<{ readonly last_run_ordinal: number }>`
          SELECT last_run_ordinal FROM nuko_bot_thread_memory_sync
        `;
        expect(wm1).toHaveLength(0);

        // Pass 2 resumes from chunk 5, reads the final chunk, saves the outcome, and checkpoints ordinal 50!
        const pass2 = yield* syncBotThreadStatesPass(deps, state);
        expect(pass2.synced).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toContain("live.training.example.org is live");
        const wm2 = yield* sql<{ readonly last_run_ordinal: number }>`
          SELECT last_run_ordinal FROM nuko_bot_thread_memory_sync
        `;
        expect(wm2[0]?.last_run_ordinal).toBe(50);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "linked sync carries backward-page cursor across passes without skipping runs that arrive between passes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-08T02:00:00.000Z"));
        let maxRun = 6;
        const buildRuns = () =>
          Array.from({ length: maxRun }, (_, i) => i + 1).map((ordinal) => ({
            runId: RunId.make(`run:big:${ordinal}`),
            ordinal,
            status: "completed" as const,
            completedAt: DateTime.formatIso(
              DateTime.makeUnsafe(Date.parse("2026-12-08T01:50:00.000Z") + ordinal * 60_000),
            ),
          }));
        const itemFor = (ordinal: number) => ({
          itemId: `item-big-${ordinal}`,
          position: ordinal,
          runId: RunId.make(`run:big:${ordinal}`),
          type: "assistant_message",
          text:
            ordinal === 1
              ? "Cloudflare Spectrum live ingest at live.training.example.org is live."
              : ordinal === 7
                ? "Cloudflare Pro for training.example.org was upgraded."
                : `Routine status follow-up ${ordinal}.`,
          textTruncated: false,
        });
        const forwarding = {
          call: () =>
            Effect.succeed({
              projectId: churchProjectId,
              currentThreadId: null,
              threads: [
                {
                  threadId: orchestratorThreadId,
                  projectId: churchProjectId,
                  title: "Six large runs",
                  updatedAt: maxRun === 6 ? "2026-12-08T01:56:00.000Z" : "2026-12-08T01:59:00.000Z",
                  relationshipToParent: null,
                },
              ],
              nextCursor: null,
              total: 1,
            }) as never,
          readThread: (_scope: unknown, _env: unknown, input: Record<string, unknown>) => {
            // Peer's 30KB response budget fits only 1 large reply per page.
            const pos =
              typeof input.beforePosition === "number" ? input.beforePosition - 1 : maxRun;
            return Effect.succeed({
              thread: {
                threadId: orchestratorThreadId,
                projectId: churchProjectId,
                title: "Six large runs",
                updatedAt: maxRun === 6 ? "2026-12-08T01:56:00.000Z" : "2026-12-08T01:59:00.000Z",
                activeRunId: null,
                relationshipToParent: null,
                archived: false,
              },
              recentRuns: buildRuns(),
              items: pos >= 1 ? [itemFor(pos)] : [],
              earlierPosition: pos > 1 ? pos : null,
            }) as never;
          },
        };

        const saved: string[] = [];
        const deps = {
          sql,
          projections: {
            listBots: () => Effect.succeed([{ threadId: churchBotId, title: "Acme" }]),
            findThread: (id: ThreadId) =>
              Effect.succeed(
                id === churchBotId
                  ? ({
                      id: churchBotId,
                      title: "Acme",
                      providerInstanceId: ProviderInstanceId.make("claude_sec"),
                      deletedAt: null,
                      archivedAt: null,
                      lineage: {
                        parentThreadId: null,
                        rootThreadId: churchBotId,
                        relationshipToParent: null,
                      },
                      botConfig: churchBotConfig,
                    } as never)
                  : null,
              ),
          },
          environmentId: Effect.succeed(homeEnvId),
          remember: ({ text }: SyncRememberInput) =>
            Effect.sync(() => {
              saved.push(text);
              return true;
            }),
          linked: {
            forwarding: forwarding as never,
            links: {
              list: Effect.succeed([
                {
                  environmentId: laptopEnvId,
                  label: "laptop Mac",
                  expiresAt: DateTime.makeUnsafe(Date.parse("2027-01-07T00:00:00.000Z")),
                } as never,
              ]),
            },
          },
        };

        const state = makeThreadStateSyncState();
        // Pass 1 fetches positions 6, 5, 4, 3 -> run 1 still unread -> carries cursor (3), no watermark jump.
        const pass1 = yield* syncBotThreadStatesPass(deps, state);
        expect(pass1.synced).toBe(0);
        expect(saved).toHaveLength(0);

        // Five new runs (7..11) arrive between passes (> 3 pages above the previous cursor)!
        // Pass 2 reads 11..8 and persists the top-gap cursor; Pass 3 closes pos 7 AND reads pos 2..1.
        maxRun = 11;
        const pass2 = yield* syncBotThreadStatesPass(deps, state);
        expect(pass2.synced).toBe(0);
        expect(saved).toHaveLength(0);

        const pass3 = yield* syncBotThreadStatesPass(deps, state);
        expect(pass3.synced).toBe(2);
        expect(saved.some((s) => s.includes("live.training.example.org is live"))).toBe(true);
        expect(
          saved.some((s) => s.includes("Cloudflare Pro for training.example.org was upgraded")),
        ).toBe(true);
        const wm = yield* sql<{ readonly last_run_ordinal: number }>`
          SELECT last_run_ordinal FROM nuko_bot_thread_memory_sync
        `;
        expect(wm[0]?.last_run_ordinal).toBe(11);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
