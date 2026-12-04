import {
  NukoChatOutputFields,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProposalService from "./ProposalService.ts";
import { type BotProposalRecord, MAX_PENDING_PROPOSALS_PER_BOT } from "./store.ts";

const Parameters = Schema.Struct({
  action: Schema.Literals(["propose", "list", "withdraw"]),
  dedupKey: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(80)).annotate({
      description:
        'propose: stable ASCII slug (a-z, 0-9, ., _, :, /, -, e.g. "nightly-pr-digest"). Dismissed keys cannot be re-proposed.',
    }),
  ),
  title: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(160)).annotate({
      description: "propose: concise one-line title of the suggestion.",
    }),
  ),
  rationale: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: "propose: why this would help Julio and what pattern you noticed.",
    }),
  ),
  proposedAction: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(400)).annotate({
      description:
        "propose: concrete action you can perform on a wake turn if Julio accepts (not owner-only changes like creating Bots, changing Bot projects/tools/notifications, or setting a routine model).",
    }),
  ),
  proposalId: Schema.optional(
    Schema.String.annotate({ description: "withdraw: proposalId from list." }),
  ),
  includeDecided: Schema.optional(
    Schema.Boolean.annotate({ description: "list: include accepted and dismissed proposals." }),
  ),
});

const ProposalView = Schema.Struct({
  proposalId: Schema.String,
  dedupKey: Schema.String,
  title: Schema.String,
  rationale: Schema.String,
  proposedAction: Schema.String,
  state: Schema.Literals(["pending", "accepted", "dismissed", "withdrawn"]),
  createdAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
});

export const NukoBotPropose = Tool.make("t3_bot_propose", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    ProposalService.ProposalService,
  ],
  description: `Queue a consent-first proactive proposal for Julio (max ${MAX_PENDING_PROPOSALS_PER_BOT} pending per Bot) for actions you can run on an autonomous wake turn (routines on your default model, watches, waits, intents, follow-ups); ask Julio in chat instead for owner-only changes (creating Bots, changing Bot projects/tools/notifications, or setting a routine model). Stable ASCII dedupKey; dismissed keys stay suppressed. Only Julio decides proposals; use withdraw to cancel a pending one.`,
  parameters: Parameters,
  success: Schema.Struct({
    proposals: Schema.Array(ProposalView),
    proposalId: Schema.optional(Schema.String),
    ...NukoChatOutputFields,
  }),
})
  .annotate(Tool.Title, "Manage proactive proposals")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toView = (row: BotProposalRecord) => ({
  proposalId: row.proposalId,
  dedupKey: row.dedupKey,
  title: row.title,
  rationale: row.rationale,
  proposedAction: row.proposedAction,
  state: row.state,
  createdAt: row.createdAt,
  decidedAt: row.decidedAt,
});

const nukoBotProposeAction = Effect.fn("Nuko.botPropose")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const proposals = yield* ProposalService.ProposalService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can manage proposals.",
    });
  }
  const mapProposalError = (error: ProposalService.ProposalError) => invalid(error.message);

  if (input.action === "list") {
    const rows = yield* proposals
      .list(callerId, input.includeDecided === true)
      .pipe(Effect.mapError(mapProposalError));
    return { proposals: rows.map(toView) };
  }

  if (input.action === "withdraw") {
    if (input.proposalId === undefined || input.proposalId.trim() === "") {
      return yield* invalid("withdraw requires proposalId.");
    }
    const result = yield* proposals
      .withdraw(callerId, input.proposalId)
      .pipe(Effect.mapError(mapProposalError));
    return { proposals: result.proposals.map(toView), proposalId: result.proposalId };
  }

  if (
    input.dedupKey === undefined ||
    input.title === undefined ||
    input.rationale === undefined ||
    input.proposedAction === undefined
  ) {
    return yield* invalid("propose requires dedupKey, title, rationale, and proposedAction.");
  }
  const result = yield* proposals
    .propose({
      botThreadId: callerId,
      dedupKey: input.dedupKey,
      title: input.title,
      rationale: input.rationale,
      proposedAction: input.proposedAction,
    })
    .pipe(Effect.mapError(mapProposalError));
  const created = result.proposals.find((row) => row.proposalId === result.proposalId);
  return {
    proposals: result.proposals.map(toView),
    proposalId: result.proposalId,
    ...(created === undefined
      ? {}
      : {
          nukoChat: {
            kind: "proactive_proposal" as const,
            proposalId: created.proposalId,
            dedupKey: created.dedupKey,
            title: created.title,
            rationale: created.rationale,
            proposedAction: created.proposedAction,
          },
        }),
  };
});

export const nukoBotProposeHandler = McpToolAccess.either(
  (input: typeof Parameters.Type) => input.action === "list",
  McpToolAccess.readsAsCaller(nukoBotProposeAction),
  McpToolAccess.actsAsCaller(nukoBotProposeAction),
);
