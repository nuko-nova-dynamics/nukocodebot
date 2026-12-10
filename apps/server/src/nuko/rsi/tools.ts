import {
  NukoRsiError,
  OrchestratorMcpFailure,
  ProjectId,
  RsiDomain,
  RsiEvalSuite,
  RsiKnowledgeScope,
  RsiKnowledgeSourceType,
  RsiWeaknessSource,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { FileReadParameters } from "../fileRead/params.ts";

const decodeFileReadParams = Schema.decodeUnknownEffect(FileReadParameters);
import { mcpFailure, requireBotCaller } from "../mcpHelpers.ts";
import { nukoGuardDreamSharedWrite } from "../memory/dream.ts";
import { tokenizeForMatching } from "./knowledge.ts";
import type { RecipeStepExecutor, RecipeStepSpec } from "./recipes.ts";
import * as RsiService from "./RsiService.ts";
import { encodeRsiJson, parseRsiJsonObject } from "./store.ts";

const RsiParameters = Schema.Struct({
  action: Schema.Literals([
    "status",
    "observe",
    "reflect",
    "propose",
    "experiment",
    "evaluate",
    "verify",
    "adopt",
    "rollback",
  ]),
  domain: Schema.optional(RsiDomain),
  source: Schema.optional(RsiWeaknessSource),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  evidence: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  severity: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
  weaknessId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  botThreadId: Schema.optional(ThreadId),
  improvementId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  hypothesis: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  targetArtifact: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  changeSummary: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  changePayloadJson: Schema.optional(Schema.String.check(Schema.isMaxLength(8_000))),
  touchedPaths: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(40))),
  workerThreadId: Schema.optional(Schema.String.check(Schema.isMaxLength(96))),
  worktreePath: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  prUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  commitSha: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  suite: Schema.optional(RsiEvalSuite),
  failingTestBeforeFix: Schema.optional(Schema.Boolean),
  passingTestAfterFix: Schema.optional(Schema.Boolean),
  verifierThreadId: Schema.optional(Schema.String.check(Schema.isMaxLength(96))),
  verifierModel: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  verdict: Schema.optional(Schema.Literals(["approved", "rejected"])),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
});

export const NukoBotRsi = Tool.make("t3_bot_rsi", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Run your persistent recursive self-improvement (RSI) lifecycle: status (inspect backlog, telemetry, budgets, experiments), observe (record weakness/failure), reflect (synthesize weaknesses & bounded policy improvements), propose (create hypothesis), experiment (lock target & check budgets), evaluate (before/after train + holdout eval), verify (record independent cross-agent review; self-verification is refused), adopt (auto-apply safe memory/dream improvements; protected controls wait for {{owner}}), or rollback.",
  parameters: RsiParameters,
  success: Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    dataJson: Schema.String,
  }),
})
  .annotate(Tool.Title, "Manage recursive self-improvement")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const KnowledgeParameters = Schema.Struct({
  action: Schema.Literals(["record", "search", "get", "verify", "share", "retract", "gaps"]),
  knowledgeId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  scope: Schema.optional(RsiKnowledgeScope),
  projectId: Schema.optional(ProjectId),
  topic: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  claim: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  evidence: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(4_000))).check(Schema.isMaxLength(12)),
  ),
  evidenceOffset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  evidenceLimit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  evidenceCharOffset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  evidenceCharLimit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 8_000 })),
  ),
  sourceType: Schema.optional(RsiKnowledgeSourceType),
  sourceRef: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  confidence: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  freshnessDays: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))),
  expiresAt: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
  includeStale: Schema.optional(Schema.Boolean),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});

export const NukoBotKnowledge = Tool.make("t3_bot_knowledge", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Manage persistent domain knowledge with provenance, confidence, freshness, and evidence: record (detects duplicates and contradictions automatically), search (respects private, project, and shared bot boundaries; compact evidence preview), get (authorized read-only full entry with paged evidence by knowledgeId), verify (refresh evidence and freshness), share (promote verified discoveries to project or shared scope without leaking private notes), retract, or gaps (find stale/contradicted topics to research).",
  parameters: KnowledgeParameters,
  success: Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    dataJson: Schema.String,
  }),
})
  .annotate(Tool.Title, "Manage persistent bot knowledge")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const mapErr = (error: { readonly message: string }) => mcpFailure(error.message);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const extractServerAttestedVerdict = (
  messages: ReadonlyArray<{
    readonly text: string;
    readonly runId?: string | null | undefined;
    readonly streaming?: boolean | undefined;
  }>,
  completedRunIds: ReadonlySet<string>,
  improvementId: string,
): {
  readonly verdict: "approved" | "rejected";
  readonly notes: string;
  readonly runId: string | null;
} | null => {
  // Require the verdict directive on its own unquoted line outside fenced code blocks.
  const linePattern = new RegExp(
    `^RSI_VERIFY_(APPROVE|REJECT):${escapeRegExp(improvementId)}(?:\\s+(.*))?$`,
    "u",
  );
  const fencePattern = /^(?:`{3,}|~{3,})/u;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg === undefined || msg.streaming === true) continue;
    if (
      completedRunIds.size > 0 &&
      (msg.runId === null || msg.runId === undefined || !completedRunIds.has(msg.runId))
    ) {
      continue;
    }
    const lines = msg.text.split(/\r?\n/u);
    let inFence = false;
    let found: {
      readonly verdict: "approved" | "rejected";
      readonly notes: string;
      readonly runId: string | null;
    } | null = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (fencePattern.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = linePattern.exec(line);
      if (match === null) continue;
      const verdict = match[1] === "APPROVE" ? ("approved" as const) : ("rejected" as const);
      const notes = (match[2]?.trim() || msg.text.trim()).slice(0, 1_500);
      found = { verdict, notes, runId: msg.runId ?? null };
    }
    if (found !== null) return found;
  }
  return null;
};

const nukoBotRsiAction = Effect.fn("Nuko.botRsi")(function* (input: typeof RsiParameters.Type) {
  const rsiOpt = yield* Effect.serviceOption(RsiService.RsiService);
  if (Option.isNone(rsiOpt)) return yield* mcpFailure("RSI service is unavailable on this server.");
  const rsi = rsiOpt.value;
  const { callerId } = yield* requireBotCaller("Only a Bot can use t3_bot_rsi.");

  switch (input.action) {
    case "status": {
      const snap = yield* rsi.getBotSnapshot(callerId).pipe(Effect.mapError(mapErr));
      const openWeaknesses = snap.weaknesses.filter((w) => w.status === "open");
      const activeExp = snap.improvements.filter((i) => i.stage === "experimenting");
      const awaiting = snap.improvements.filter(
        (i) => i.requiresOwnerApproval && (i.stage === "verified" || i.stage === "evaluated"),
      );
      const selectedImprovement =
        input.improvementId === undefined
          ? undefined
          : snap.improvements.find((i) => i.id === input.improvementId);
      const compactWeaknesses = openWeaknesses.slice(0, 10).map((w) => ({
        id: w.id,
        domain: w.domain,
        source: w.source,
        title: w.title,
        evidence: w.evidence.length > 240 ? `${w.evidence.slice(0, 239)}…` : w.evidence,
        severity: w.severity,
        frequency: w.frequency,
        priorityScore: w.priorityScore,
        updatedAt: w.updatedAt,
      }));
      const compactImprovements = snap.improvements.slice(0, 10).map((i) => ({
        id: i.id,
        weaknessId: i.weaknessId,
        domain: i.domain,
        title: i.title,
        targetArtifact: i.targetArtifact,
        changeSummary:
          i.changeSummary.length > 240 ? `${i.changeSummary.slice(0, 239)}…` : i.changeSummary,
        stage: i.stage,
        requiresOwnerApproval: i.requiresOwnerApproval,
        holdoutPassed: i.holdoutPassed,
        updatedAt: i.updatedAt,
      }));
      return {
        ok: true,
        summary: `RSI status: autonomous=${snap.budget.autonomousEnabled}, openWeaknesses=${openWeaknesses.length}, activeExperiments=${activeExp.length}, awaitingOwner=${awaiting.length}, 24hSpend=$${snap.telemetry.todayUsdCost.toFixed(3)}/$${snap.budget.dailyUsdBudget.toFixed(2)}.`,
        dataJson: encodeRsiJson({
          budget: snap.budget,
          telemetry: snap.telemetry,
          openWeaknesses: compactWeaknesses,
          recentImprovements: compactImprovements,
          ...(selectedImprovement === undefined ? {} : { improvement: selectedImprovement }),
          latestEval: snap.evaluations[0] ?? null,
        }),
      };
    }
    case "observe": {
      if (input.domain === undefined || input.title === undefined || input.evidence === undefined) {
        return yield* mcpFailure("observe requires domain, title, and evidence.");
      }
      const wk = yield* rsi
        .observeWeakness({
          botThreadId: callerId,
          domain: input.domain,
          source: input.source ?? "bot_reflection",
          title: input.title,
          evidence: input.evidence,
          ...(input.severity === undefined ? {} : { severity: input.severity }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Recorded weakness ${wk.id} (${wk.domain}, priority ${wk.priorityScore}).`,
        dataJson: encodeRsiJson(wk),
      };
    }
    case "reflect": {
      const result = yield* rsi.reflect(callerId).pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Reflected: ${result.weaknessesFound} new/updated weaknesses, ${result.proposalsCreated} bounded proposals, ${result.openPrioritized.length} prioritized open items.`,
        dataJson: encodeRsiJson(result),
      };
    }
    case "propose": {
      if (
        input.domain === undefined ||
        input.title === undefined ||
        input.hypothesis === undefined ||
        input.targetArtifact === undefined ||
        input.changeSummary === undefined
      ) {
        return yield* mcpFailure(
          "propose requires domain, title, hypothesis, targetArtifact, and changeSummary.",
        );
      }
      let changePayload: Record<string, unknown> = {};
      if (input.changePayloadJson !== undefined) {
        const parsed = parseRsiJsonObject(input.changePayloadJson);
        if (parsed === null) {
          return yield* mcpFailure("changePayloadJson must be valid JSON object.");
        }
        changePayload = parsed;
      }
      const item = yield* rsi
        .proposeImprovement({
          botThreadId: callerId,
          weaknessId: input.weaknessId ?? null,
          domain: input.domain,
          title: input.title,
          hypothesis: input.hypothesis,
          targetArtifact: input.targetArtifact,
          changeSummary: input.changeSummary,
          changePayload,
          ...(input.touchedPaths === undefined ? {} : { touchedPaths: input.touchedPaths }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Proposed ${item.id} (${item.riskTier}, requiresOwnerApproval=${item.requiresOwnerApproval}).`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "experiment": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("experiment requires improvementId.");
      }
      const item = yield* rsi
        .startExperiment({
          botThreadId: callerId,
          improvementId: input.improvementId,
          workerThreadId: input.workerThreadId ?? null,
          worktreePath: input.worktreePath ?? null,
          prUrl: input.prUrl ?? null,
          commitSha: input.commitSha ?? null,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Started experiment ${item.id} on ${item.targetArtifact}.`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "evaluate": {
      if (input.improvementId !== undefined) {
        const res = yield* rsi
          .evaluateImprovement({
            botThreadId: callerId,
            improvementId: input.improvementId,
            ...(input.suite === undefined ? {} : { suite: input.suite }),
            ...(input.failingTestBeforeFix === undefined
              ? {}
              : { failingTestBeforeFix: input.failingTestBeforeFix }),
            ...(input.passingTestAfterFix === undefined
              ? {}
              : { passingTestAfterFix: input.passingTestAfterFix }),
          })
          .pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          summary: `Evaluated ${res.improvement.id}: delta=${res.improvement.deltaScore}, holdoutPassed=${res.improvement.holdoutPassed}.`,
          dataJson: encodeRsiJson(res),
        };
      }
      const run = yield* rsi
        .runEval({ botThreadId: callerId, suite: input.suite ?? "all" })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: run.summary,
        dataJson: encodeRsiJson(run),
      };
    }
    case "verify": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("verify requires improvementId.");
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const targetBotId = input.botThreadId ?? callerId;

      // Path A: An independent peer Bot authenticates directly as the reviewer via McpInvocationContext.
      if (targetBotId !== callerId) {
        if (input.verdict === undefined) {
          return yield* mcpFailure(
            "Peer Bot verification requires verdict ('approved' or 'rejected').",
          );
        }
        const callerShell = yield* threads
          .getThreadShell(callerId)
          .pipe(Effect.orElseSucceed(() => null));
        const item = yield* rsi
          .verifyImprovement({
            botThreadId: targetBotId,
            improvementId: input.improvementId,
            verifierThreadId: callerId,
            verifierModel: callerShell?.modelSelection.model ?? null,
            verdict: input.verdict,
            notes: input.notes ?? null,
          })
          .pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          summary: `Peer verification recorded for ${item.id}: ${item.verifierVerdict} (stage=${item.stage}).`,
          dataJson: encodeRsiJson(item),
        };
      }

      // Path B: The proposing Bot points to an independent reviewer thread; the server reads the
      // reviewer thread's persisted assistant messages and extracts the verdict bound to improvementId.
      if (input.verifierThreadId === undefined) {
        return yield* mcpFailure(
          "Self-verification is forbidden. Either have an independent peer Bot call verify with botThreadId, or pass verifierThreadId of a completed independent review thread containing RSI_VERIFY_APPROVE:<id> or RSI_VERIFY_REJECT:<id>.",
        );
      }
      const verifierThreadId = ThreadId.make(input.verifierThreadId);
      if (verifierThreadId === callerId) {
        return yield* mcpFailure("verifierThreadId cannot be the proposing Bot's own thread.");
      }
      const records = yield* threads
        .getThreadRecords(verifierThreadId, ["messages", "runs"], {
          messageRoles: ["user", "assistant"],
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || records.thread.deletedAt !== null) {
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" was not found on this server.`,
        );
      }
      const assignedToImprovement = records.messages.some(
        (msg) => msg.role === "user" && msg.text.includes(input.improvementId!),
      );
      if (!assignedToImprovement) {
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" was not assigned to review improvement "${input.improvementId}".`,
        );
      }
      const completedRunIds = new Set(
        records.runs.filter((run) => run.status === "completed").map((run) => run.id),
      );
      if (completedRunIds.size === 0) {
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" has no completed review run yet.`,
        );
      }
      const assistantMessages = records.messages.filter((msg) => msg.role === "assistant");
      const attested = extractServerAttestedVerdict(
        assistantMessages,
        completedRunIds,
        input.improvementId,
      );
      if (attested === null) {
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" has no completed unquoted verdict line bound to "${input.improvementId}" (expected a standalone line: RSI_VERIFY_APPROVE:${input.improvementId} or RSI_VERIFY_REJECT:${input.improvementId}).`,
        );
      }
      const verdictRun =
        attested.runId === null ? undefined : records.runs.find((run) => run.id === attested.runId);
      const verifierRunRequestedAtIso =
        verdictRun === undefined ? undefined : DateTime.formatIso(verdictRun.requestedAt);
      const item = yield* rsi
        .verifyImprovement({
          botThreadId: callerId,
          improvementId: input.improvementId,
          verifierThreadId,
          verifierModel: records.thread.modelSelection.model,
          verdict: attested.verdict,
          notes: input.notes ?? attested.notes,
          ...(verifierRunRequestedAtIso === undefined ? {} : { verifierRunRequestedAtIso }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Server-attested verification recorded for ${item.id}: ${item.verifierVerdict} (stage=${item.stage}).`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "adopt": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("adopt requires improvementId.");
      }
      const item = yield* rsi
        .adoptImprovement({
          botThreadId: callerId,
          improvementId: input.improvementId,
          ownerApproved: false,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Adopted ${item.id} with rollback checkpoint.`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "rollback": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("rollback requires improvementId.");
      }
      const item = yield* rsi
        .rollbackImprovement(callerId, input.improvementId, input.reason ?? "Rolled back by bot.")
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Rolled back ${item.id}.`,
        dataJson: encodeRsiJson(item),
      };
    }
  }
});

export const nukoBotKnowledgeAction = Effect.fn("Nuko.botKnowledge")(function* (
  input: typeof KnowledgeParameters.Type,
) {
  const rsiOpt = yield* Effect.serviceOption(RsiService.RsiService);
  if (Option.isNone(rsiOpt)) return yield* mcpFailure("RSI service is unavailable on this server.");
  const rsi = rsiOpt.value;
  const { callerId } = yield* requireBotCaller("Only a Bot can use t3_bot_knowledge.");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const allowedProjectIds: ReadonlyArray<ProjectId> = (caller?.botConfig?.projects ?? []).map(
    (project: { readonly projectId: ProjectId }) => project.projectId,
  );

  switch (input.action) {
    case "record": {
      if (
        input.topic === undefined ||
        input.claim === undefined ||
        input.evidence === undefined ||
        input.evidence.length === 0
      ) {
        return yield* mcpFailure("record requires topic, claim, and at least one evidence item.");
      }
      const targetScope = input.scope ?? "private";
      if (targetScope === "shared") {
        yield* nukoGuardDreamSharedWrite(callerId);
      }
      const res = yield* rsi.knowledge
        .record({
          botThreadId: callerId,
          scope: targetScope,
          projectId: input.projectId ?? null,
          allowedProjectIds,
          topic: input.topic,
          claim: input.claim,
          evidence: input.evidence,
          sourceType: input.sourceType ?? "experience",
          sourceRef: input.sourceRef ?? null,
          confidence: input.confidence ?? 0.8,
          ...(input.freshnessDays === undefined ? {} : { freshnessDays: input.freshnessDays }),
          expiresAt: input.expiresAt ?? null,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Knowledge ${res.entry.id} ${res.action} (v${res.entry.version}, conf=${res.entry.effectiveConfidence}).`,
        dataJson: encodeRsiJson(res),
      };
    }
    case "get": {
      if (input.knowledgeId === undefined) {
        return yield* mcpFailure("get requires knowledgeId.");
      }
      const entry = yield* rsi.knowledge
        .get({
          botThreadId: callerId,
          allowedProjectIds,
          knowledgeId: input.knowledgeId,
        })
        .pipe(Effect.mapError(mapErr));
      const offset = input.evidenceOffset ?? 0;
      const pageLimit = input.evidenceLimit ?? 10;
      const charOffset = input.evidenceCharOffset ?? 0;
      const charBudget = input.evidenceCharLimit ?? 8_000;
      const sliceItems = entry.evidence.slice(offset, offset + pageLimit);
      const pagedEvidence: string[] = [];
      let charsUsed = 0;
      let nextEvidenceCharOffset: number | undefined;
      let itemsConsumed = 0;
      for (let idx = 0; idx < sliceItems.length; idx += 1) {
        const rawItem = sliceItems[idx]!;
        const startAt = idx === 0 ? Math.min(charOffset, rawItem.length) : 0;
        const remaining = rawItem.slice(startAt);
        const spaceLeft = charBudget - charsUsed;
        if (remaining.length <= spaceLeft) {
          pagedEvidence.push(remaining);
          charsUsed += remaining.length;
          itemsConsumed += 1;
        } else {
          if (pagedEvidence.length === 0) {
            let cut = Math.max(1, Math.min(spaceLeft, remaining.length));
            // Never split a UTF-16 surrogate pair across pages so reassembly is lossless.
            if (
              cut < remaining.length &&
              cut > 1 &&
              remaining.charCodeAt(cut - 1) >= 0xd800 &&
              remaining.charCodeAt(cut - 1) <= 0xdbff
            ) {
              cut -= 1;
            }
            const part = remaining.slice(0, cut);
            pagedEvidence.push(part);
            nextEvidenceCharOffset = startAt + part.length;
          }
          break;
        }
      }
      const nextEvidenceOffset =
        nextEvidenceCharOffset === undefined && offset + itemsConsumed < entry.evidence.length
          ? offset + itemsConsumed
          : undefined;
      return {
        ok: true,
        summary: `Knowledge ${entry.id} (${entry.scope}, v${entry.version}, ${pagedEvidence.length}/${entry.evidence.length} evidence items).`,
        dataJson: encodeRsiJson({
          ...entry,
          evidence: pagedEvidence,
          evidenceCount: entry.evidence.length,
          evidenceOffset: offset,
          ...(nextEvidenceOffset === undefined ? {} : { nextEvidenceOffset }),
          ...(nextEvidenceCharOffset === undefined
            ? {}
            : { evidenceCharOffset: charOffset, nextEvidenceCharOffset }),
        }),
      };
    }
    case "search": {
      if (input.query === undefined) {
        return yield* mcpFailure("search requires query.");
      }
      const entries = yield* rsi.knowledge
        .search({
          botThreadId: callerId,
          allowedProjectIds,
          query: input.query,
          ...(input.includeStale === undefined ? {} : { includeStale: input.includeStale }),
          limit: Math.min(input.limit ?? 10, 25),
        })
        .pipe(Effect.mapError(mapErr));
      const queryTokens = [...new Set(tokenizeForMatching(input.query))];
      const compactEntries = entries.map((entry) => {
        // Use the exact same tokenizer as scoreKnowledgeMatch (including 2-char tokens like "CI")
        // so query-matching evidence items always surface first in the preview.
        const rankedEvidence = entry.evidence
          .map((item, idx) => {
            const itemTokens = tokenizeForMatching(item);
            let matches = 0;
            for (const q of queryTokens) {
              if (
                itemTokens.some(
                  (t) =>
                    t === q ||
                    (q.length >= 4 && t.length >= 4 && (t.startsWith(q) || q.startsWith(t))),
                )
              ) {
                matches += 1;
              }
            }
            return { item, idx, matches };
          })
          .toSorted((a, b) => b.matches - a.matches || a.idx - b.idx)
          .slice(0, 3)
          .map((entryItem) => entryItem.item);
        const clippedEvidence = rankedEvidence.map((item) =>
          item.length > 180 ? `${item.slice(0, 179)}…` : item,
        );
        const evidenceTruncated =
          entry.evidence.length > rankedEvidence.length ||
          rankedEvidence.some((item) => item.length > 180);
        return {
          ...entry,
          evidence: clippedEvidence,
          evidenceCount: entry.evidence.length,
          ...(evidenceTruncated ? { evidenceTruncated: true as const } : {}),
        };
      });
      return {
        ok: true,
        summary: `Found ${entries.length} knowledge entries matching query.`,
        dataJson: encodeRsiJson(compactEntries),
      };
    }
    case "verify": {
      if (input.knowledgeId === undefined) {
        return yield* mcpFailure("verify requires knowledgeId.");
      }
      const entry = yield* rsi.knowledge
        .verify({
          botThreadId: callerId,
          knowledgeId: input.knowledgeId,
          ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
          ...(input.evidence === undefined ? {} : { addEvidence: input.evidence }),
          ...(input.freshnessDays === undefined ? {} : { freshnessDays: input.freshnessDays }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Verified knowledge ${entry.id} (v${entry.version}, effConf=${entry.effectiveConfidence}).`,
        dataJson: encodeRsiJson(entry),
      };
    }
    case "share": {
      if (
        input.knowledgeId === undefined ||
        (input.scope !== "project" && input.scope !== "shared")
      ) {
        return yield* mcpFailure("share requires knowledgeId and scope ('project' or 'shared').");
      }
      if (input.scope === "shared") {
        yield* nukoGuardDreamSharedWrite(callerId);
      }
      const entry = yield* rsi.knowledge
        .share({
          botThreadId: callerId,
          knowledgeId: input.knowledgeId,
          targetScope: input.scope,
          projectId: input.projectId ?? null,
          allowedProjectIds,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Shared knowledge ${entry.id} to ${entry.scope} scope.`,
        dataJson: encodeRsiJson(entry),
      };
    }
    case "retract": {
      if (input.knowledgeId === undefined) {
        return yield* mcpFailure("retract requires knowledgeId.");
      }
      const entry = yield* rsi.knowledge
        .retract({
          botThreadId: callerId,
          knowledgeId: input.knowledgeId,
          reason: input.reason ?? "Retracted by bot.",
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Retracted knowledge ${entry.id}.`,
        dataJson: encodeRsiJson(entry),
      };
    }
    case "gaps": {
      const entries = yield* rsi.knowledge
        .gaps(callerId, input.limit ?? 12, allowedProjectIds)
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Identified ${entries.length} knowledge gaps (stale, contradicted, or low confidence).`,
        dataJson: encodeRsiJson(entries),
      };
    }
  }
});

const RecipeParameters = Schema.Struct({
  action: Schema.Literals([
    "list",
    "propose",
    "test",
    "adopt",
    "run",
    "batch",
    "rollback",
    "invalidate",
  ]),
  recipeId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  description: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  specJson: Schema.optional(Schema.String.check(Schema.isMaxLength(12_000))),
  targetVersion: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  forceFullOutput: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
});

export const NukoBotRecipe = Tool.make("t3_bot_recipe", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Manage and run versioned deterministic read+project+diff recipes (or run up to 8 authorized read steps in one batch call). Actions: list, propose (draft/version specJson with steps of kind bot_memory_read|knowledge_search|file_read|project_snapshot), test (dry-run), adopt, run (returns unchanged:true or only changed steps), batch, rollback, invalidate.",
  parameters: RecipeParameters,
  success: Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    dataJson: Schema.String,
  }),
})
  .annotate(Tool.Title, "Manage deterministic bot recipes")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const makeAuthorizedRecipeExecutor = (input: {
  readonly callerId: ThreadId;
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
  readonly rsi: RsiService.RsiService["Service"];
  readonly botService: BotService.BotService["Service"];
  readonly runFileRead: (
    params: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, NukoRsiError>;
}): RecipeStepExecutor => ({
  executeStep: Effect.fn("NukoRsi.executeRecipeStep")(function* (
    botThreadId: ThreadId,
    step: RecipeStepSpec,
  ) {
    const params = step.params ?? {};
    switch (step.kind) {
      case "bot_memory_read": {
        const files = yield* input.botService
          .readFiles({ threadId: botThreadId })
          .pipe(Effect.mapError((err) => new NukoRsiError({ message: err.message })));
        const rawSections = Array.isArray(params["sections"])
          ? params["sections"].filter((s): s is string => typeof s === "string")
          : ["instructions", "noteSlugs"];
        const sectionSet = new Set(rawSections);
        const out: Record<string, unknown> = {};
        if (sectionSet.has("instructions")) out["instructions"] = files.preferences;
        if (sectionSet.has("noteSlugs")) out["noteSlugs"] = files.notes.map((n) => n.slug);
        if (sectionSet.has("notes")) out["notes"] = files.notes;
        return out;
      }
      case "knowledge_search": {
        const query =
          typeof params["query"] === "string" && params["query"].trim().length > 0
            ? params["query"].trim().slice(0, 320)
            : "";
        if (query === "") {
          return yield* new NukoRsiError({
            message: `Step "${step.id}" (knowledge_search) requires a non-empty params.query.`,
          });
        }
        const limit =
          typeof params["limit"] === "number" && Number.isFinite(params["limit"])
            ? Math.min(20, Math.max(1, Math.round(params["limit"])))
            : 8;
        const entries = yield* input.rsi.knowledge.search({
          botThreadId: input.callerId,
          allowedProjectIds: input.allowedProjectIds,
          query,
          includeStale: params["includeStale"] === true,
          limit,
        });
        return entries.map((e) => ({
          id: e.id,
          topic: e.topic,
          claim: e.claim,
          scope: e.scope,
          effectiveConfidence: e.effectiveConfidence,
          status: e.status,
        }));
      }
      case "file_read": {
        return yield* input.runFileRead(params);
      }
      case "project_snapshot": {
        const snap = yield* input.rsi.getBotSnapshot(input.callerId);
        return {
          openWeaknesses: snap.weaknesses
            .filter((w) => w.status === "open")
            .slice(0, 8)
            .map((w) => ({ id: w.id, title: w.title, priorityScore: w.priorityScore })),
          activeExperiments: snap.improvements
            .filter((i) => i.stage === "experimenting" || i.stage === "verified")
            .slice(0, 8)
            .map((i) => ({ id: i.id, title: i.title, stage: i.stage })),
          todayUsdCost: snap.telemetry.todayUsdCost,
          cacheHitRate: snap.telemetry.cacheHitRate ?? 0,
        };
      }
    }
  }),
});

const nukoBotRecipeAction = Effect.fn("NukoRsi.botRecipeTool")(function* (
  input: typeof RecipeParameters.Type,
) {
  const {
    callerId,
    bots: botService,
    scope,
  } = yield* requireBotCaller("Only a Bot can use t3_bot_recipe.");
  const rsiOpt = yield* Effect.serviceOption(RsiService.RsiService);
  if (Option.isNone(rsiOpt)) {
    return yield* mcpFailure("RSI service is not available on this server.");
  }
  const rsi = rsiOpt.value;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const allowedProjectIds: ReadonlyArray<ProjectId> = [
    ...(caller?.projectId != null ? [caller.projectId] : []),
    ...(caller?.botConfig?.projects ?? []).map(
      (project: { readonly projectId: ProjectId }) => project.projectId,
    ),
  ];

  const executor = makeAuthorizedRecipeExecutor({
    callerId,
    allowedProjectIds,
    rsi,
    botService,
    runFileRead: (params) => {
      if (Option.isNone(serverConfigOpt)) {
        return Effect.fail(
          new NukoRsiError({
            message: "file_read recipe step is unavailable in this environment.",
          }),
        );
      }
      return decodeFileReadParams(params).pipe(
        Effect.mapError(
          (err) =>
            new NukoRsiError({
              message: `Invalid file_read recipe parameters: ${String(err)}`,
            }),
        ),
        Effect.flatMap((decoded) =>
          Effect.promise(() => import("../fileRead/tool.ts")).pipe(
            Effect.flatMap(({ nukoBotFileRead }) =>
              nukoBotFileRead(decoded).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(BotService.BotService, botService),
                Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
                Effect.mapError((err) => new NukoRsiError({ message: err.message })),
              ),
            ),
          ),
        ),
      );
    },
  });

  switch (input.action) {
    case "list": {
      const recipes = yield* rsi.recipes
        .list(callerId, input.limit ?? 20)
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Found ${recipes.length} deterministic recipe(s).`,
        dataJson: encodeRsiJson(recipes),
      };
    }
    case "propose": {
      if (
        input.name === undefined ||
        input.description === undefined ||
        input.specJson === undefined
      ) {
        return yield* mcpFailure("propose requires name, description, and specJson.");
      }
      const parsed = parseRsiJsonObject(input.specJson);
      if (parsed === null) {
        return yield* mcpFailure("specJson must be a valid JSON object.");
      }
      const recipe = yield* rsi.recipes
        .propose({
          botThreadId: callerId,
          recipeId: input.recipeId,
          name: input.name,
          description: input.description,
          spec: parsed,
          reason: input.reason,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Saved recipe ${recipe.id} v${recipe.version} (${recipe.status}) with ${recipe.stepCount} step(s).`,
        dataJson: encodeRsiJson(recipe),
      };
    }
    case "test": {
      if (input.recipeId === undefined) return yield* mcpFailure("test requires recipeId.");
      const result = yield* rsi.recipes
        .test({ botThreadId: callerId, recipeId: input.recipeId, executor })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: result.passed,
        summary: result.superseded
          ? `Recipe ${result.recipeId} v${result.version} dry-run was superseded by v${result.currentVersion} (${result.status}); re-test current revision before adopting.`
          : result.passed
            ? `Recipe ${result.recipeId} v${result.version} dry-run passed (${result.outputChars} chars, ${result.durationMs}ms).`
            : `Recipe ${result.recipeId} v${result.version} dry-run failed: missing ${result.missingExpected.join(", ")}.`,
        dataJson: encodeRsiJson(result),
      };
    }
    case "adopt": {
      if (input.recipeId === undefined) return yield* mcpFailure("adopt requires recipeId.");
      const recipe = yield* rsi.recipes
        .adopt({ botThreadId: callerId, recipeId: input.recipeId })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Adopted recipe ${recipe.id} v${recipe.version}.`,
        dataJson: encodeRsiJson(recipe),
      };
    }
    case "run": {
      if (input.recipeId === undefined) return yield* mcpFailure("run requires recipeId.");
      const result = yield* rsi.recipes
        .run({
          botThreadId: callerId,
          recipeId: input.recipeId,
          executor,
          forceFullOutput: input.forceFullOutput,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: result.summary,
        dataJson: encodeRsiJson(result),
      };
    }
    case "batch": {
      if (input.specJson === undefined) {
        return yield* mcpFailure('batch requires specJson (e.g. {"steps":[...]}).');
      }
      const parsed = parseRsiJsonObject(input.specJson);
      if (parsed === null || !Array.isArray(parsed["steps"])) {
        return yield* mcpFailure('batch specJson must be a JSON object with a "steps" array.');
      }
      const result = yield* rsi.recipes
        .batch({ botThreadId: callerId, steps: parsed["steps"], executor })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Executed ${result.stepCount} authorized read step(s) in 1 round trip (${result.outputChars} chars, ${result.durationMs}ms).`,
        dataJson: encodeRsiJson(result),
      };
    }
    case "rollback": {
      if (input.recipeId === undefined) return yield* mcpFailure("rollback requires recipeId.");
      const recipe = yield* rsi.recipes
        .rollback({
          botThreadId: callerId,
          recipeId: input.recipeId,
          targetVersion: input.targetVersion,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Rolled back recipe ${recipe.id} to v${recipe.version}.`,
        dataJson: encodeRsiJson(recipe),
      };
    }
    case "invalidate": {
      if (input.recipeId === undefined) return yield* mcpFailure("invalidate requires recipeId.");
      const recipe = yield* rsi.recipes
        .invalidate({ botThreadId: callerId, recipeId: input.recipeId, reason: input.reason })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Invalidated recipe ${recipe.id}.`,
        dataJson: encodeRsiJson(recipe),
      };
    }
  }
});

export const nukoBotRsiHandler = McpToolAccess.actsAsCaller(nukoBotRsiAction);
export const nukoBotKnowledgeHandler = McpToolAccess.actsAsCaller(nukoBotKnowledgeAction);
export const nukoBotRecipeHandler = McpToolAccess.actsAsCaller(nukoBotRecipeAction);
