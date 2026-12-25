import * as SlowClock from "../../../testkit/slowClock.ts";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { mirrorStructuredFactToKnowledge } from "../memory/modalityRouter.ts";
import { resolveWriteProvenance } from "../memory/provenance.ts";
import {
  detectClaimRelationship,
  findKnowledgeGaps,
  listBotKnowledge,
  listKnowledgeVersions,
  markKnowledgeStale,
  recordKnowledge,
  retractKnowledge,
  rollbackKnowledgeVersion,
  scoreKnowledgeMatch,
  searchKnowledge,
  searchKnowledgeScored,
  shareKnowledge,
  verifyKnowledge,
  withdrawKnowledgeEvidence,
} from "./knowledge.ts";
import { ensureRsiTables } from "./store.ts";

const botA = ThreadId.make("bot-knowledge-a");
const botB = ThreadId.make("bot-knowledge-b");
const botC = ThreadId.make("bot-knowledge-c");
const proj1 = ProjectId.make("project-alpha");
const proj2 = ProjectId.make("project-beta");

const runWithSql = <A, E>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    return yield* body(sql);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("RSI Continuous Knowledge Engine", () => {
  describe("detectClaimRelationship", () => {
    it("detects near-duplicate and reordered equivalent claims", () => {
      expect(
        detectClaimRelationship(
          "Staging API listens on port 3000.",
          "The staging API currently listens on port 3000",
        ),
      ).toBe("duplicate");
      expect(
        detectClaimRelationship(
          "Deployments use pnpm on staging",
          "On staging, deployments use pnpm",
        ),
      ).toBe("duplicate");
    });

    it("detects contradictions from conflicting numbers and versions", () => {
      expect(
        detectClaimRelationship(
          "API server listens on port 3000",
          "API server listens on port 4000",
        ),
      ).toBe("contradiction");
      expect(detectClaimRelationship("API uses port 3000", "API listens on port 4000")).toBe(
        "contradiction",
      );
      expect(detectClaimRelationship("Production runs API v1", "Production runs API v2")).toBe(
        "contradiction",
      );
      expect(detectClaimRelationship("Request timeout is 30s", "Request timeout is 60s")).toBe(
        "contradiction",
      );
    });

    it("detects contradictions from opposing polarity, negations, and antonyms", () => {
      expect(
        detectClaimRelationship(
          "Always run typecheck before pushing",
          "Never run typecheck before pushing",
        ),
      ).toBe("contradiction");
      expect(
        detectClaimRelationship(
          "Auto-deploy is enabled on staging",
          "Auto-deploy is disabled on staging",
        ),
      ).toBe("contradiction");
      expect(
        detectClaimRelationship(
          "Must use pnpm for workspace installs",
          "Do not use pnpm for workspace installs",
        ),
      ).toBe("contradiction");
      expect(detectClaimRelationship("Auth tokens are required", "Auth tokens are optional")).toBe(
        "contradiction",
      );
      expect(
        detectClaimRelationship("Artifacts bucket is public", "Artifacts bucket is private"),
      ).toBe("contradiction");
    });

    it("detects key-value disagreements on shared subjects", () => {
      expect(
        detectClaimRelationship("Default database is PostgreSQL", "Default database is SQLite"),
      ).toBe("contradiction");
      expect(detectClaimRelationship("Auth provider: Auth0", "Auth provider: Clerk")).toBe(
        "contradiction",
      );
      expect(detectClaimRelationship("Deploy branch = main", "Deploy branch = release")).toBe(
        "contradiction",
      );
      expect(
        detectClaimRelationship("Team uses Linear for issues", "Team uses GitHub for issues"),
      ).toBe("contradiction");
    });

    it("keeps genuinely distinct claims separate without false positives", () => {
      expect(detectClaimRelationship("Redis runs on port 6379", "Postgres runs on port 5432")).toBe(
        "distinct",
      );
      expect(
        detectClaimRelationship("Production runs on port 3000", "Staging runs on port 4000"),
      ).toBe("distinct");
      expect(detectClaimRelationship("API does not support XML", "API supports JSON")).toBe(
        "distinct",
      );
      expect(
        detectClaimRelationship(
          "Default database is PostgreSQL",
          "Default database is PostgreSQL 16",
        ),
      ).toBe("distinct");
      expect(
        detectClaimRelationship("Team uses Slack for chat", "Team uses Linear for issue tracking"),
      ).toBe("distinct");
    });
  });

  describe("scoreKnowledgeMatch", () => {
    it("weights lexical overlap by topic match and effectiveConfidence", () => {
      const base = {
        id: "k-1",
        botThreadId: botA,
        scope: "private" as const,
        projectId: null,
        topic: "staging deployment",
        claim: "Staging deployment uses pnpm build before restart",
        evidence: ["deploy.yml"],
        sourceType: "experience" as const,
        sourceRef: null,
        confidence: 0.9,
        effectiveConfidence: 0.9,
        freshnessDays: 30,
        verifiedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: null,
        version: 1,
        status: "active" as const,
        contradictsId: null,
        sharedFromBotId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };

      const strongScore = scoreKnowledgeMatch(base, "staging deployment pnpm");
      const lowConfScore = scoreKnowledgeMatch(
        { ...base, effectiveConfidence: 0.4 },
        "staging deployment pnpm",
      );
      const offTopicScore = scoreKnowledgeMatch(
        { ...base, topic: "general notes" },
        "staging deployment pnpm",
      );
      const unrelatedScore = scoreKnowledgeMatch(base, "billing invoice stripe");
      const retractedScore = scoreKnowledgeMatch(
        { ...base, status: "retracted", effectiveConfidence: 0 },
        "staging deployment",
      );

      expect(strongScore).toBeGreaterThan(lowConfScore);
      expect(strongScore).toBeGreaterThan(offTopicScore);
      expect(unrelatedScore).toBe(0);
      expect(retractedScore).toBe(0);
    });
  });

  it.effect("rejects secrets, empty evidence, and invalid project scopes", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        const secretClaim = yield* Effect.exit(
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api auth",
            claim: "Use sk_live_1234567890abcdef for staging",
            evidence: ["observed"],
            sourceType: "experience",
            confidence: 0.9,
          }),
        );
        expect(Exit.isFailure(secretClaim)).toBe(true);

        const secretEvidence = yield* Effect.exit(
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api auth",
            claim: "Staging requires bearer authentication",
            evidence: ["api_key=supersecretvalue123"],
            sourceType: "experience",
            confidence: 0.9,
          }),
        );
        expect(Exit.isFailure(secretEvidence)).toBe(true);

        const noEvidence = yield* Effect.exit(
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "ci",
            claim: "CI runs unit tests",
            evidence: ["   "],
            sourceType: "experience",
            confidence: 0.8,
          }),
        );
        expect(Exit.isFailure(noEvidence)).toBe(true);

        const missingProjectId = yield* Effect.exit(
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "project",
            topic: "ci",
            claim: "CI runs unit tests",
            evidence: ["github actions"],
            sourceType: "experience",
            confidence: 0.8,
          }),
        );
        expect(Exit.isFailure(missingProjectId)).toBe(true);

        // Private scope must force projectId = null even if caller passed one.
        const privateRes = yield* recordKnowledge(sql, {
          botThreadId: botA,
          scope: "private",
          projectId: proj1,
          topic: "workflow",
          claim: "Run lint before opening pull requests",
          evidence: ["AGENTS.md"],
          sourceType: "owner",
          confidence: 0.85,
        });
        expect(privateRes.action).toBe("created");
        expect(privateRes.entry.projectId).toBeNull();
      }),
    ),
  );

  it.effect(
    "consolidates duplicates in place and supersedes contradictions with version logs",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          const first = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api server",
            claim: "API server listens on port 3000",
            evidence: ["server.ts:12"],
            sourceType: "research",
            sourceRef: "server.ts:12",
            confidence: 0.8,
          });
          expect(first.action).toBe("created");
          expect(first.contradictedId).toBeNull();
          expect(first.entry.version).toBe(1);

          // Near-duplicate consolidates in place, merges evidence, boosts confidence, bumps version.
          yield* SlowClock.adjust(Duration.minutes(10));
          const secondSource = {
            ...resolveWriteProvenance({ botThreadId: botA }),
            botThreadId: botA,
            scope: "private",
            topic: "API Server",
            claim: "The API server currently listens on port 3000.",
            evidence: ["docker-compose.yml:8"],
            sourceType: "research",
            sourceRef: "docker-compose.yml:8",
            confidence: 0.82,
          } as const;
          const dup = yield* recordKnowledge(sql, secondSource);
          expect(dup.action).toBe("consolidated");
          expect(dup.contradictedId).toBeNull();
          expect(dup.entry.id).toBe(first.entry.id);
          expect(dup.entry.version).toBe(2);
          expect(dup.entry.verifiedAt).not.toBe(first.entry.verifiedAt);
          expect(dup.entry.confidence).toBeGreaterThan(0.82);
          expect(dup.entry.evidence).toEqual(["server.ts:12", "docker-compose.yml:8"]);
          yield* SlowClock.adjust(Duration.minutes(10));
          const replay = yield* recordKnowledge(sql, secondSource);
          expect(replay.entry.verifiedAt).toBe(dup.entry.verifiedAt);
          expect(replay.entry.confidence).toBe(dup.entry.confidence);

          // Contradiction inserts new active entry and marks prior contradicted.
          const contra = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api server",
            claim: "API server listens on port 4000",
            evidence: ["PR #412"],
            sourceType: "owner",
            confidence: 0.92,
          });
          expect(contra.action).toBe("contradicted_prior");
          expect(contra.contradictedId).toBe(first.entry.id);
          expect(contra.entry.contradictsId).toBe(first.entry.id);
          expect(contra.entry.status).toBe("active");

          const all = yield* listBotKnowledge(sql, botA);
          const prior = all.find((entry) => entry.id === first.entry.id);
          expect(prior?.status).toBe("contradicted");
          expect(prior?.version).toBe(3);

          const priorVersions = yield* listKnowledgeVersions(sql, first.entry.id);
          expect(priorVersions.map((v) => v.version)).toEqual([3, 2, 1]);
          expect(priorVersions[0]?.status).toBe("contradicted");
        }),
      ),
  );

  it.effect("replaying a save or copying it to a new note cannot renew an expired fact", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-06-01T00:00Z"));
        const note = {
          botThreadId: botA,
          memory: "own",
          text: "[Scope: service=Reports] Weekly reports go out on the 7th.",
          evidenceRef: "save-1",
          untilIso: "2026-06-02T00:00:00Z",
        } as const;
        const initial = yield* mirrorStructuredFactToKnowledge(sql, note);
        expect(initial?.action).toBe("created");
        yield* TestClock.setTime(Date.parse("2026-06-04T00:00Z"));
        for (const evidenceRef of ["save-1", "save-2"]) {
          const copy = yield* mirrorStructuredFactToKnowledge(sql, {
            ...note,
            evidenceRef,
            untilIso: null,
          });
          expect(copy?.entry.verifiedAt).toBe(initial?.entry.verifiedAt);
          expect(copy?.entry.confidence).toBe(initial?.entry.confidence);
          expect(copy?.entry.expiresAt).toBe(note.untilIso);
        }
        expect(
          yield* searchKnowledge(sql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "weekly reports",
          }),
        ).toHaveLength(0);
      }),
    ),
  );

  it.effect("a Bot cannot undo a confirmed owner correction by echoing an old value", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        const note = {
          botThreadId: botA,
          memory: "own",
          text: "[Scope: service=Reports] Weekly reports go out on the 5th.",
        } as const;
        const earlier = yield* mirrorStructuredFactToKnowledge(sql, {
          ...note,
          evidenceRef: "save-a",
          originClass: "external_untrusted",
        });
        expect(earlier?.entry.sourceType).toBe("experience");
        const ownerSays = (claim: string, evidence: string) =>
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "Reports",
            claim,
            sourceType: "owner",
            originClass: "owner",
            evidence: [evidence],
            confidence: 0.92,
          });
        const owner = yield* ownerSays(note.text, "owner-correction:1");
        expect(owner?.entry.sourceType).toBe("owner");
        expect(owner?.entry.evidence).toEqual(["owner-correction:1"]);
        const copy = yield* mirrorStructuredFactToKnowledge(sql, {
          ...note,
          evidenceRef: "copy",
          untilIso: "2026-06-05T00:00:00Z",
        });
        expect(copy?.entry).toEqual(owner?.entry);
        const old = { ...note, text: "[Scope: service=Reports] Weekly reports go out on the 7th." };
        const echoed = yield* mirrorStructuredFactToKnowledge(sql, {
          ...old,
          evidenceRef: "save-b",
        });
        expect(echoed?.action).toBe("minority_retained");
        expect(echoed?.entry.claim).toBe(note.text);
        const status = () => sql<{
          observation_count: number;
          status: string;
          confidence: number;
          updated_at: string;
        }>`
          SELECT observation_count, status, confidence, updated_at FROM nuko_rsi_minority_hypotheses
          WHERE knowledge_id = ${owner!.entry.id}`;
        const first = yield* status();
        expect(first[0]?.observation_count).toBe(1);
        yield* SlowClock.adjust(Duration.minutes(10));
        yield* mirrorStructuredFactToKnowledge(sql, { ...old, evidenceRef: "save-c" });
        expect(yield* status()).toEqual(first);
        const labeled = yield* recordKnowledge(sql, {
          botThreadId: botA,
          scope: "private",
          topic: "Reports",
          claim: old.text,
          sourceType: "owner",
          originClass: "bot_derived",
          evidence: ["copy-b"],
          confidence: 1,
        });
        expect(labeled.action).toBe("minority_retained");
        expect(yield* status()).toEqual(first);
        const correction = yield* ownerSays(old.text, "owner-correction:2");
        expect(correction?.action).toBe("contradicted_prior");
        expect(correction?.entry.claim).toBe(old.text);
      }),
    ),
  );

  it.effect(
    "enforces strict private/project/shared search boundaries and stale/expiry filtering",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));

          // Bot A: private + project-alpha + stale + expiring
          const aPrivate = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "deployment",
            claim: "Bot A private deployment checklist uses smoke script",
            evidence: ["runbook-a"],
            sourceType: "experience",
            confidence: 0.9,
          });
          const aStale = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "deployment",
            claim: "Bot A stale deployment note about legacy build step",
            evidence: ["old-log"],
            sourceType: "experience",
            confidence: 0.85,
          });
          yield* markKnowledgeStale(sql, {
            botThreadId: botA,
            knowledgeId: aStale.entry.id,
            reason: "needs re-check",
          });

          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const expiresSoon = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 3_600_000));
          const aExpiring = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "deployment",
            claim: "Temporary deployment freeze window active today",
            evidence: ["slack-announcement"],
            sourceType: "owner",
            confidence: 0.95,
            expiresAt: expiresSoon,
          });

          // Bot B: private (MUST NEVER leak), project-alpha (shared with A), project-beta (MUST NOT leak to A), shared (visible to all)
          const bPrivate = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "private",
            topic: "deployment",
            claim: "Bot B private deployment secret diary note",
            evidence: ["runbook-b"],
            sourceType: "experience",
            confidence: 0.95,
          });
          const bProj1 = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "project",
            projectId: proj1,
            topic: "deployment",
            claim: "Alpha project deployment triggers canary rollout",
            evidence: ["alpha-ci.yml"],
            sourceType: "research",
            confidence: 0.9,
          });
          const bProj2 = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "project",
            projectId: proj2,
            topic: "deployment",
            claim: "Beta project deployment runs on dedicated cluster",
            evidence: ["beta-ci.yml"],
            sourceType: "research",
            confidence: 0.9,
          });
          const bShared = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "shared",
            topic: "deployment",
            claim: "Fleet deployment guideline requires green typecheck",
            evidence: ["org-policy.md"],
            sourceType: "owner",
            confidence: 0.92,
          });

          // Advance past aExpiring's expiry
          yield* SlowClock.adjust(Duration.hours(2));

          const resultsForA = yield* searchKnowledge(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "deployment",
          });
          const idsForA = resultsForA.map((e) => e.id);
          expect(idsForA).toContain(aPrivate.entry.id);
          expect(idsForA).toContain(bProj1.entry.id);
          expect(idsForA).toContain(bShared.entry.id);
          expect(idsForA).not.toContain(bPrivate.entry.id);
          expect(idsForA).not.toContain(bProj2.entry.id);
          expect(idsForA).not.toContain(aStale.entry.id);
          expect(idsForA).not.toContain(aExpiring.entry.id);

          // includeStale: true reveals bot A's stale item, still respecting boundaries and expiry
          const resultsForAWithStale = yield* searchKnowledge(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "deployment",
            includeStale: true,
          });
          const idsWithStale = resultsForAWithStale.map((e) => e.id);
          expect(idsWithStale).toContain(aStale.entry.id);
          expect(idsWithStale).not.toContain(bPrivate.entry.id);
          expect(idsWithStale).not.toContain(bProj2.entry.id);
          expect(idsWithStale).not.toContain(aExpiring.entry.id);

          // Bot C with no assigned projects sees only shared knowledge
          const resultsForC = yield* searchKnowledge(sql, {
            botThreadId: botC,
            allowedProjectIds: [],
            query: "deployment",
          });
          expect(resultsForC.map((e) => e.id)).toEqual([bShared.entry.id]);
        }),
      ),
  );

  it.effect(
    "verifies stale/decayed knowledge, gates sharing by quality, and supports retract + rollback",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));

          const created = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "sqlite tuning",
            claim: "SQLite WAL mode prevents reader stalls under write load",
            evidence: ["bench-1"],
            sourceType: "research",
            sourceRef: "docs/sqlite.md",
            confidence: 0.85,
            freshnessDays: 10,
          });

          // Advance 15 days -> confidence decays below 0.7 (0.85 * 2^(-1.5) ~= 0.30)
          yield* SlowClock.adjust(Duration.days(15));

          const gapsBeforeVerify = yield* findKnowledgeGaps(sql, botA);
          expect(gapsBeforeVerify.map((g) => g.id)).toContain(created.entry.id);
          expect(gapsBeforeVerify[0]!.effectiveConfidence).toBeLessThan(0.55);

          // Quality gate rejects sharing decayed entry
          const shareDecayed = yield* Effect.exit(
            shareKnowledge(sql, {
              botThreadId: botA,
              knowledgeId: created.entry.id,
              targetScope: "shared",
            }),
          );
          expect(Exit.isFailure(shareDecayed)).toBe(true);

          // Mark stale, then re-verify to restore active status and fresh effectiveConfidence
          yield* markKnowledgeStale(sql, {
            botThreadId: botA,
            knowledgeId: created.entry.id,
          });
          const verified = yield* verifyKnowledge(sql, {
            botThreadId: botA,
            knowledgeId: created.entry.id,
            confidence: 0.9,
            addEvidence: ["bench-2"],
            freshnessDays: 30,
          });
          expect(verified.status).toBe("active");
          expect(verified.effectiveConfidence).toBe(0.9);
          expect(verified.evidence).toEqual(["bench-1", "bench-2"]);
          expect(verified.version).toBe(3);

          // Gaps should now be clear
          expect(yield* findKnowledgeGaps(sql, botA)).toEqual([]);

          // Non-owner cannot share bot A's entry
          const wrongOwnerShare = yield* Effect.exit(
            shareKnowledge(sql, {
              botThreadId: botB,
              knowledgeId: created.entry.id,
              targetScope: "shared",
            }),
          );
          expect(Exit.isFailure(wrongOwnerShare)).toBe(true);

          // Bot A shares to fleet-wide shared scope while keeping original private record intact
          const sharedCopy = yield* shareKnowledge(sql, {
            botThreadId: botA,
            knowledgeId: created.entry.id,
            targetScope: "shared",
          });
          expect(sharedCopy.id).not.toBe(created.entry.id);
          expect(sharedCopy.scope).toBe("shared");
          expect(sharedCopy.sharedFromBotId).toBe(botA);
          expect(sharedCopy.evidence).toEqual(["bench-1", "bench-2"]);
          expect(sharedCopy.sourceRef).toBe("docs/sqlite.md");

          // Bot B can now discover the shared copy
          const botBSearch = yield* searchKnowledge(sql, {
            botThreadId: botB,
            allowedProjectIds: [],
            query: "SQLite WAL",
          });
          expect(botBSearch.map((e) => e.id)).toEqual([sharedCopy.id]);

          // Retract original entry -> excluded from search and effectiveConfidence = 0
          const retracted = yield* retractKnowledge(sql, {
            botThreadId: botA,
            knowledgeId: created.entry.id,
            reason: "testing rollback path",
          });
          expect(retracted.status).toBe("retracted");
          expect(retracted.effectiveConfidence).toBe(0);
          expect(retracted.version).toBe(4);

          const searchWhileRetracted = yield* searchKnowledge(sql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "SQLite WAL",
          });
          expect(searchWhileRetracted.map((e) => e.id)).not.toContain(created.entry.id);

          // Rollback to version 1 restores original evidence, confidence, and active status
          const rolledBack = yield* rollbackKnowledgeVersion(sql, {
            botThreadId: botA,
            knowledgeId: created.entry.id,
            targetVersion: 1,
          });
          expect(rolledBack.status).toBe("active");
          expect(rolledBack.confidence).toBe(0.85);
          expect(rolledBack.evidence).toEqual(["bench-1"]);
          expect(rolledBack.version).toBe(5);

          const versions = yield* listKnowledgeVersions(sql, created.entry.id);
          expect(versions[0]?.version).toBe(5);
          expect(versions[0]?.reason).toBe("rolled back to version 1");

          // S4: enforce current project membership on project-scoped writes, shares, and reads
          const assignedProj = ProjectId.make("proj-assigned");
          const unassignedProj = ProjectId.make("proj-unassigned");
          const deniedRecord = yield* Effect.exit(
            recordKnowledge(sql, {
              botThreadId: botA,
              scope: "project",
              projectId: unassignedProj,
              allowedProjectIds: [assignedProj],
              topic: "secrets",
              claim: "Unassigned project write must fail.",
              evidence: ["test"],
              sourceType: "experience",
              confidence: 0.9,
            }),
          );
          expect(Exit.isFailure(deniedRecord)).toBe(true);

          const deniedShare = yield* Effect.exit(
            shareKnowledge(sql, {
              botThreadId: botA,
              knowledgeId: created.entry.id,
              targetScope: "project",
              projectId: unassignedProj,
              allowedProjectIds: [assignedProj],
            }),
          );
          expect(Exit.isFailure(deniedShare)).toBe(true);

          const projRec = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "project",
            projectId: assignedProj,
            allowedProjectIds: [assignedProj],
            topic: "membership",
            claim: "Assigned project fact visible only while assigned.",
            evidence: ["doc.md"],
            sourceType: "experience",
            confidence: 0.9,
          });
          const whileAssigned = yield* searchKnowledge(sql, {
            botThreadId: botA,
            allowedProjectIds: [assignedProj],
            query: "Assigned project fact",
          });
          expect(whileAssigned.map((e) => e.id)).toContain(projRec.entry.id);

          const afterUnassigned = yield* searchKnowledge(sql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "Assigned project fact",
          });
          expect(afterUnassigned.map((e) => e.id)).not.toContain(projRec.entry.id);

          // S4: sharing a project-scoped entry after losing source project assignment must fail
          const deniedSourceShare = yield* Effect.exit(
            shareKnowledge(sql, {
              botThreadId: botA,
              knowledgeId: projRec.entry.id,
              targetScope: "shared",
              allowedProjectIds: [],
            }),
          );
          expect(Exit.isFailure(deniedSourceShare)).toBe(true);

          // Gap reads must also enforce current project membership so unassigned project entries are hidden
          const lowConfProj = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "project",
            projectId: assignedProj,
            allowedProjectIds: [assignedProj],
            topic: "deploy-order",
            claim: "Deploy staging before production.",
            evidence: ["runbook.md"],
            sourceType: "experience",
            confidence: 0.35,
          });
          const reversedOrder = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "project",
            projectId: assignedProj,
            allowedProjectIds: [assignedProj],
            topic: "deploy-order",
            claim: "Deploy production before staging.",
            evidence: ["runbook-alt.md"],
            sourceType: "experience",
            confidence: 0.35,
          });
          expect(
            detectClaimRelationship(
              "Deploy staging before production.",
              "Deploy production before staging.",
            ),
          ).toBe("distinct");
          expect(reversedOrder.action).toBe("created");
          expect(reversedOrder.entry.id).not.toBe(lowConfProj.entry.id);

          const gapsAssigned = yield* findKnowledgeGaps(sql, botA, 30, [assignedProj]);
          expect(gapsAssigned.map((e) => e.id)).toContain(lowConfProj.entry.id);
          const gapsUnassigned = yield* findKnowledgeGaps(sql, botA, 30, []);
          expect(gapsUnassigned.map((e) => e.id)).not.toContain(lowConfProj.entry.id);

          // Additive requirements sharing a 3-token prefix stay distinct rather than contradicting
          expect(
            detectClaimRelationship(
              "Project build requires Node.js.",
              "Project build requires pnpm.",
            ),
          ).toBe("distinct");
          const reqNode = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "build-deps",
            claim: "Project build requires Node.js.",
            evidence: ["package.json"],
            sourceType: "experience",
            confidence: 0.9,
          });
          const reqPnpm = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "build-deps",
            claim: "Project build requires pnpm.",
            evidence: ["package.json"],
            sourceType: "experience",
            confidence: 0.9,
          });
          expect(reqNode.action).toBe("created");
          expect(reqPnpm.action).toBe("created");
          expect(reqPnpm.contradictedId).toBeNull();

          // Environment-specific numeric claims stay distinct rather than contradicting
          expect(
            detectClaimRelationship(
              "Production API listens on port 3000.",
              "Staging API listens on port 4000.",
            ),
          ).toBe("distinct");

          // Sharing a corrected claim to the same destination scope supersedes the prior shared copy
          const portOld = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api-port",
            claim: "API listens on port 3000.",
            evidence: ["old.env"],
            sourceType: "experience",
            confidence: 0.9,
          });
          const sharedOld = yield* shareKnowledge(sql, {
            botThreadId: botA,
            knowledgeId: portOld.entry.id,
            targetScope: "shared",
          });
          const portNew = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api-port",
            claim: "API listens on port 4000.",
            evidence: ["new.env"],
            sourceType: "experience",
            confidence: 0.95,
          });
          const sharedNew = yield* shareKnowledge(sql, {
            botThreadId: botA,
            knowledgeId: portNew.entry.id,
            targetScope: "shared",
          });
          expect(sharedNew.contradictsId).toBe(sharedOld.id);
          const peerSearch = yield* searchKnowledge(sql, {
            botThreadId: botB,
            allowedProjectIds: [],
            query: "API listens on port",
          });
          expect(peerSearch.map((e) => e.id)).toContain(sharedNew.id);
          expect(peerSearch.map((e) => e.id)).not.toContain(sharedOld.id);
        }),
      ),
  );

  it.effect(
    "Undo withdraws one save's evidence and retracts only rows that save alone backed",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          const solo = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "billing day",
            claim: "Invoices go out on the 3rd.",
            evidence: ["save-undo-1"],
            sourceType: "owner",
            confidence: 0.9,
          });
          const shared = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "billing currency",
            claim: "Invoices are billed in USD.",
            evidence: ["save-undo-1", "save-older"],
            sourceType: "owner",
            confidence: 0.9,
          });

          yield* withdrawKnowledgeEvidence(sql, {
            evidenceRef: "save-undo-1",
            reason: "Memory save undone",
          });

          const entries = yield* listBotKnowledge(sql, botA);
          const byId = new Map(entries.map((entry) => [entry.id, entry]));
          expect(byId.get(solo.entry.id)?.status).toBe("retracted");
          expect(byId.get(shared.entry.id)?.status).toBe("active");
          expect(byId.get(shared.entry.id)?.evidence).toEqual(["save-older"]);
        }),
      ),
  );

  it.effect.each([
    { order: "older save first", undo: ["save-a", "save-b"] },
    { order: "newer save first", undo: ["save-b", "save-a"] },
  ] as const)("undoing both sides of a contradiction leaves neither active ($order)", ({ undo }) =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        const record = (claim: string, ref: string) =>
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "shared",
            topic: "invoice day",
            claim,
            evidence: [ref],
            sourceType: "owner",
            confidence: 0.9,
          });
        const older = yield* record("Invoices go out on the 3rd.", "save-a");
        const newer = yield* record("Invoices go out on the 5th.", "save-b");
        expect(newer.action).toBe("contradicted_prior");
        const ids = { "save-a": older.entry.id, "save-b": newer.entry.id };

        for (const ref of undo) {
          yield* withdrawKnowledgeEvidence(sql, {
            evidenceRef: ref,
            knowledgeId: ids[ref],
            reason: "Memory save undone",
          });
        }

        const statuses = new Map(
          (yield* listBotKnowledge(sql, botA)).map((entry) => [entry.id, entry.status]),
        );
        expect(statuses.get(older.entry.id)).toBe("retracted");
        expect(statuses.get(newer.entry.id)).toBe("retracted");
        const peer = yield* searchKnowledge(sql, {
          botThreadId: botB,
          allowedProjectIds: [],
          query: "When do invoices go out?",
        });
        expect(peer).toEqual([]);
      }),
    ),
  );

  it.effect("scores a match on an alias alone, so a caller filtering by score keeps it", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        yield* recordKnowledge(sql, {
          botThreadId: botA,
          scope: "private",
          topic: "payments provider",
          claim: "Card payments go through Stripe.",
          evidence: ["save-alias"],
          sourceType: "owner",
          confidence: 0.9,
          aliases: ["checkout"],
        });
        const [hit] = yield* searchKnowledgeScored(sql, {
          botThreadId: botA,
          allowedProjectIds: [],
          query: "checkout",
        });
        expect(hit?.entry.claim).toBe("Card payments go through Stripe.");
        expect(scoreKnowledgeMatch(hit!.entry, "checkout")).toBe(0);
        expect(hit?.score).toBeGreaterThan(0);
      }),
    ),
  );

  it.effect("undoing the middle and then the last of three corrections restores the first", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        const record = (claim: string, ref: string) =>
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "standup time",
            claim,
            evidence: [ref],
            sourceType: "owner",
            confidence: 0.9,
          });
        const first = yield* record("Standup is at 9 AM.", "save-a");
        const middle = yield* record("Standup is at 10 AM.", "save-b");
        const last = yield* record("Standup is at 11 AM.", "save-c");
        expect(last.action).toBe("contradicted_prior");
        yield* withdrawKnowledgeEvidence(sql, {
          evidenceRef: "save-b",
          knowledgeId: middle.entry.id,
          reason: "Memory save undone",
        });
        yield* withdrawKnowledgeEvidence(sql, {
          evidenceRef: "save-c",
          knowledgeId: last.entry.id,
          reason: "Memory save undone",
        });
        const statuses = new Map(
          (yield* listBotKnowledge(sql, botA)).map((entry) => [entry.id, entry.status]),
        );
        expect(statuses.get(first.entry.id)).toBe("active");
        expect(statuses.get(middle.entry.id)).toBe("retracted");
        expect(statuses.get(last.entry.id)).toBe("retracted");
      }),
    ),
  );

  it.effect("two different facts under one scope header do not contradict each other", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        const header =
          "[Scope: service=Clerk; account=ops@example.com; machine=laptop; purpose=login]";
        const record = (body: string, ref: string) =>
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "Clerk login",
            claim: `${header} ${body}`,
            evidence: [ref],
            sourceType: "experience",
            confidence: 0.85,
          });
        const timeout = yield* record("Session timeout is 30 minutes.", "save-timeout");
        const retries = yield* record("API retry budget is 5 attempts.", "save-retries");
        expect(retries.action).toBe("created");
        const statuses = new Map(
          (yield* listBotKnowledge(sql, botA)).map((entry) => [entry.id, entry.status]),
        );
        expect(statuses.get(timeout.entry.id)).toBe("active");
      }),
    ),
  );

  it.effect("saving a fact again with tighter privacy tightens the kept claim", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        const record = (claim: string, ref: string) =>
          recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api host",
            claim,
            evidence: [ref],
            sourceType: "owner",
            confidence: 0.9,
          });
        yield* record("[Scope: service=Hosting] Primary API host is Railway.", "save-open");
        const tightened = yield* record(
          "[Scope: service=Hosting; sensitivity=restricted; audience=owner_only] Primary API host is Railway.",
          "save-tight",
        );
        expect(tightened.action).toBe("consolidated");
        expect(tightened.entry.claim).toBe(
          "[Scope: service=Hosting; sensitivity=restricted; audience=owner_only] Primary API host is Railway.",
        );
      }),
    ),
  );

  it.effect("distinct research sources trigger review and undo removes their support", () =>
    runWithSql((sql) =>
      Effect.gen(function* () {
        yield* recordKnowledge(sql, {
          botThreadId: botA,
          scope: "private",
          topic: "invoice day minority",
          claim: "Invoices go out on the 3rd.",
          evidence: ["owner-1"],
          sourceType: "owner",
          confidence: 0.95,
        });
        const status = () =>
          sql<{ status: string; observation_count: number }>`
            SELECT status, observation_count FROM nuko_rsi_minority_hypotheses
          `;
        for (const [ref, provenance] of [
          ["save-m1", {}],
          ["save-m1", {}],
          ["external", { explicitOriginClass: "external_untrusted" }],
          ["routine", { sessionKind: "routine" }],
          ["save-m2", {}],
        ] as const) {
          const kept = yield* recordKnowledge(sql, {
            ...resolveWriteProvenance({ botThreadId: botA, ...provenance }),
            botThreadId: botA,
            scope: "private",
            topic: "invoice day minority",
            claim: "Invoices go out on the 5th.",
            evidence: [ref],
            sourceType: "research",
            sourceRef: ref,
            confidence: 0.5,
          });
          expect(kept.action).toBe("minority_retained");
          if (ref !== "save-m2") {
            expect(yield* status()).toEqual([{ status: "retained", observation_count: 1 }]);
          }
        }
        expect(yield* status()).toEqual([{ status: "revisit_triggered", observation_count: 2 }]);
        yield* withdrawKnowledgeEvidence(sql, { evidenceRef: "save-m1", reason: "undone" });
        expect(yield* status()).toEqual([{ status: "retained", observation_count: 1 }]);
        yield* withdrawKnowledgeEvidence(sql, { evidenceRef: "save-m2", reason: "undone" });
        expect((yield* status())[0]?.status).toBe("resolved");
      }),
    ),
  );

  it.effect(
    "matches evidence-only, non-ASCII, special-char, stemmed, and mixed-expiry rows losslessly across activeOnly/stale/empty modes",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));

          const evidenceOnly = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "billing",
            claim: "Invoices reconcile weekly.",
            evidence: ["canary_runbook_v2 checked HTTP bodies for café receipts 中文名😀"],
            sourceType: "research",
            sourceRef: "runbook/canary.md",
            confidence: 0.9,
          });
          const expiredNoMs = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "canary_runbook_v2",
            claim: "Expired without fractional seconds.",
            evidence: ["old"],
            sourceType: "experience",
            confidence: 0.95,
            expiresAt: "2026-06-01T12:00:00Z",
          });
          const expiredOffset = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "canary_runbook_v2",
            claim: "Expired via timezone offset.",
            evidence: ["old"],
            sourceType: "experience",
            confidence: 0.95,
            expiresAt: "2026-06-01T13:30:00+02:00",
          });
          const futureOffset = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "shared",
            topic: "canary_runbook_v2",
            claim: "Still valid via timezone offset.",
            evidence: ["shared-evidence"],
            sourceType: "owner",
            confidence: 0.85,
            expiresAt: "2026-06-01T14:30:00+02:00",
          });
          const staleOwn = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "project",
            projectId: proj1,
            allowedProjectIds: [proj1],
            topic: "canary_runbook_v2",
            claim: "Stale project entry.",
            evidence: ["proj-evidence"],
            sourceType: "experience",
            confidence: 0.88,
          });
          yield* markKnowledgeStale(sql, {
            botThreadId: botA,
            knowledgeId: staleOwn.entry.id,
          });
          const supersededOld = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api timeout",
            claim: "API timeout is 30s.",
            evidence: ["canary_runbook_v2"],
            sourceType: "experience",
            confidence: 0.8,
          });
          const supersededNew = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "api timeout",
            claim: "API timeout is 60s.",
            evidence: ["canary_runbook_v2"],
            sourceType: "owner",
            confidence: 0.9,
          });
          expect(supersededNew.contradictedId).toBe(supersededOld.entry.id);

          const underscoreHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "canary_runbook_v2",
            activeOnly: true,
          });
          const activeIds = underscoreHits.map((h) => h.entry.id);
          expect(activeIds).toContain(evidenceOnly.entry.id);
          expect(activeIds).toContain(futureOffset.entry.id);
          expect(activeIds).toContain(supersededNew.entry.id);
          expect(activeIds).not.toContain(expiredNoMs.entry.id);
          expect(activeIds).not.toContain(expiredOffset.entry.id);
          expect(activeIds).not.toContain(staleOwn.entry.id);
          expect(activeIds).not.toContain(supersededOld.entry.id);
          const evHit = underscoreHits.find((h) => h.entry.id === evidenceOnly.entry.id);
          expect(evHit?.entry.sourceRef).toBe("runbook/canary.md");
          expect(evHit?.entry.evidence).toEqual([
            "canary_runbook_v2 checked HTTP bodies for café receipts 中文名😀",
          ]);

          const stemmedHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "body",
            activeOnly: true,
          });
          expect(stemmedHits.map((h) => h.entry.id)).toEqual([evidenceOnly.entry.id]);

          const nonAsciiHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "café",
            activeOnly: true,
          });
          expect(nonAsciiHits.map((h) => h.entry.id)).toEqual([evidenceOnly.entry.id]);

          const contractionAndLongQueryHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query:
              "don't forget alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu café",
            activeOnly: true,
          });
          expect(contractionAndLongQueryHits.map((h) => h.entry.id)).toContain(
            evidenceOnly.entry.id,
          );

          const surrogateBoundaryHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "中文名😀",
            activeOnly: true,
          });
          expect(surrogateBoundaryHits.map((h) => h.entry.id)).toEqual([evidenceOnly.entry.id]);

          const stopwordHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "the and of",
            activeOnly: true,
          });
          expect(stopwordHits).toEqual([]);

          const withStaleAndContradicted = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "canary_runbook_v2",
            includeStale: true,
            activeOnly: false,
          });
          const allIds = withStaleAndContradicted.map((h) => h.entry.id);
          expect(allIds).toContain(staleOwn.entry.id);
          expect(allIds).toContain(supersededOld.entry.id);
          expect(allIds).not.toContain(expiredNoMs.entry.id);
          expect(allIds).not.toContain(expiredOffset.entry.id);

          const emptyHits = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [proj1],
            query: "",
            activeOnly: true,
            limit: 10,
          });
          expect(emptyHits.every((h) => h.score === 0)).toBe(true);
          expect(emptyHits.map((h) => h.entry.id)).toEqual([
            evidenceOnly.entry.id,
            supersededNew.entry.id,
            futureOffset.entry.id,
          ]);
        }),
      ),
  );

  it.effect(
    "preserves private-before-shared tie-break order even when the shared row has a lower rowid",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));
          const sharedFirst = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "shared",
            topic: "release freeze",
            claim: "Release freeze starts Friday evening.",
            evidence: ["ops-handbook"],
            sourceType: "owner",
            confidence: 0.9,
          });
          const privateSecond = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "release freeze",
            claim: "Release freeze starts Friday evening.",
            evidence: ["ops-handbook"],
            sourceType: "owner",
            confidence: 0.9,
          });

          const scoredTop1 = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "release freeze",
            activeOnly: true,
            limit: 1,
          });
          expect(scoredTop1.map((hit) => hit.entry.id)).toEqual([privateSecond.entry.id]);

          const emptyTop1 = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "",
            activeOnly: true,
            limit: 1,
          });
          expect(emptyTop1.map((hit) => hit.entry.id)).toEqual([privateSecond.entry.id]);

          const both = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "release freeze",
            activeOnly: true,
            limit: 2,
          });
          expect(both.map((hit) => hit.entry.id)).toEqual([
            privateSecond.entry.id,
            sharedFirst.entry.id,
          ]);

          const projZ = ProjectId.make("z");
          const projA = ProjectId.make("a");
          const projectZFirst = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "project",
            projectId: projZ,
            allowedProjectIds: [projZ, projA],
            topic: "deploy window",
            claim: "Deploy window opens Tuesday morning.",
            evidence: ["ops-handbook"],
            sourceType: "owner",
            confidence: 0.9,
          });
          const projectASecond = yield* recordKnowledge(sql, {
            botThreadId: botB,
            scope: "project",
            projectId: projA,
            allowedProjectIds: [projZ, projA],
            topic: "deploy window",
            claim: "Deploy window opens Tuesday morning.",
            evidence: ["ops-handbook"],
            sourceType: "owner",
            confidence: 0.9,
          });
          const projectScoredTop1 = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [projZ, projA],
            query: "deploy window",
            activeOnly: true,
            limit: 1,
          });
          expect(projectScoredTop1.map((hit) => hit.entry.id)).toEqual([projectASecond.entry.id]);
          const projectBoth = yield* searchKnowledgeScored(sql, {
            botThreadId: botA,
            allowedProjectIds: [projZ, projA],
            query: "deploy window",
            activeOnly: true,
            limit: 2,
          });
          expect(projectBoth.map((hit) => hit.entry.id)).toEqual([
            projectASecond.entry.id,
            projectZFirst.entry.id,
          ]);
        }),
      ),
  );

  it.effect(
    "retries hydration when Undo withdraws matching evidence or a winner expires between scoring and hydration",
    () =>
      runWithSql((sql) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z"));

          const undoTarget = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "billing schedule",
            claim: "Invoices reconcile weekly.",
            evidence: ["keep-other", "unique_undo_marker"],
            sourceType: "owner",
            confidence: 0.9,
          });
          let withdrewOnce = false;
          const undoDuringHydrationSql = new Proxy(
            sql as unknown as Record<string | symbol, unknown>,
            {
              apply(_target, thisArg, argArray) {
                const eff = (
                  sql as unknown as (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown>
                ).apply(thisArg === undoDuringHydrationSql ? sql : thisArg, argArray);
                if (!withdrewOnce) {
                  withdrewOnce = true;
                  return withdrawKnowledgeEvidence(sql, {
                    evidenceRef: "unique_undo_marker",
                    knowledgeId: undoTarget.entry.id,
                    reason: "undone mid-search",
                  }).pipe(Effect.andThen(eff));
                }
                return eff;
              },
              get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(sql) : value;
              },
            },
          ) as unknown as SqlClient.SqlClient;

          const afterUndo = yield* searchKnowledgeScored(undoDuringHydrationSql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "unique_undo_marker",
            activeOnly: true,
          });
          expect(afterUndo).toEqual([]);

          const expiringTarget = yield* recordKnowledge(sql, {
            botThreadId: botA,
            scope: "private",
            topic: "flash freeze",
            claim: "Flash freeze active for one second.",
            evidence: ["ops"],
            sourceType: "owner",
            confidence: 0.9,
            expiresAt: "2026-06-01T12:00:01.000Z",
          });
          let expiredOnce = false;
          const expireDuringHydrationSql = new Proxy(
            sql as unknown as Record<string | symbol, unknown>,
            {
              apply(_target, thisArg, argArray) {
                const eff = (
                  sql as unknown as (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown>
                ).apply(thisArg === expireDuringHydrationSql ? sql : thisArg, argArray);
                if (!expiredOnce) {
                  expiredOnce = true;
                  return SlowClock.adjust(Duration.seconds(2)).pipe(Effect.andThen(eff));
                }
                return eff;
              },
              get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(sql) : value;
              },
            },
          ) as unknown as SqlClient.SqlClient;

          const afterExpiry = yield* searchKnowledgeScored(expireDuringHydrationSql, {
            botThreadId: botA,
            allowedProjectIds: [],
            query: "flash freeze",
            activeOnly: true,
          });
          expect(afterExpiry.map((hit) => hit.entry.id)).not.toContain(expiringTarget.entry.id);
        }),
      ),
  );
});
