import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { IsoDateTime, ScheduledTaskId, ThreadId } from "../baseSchemas.ts";
import { BOT_FILE_MAX_CHARS } from "../bots.ts";

/**
 * What a Bot did that its chat shows as one line: Nuko's Bot tools put one of these in their
 * result under `nukoChat`, and clients draw it in the Bot's chat. Turns' other tool activity stays
 * hidden there.
 */
export const NUKO_CHAT_OUTPUT_KEY = "nukoChat";

const Line = Schema.String.check(Schema.isMaxLength(300));
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const NukoMemorySaveId = Id;
export const NukoInstructionsProposalId = Id;

export const NukoBotChatEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("routine"),
    action: Schema.Literals(["created", "changed", "paused", "resumed", "waiting"]),
    routineId: ScheduledTaskId,
    title: Line,
  }),
  /** Work handed to another Bot with t3_thread_send. */
  Schema.Struct({
    kind: Schema.Literal("handoff"),
    threadId: ThreadId,
    name: Line,
    text: Line,
  }),
  /** `saveId` only when Julio started the turn: then the chat offers Undo. */
  Schema.Struct({
    kind: Schema.Literal("memory"),
    memory: Schema.Literals(["own", "shared"]),
    text: Schema.String.check(Schema.isMaxLength(1_000)),
    saveId: Schema.optional(NukoMemorySaveId),
  }),
  /** A change to its own instructions that waits for Julio's Update or Not now. */
  Schema.Struct({
    kind: Schema.Literal("instructions"),
    proposalId: NukoInstructionsProposalId,
    reason: Line,
  }),
]);
export type NukoBotChatEvent = typeof NukoBotChatEvent.Type;

/** The result field Nuko's Bot tools add; absent when the call changed nothing Julio sees. */
export const NukoChatOutputFields = {
  [NUKO_CHAT_OUTPUT_KEY]: Schema.optional(NukoBotChatEvent),
};

const DiffLine = Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS));

export const NukoInstructionsProposal = Schema.Struct({
  proposalId: NukoInstructionsProposalId,
  createdAt: IsoDateTime,
  reason: Schema.String,
  removed: Schema.Array(DiffLine),
  added: Schema.Array(DiffLine),
  /** `outdated`: the instructions changed after the Bot proposed this, so it no longer applies. */
  status: Schema.Literals(["open", "applied", "dismissed", "outdated"]),
  decidedAt: Schema.NullOr(IsoDateTime),
  /** A decided card lists only the start of the change. An open one lists every line. */
  clipped: Schema.optional(Schema.Boolean),
});
export type NukoInstructionsProposal = typeof NukoInstructionsProposal.Type;

export const NukoMemoryEngineName = Schema.Literals(["hindsight", "honcho", "graphiti"]);

export const NukoMemorySave = Schema.Struct({
  saveId: NukoMemorySaveId,
  status: Schema.Literals(["saved", "removed", "partly_removed"]),
  /** After Undo: the engines that no longer hold it. */
  removed: Schema.Array(NukoMemoryEngineName),
  /** After Undo: the engines that still hold it, and why. */
  kept: Schema.Array(Schema.Struct({ engine: NukoMemoryEngineName, reason: Schema.String })),
});
export type NukoMemorySave = typeof NukoMemorySave.Type;

export const NukoBotChatStateInput = Schema.Struct({ threadId: ThreadId });
export type NukoBotChatStateInput = typeof NukoBotChatStateInput.Type;

/** What the cards in one Bot's chat need: its proposals and the saves Julio can undo. */
export const NukoBotChatState = Schema.Struct({
  threadId: ThreadId,
  proposals: Schema.Array(NukoInstructionsProposal),
  saves: Schema.Array(NukoMemorySave),
});
export type NukoBotChatState = typeof NukoBotChatState.Type;

export const NukoProposalDecideInput = Schema.Struct({
  threadId: ThreadId,
  proposalId: NukoInstructionsProposalId,
  decision: Schema.Literals(["update", "dismiss"]),
});
export type NukoProposalDecideInput = typeof NukoProposalDecideInput.Type;

export const NukoMemoryUndoInput = Schema.Struct({
  threadId: ThreadId,
  saveId: NukoMemorySaveId,
});
export type NukoMemoryUndoInput = typeof NukoMemoryUndoInput.Type;

/** Julio dismisses one item of a Bot's open work from his list: it closes without a report. */
export const NukoOpenWorkDismissInput = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type NukoOpenWorkDismissInput = typeof NukoOpenWorkDismissInput.Type;

export class NukoBotChatError extends Schema.TaggedError<NukoBotChatError>()("NukoBotChatError", {
  message: Schema.String,
}) {}

export const NUKO_BOT_CHAT_WS_METHODS = {
  subscribe: "nuko.botChat.subscribe",
  decideProposal: "nuko.botChat.decideProposal",
  undoMemory: "nuko.botChat.undoMemory",
  dismissOpenWork: "nuko.botChat.dismissOpenWork",
} as const;

const error = Schema.Union([NukoBotChatError, EnvironmentAuthorizationError]);

export const NUKO_BOT_CHAT_RPCS = [
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.subscribe, {
    payload: NukoBotChatStateInput,
    success: NukoBotChatState,
    error,
    stream: true,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.decideProposal, {
    payload: NukoProposalDecideInput,
    success: NukoInstructionsProposal,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.undoMemory, {
    payload: NukoMemoryUndoInput,
    success: NukoMemorySave,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork, {
    payload: NukoOpenWorkDismissInput,
    success: Schema.Struct({ closed: Schema.Boolean }),
    error,
  }),
] as const;

export const NUKO_BOT_CHAT_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_BOT_CHAT_RPC_SCOPES = {
  [NUKO_BOT_CHAT_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  ...NUKO_BOT_CHAT_CLIENT_GUARDED_RPC_SCOPES,
} as const;

export const NUKO_BOT_CHAT_RPC_AGGREGATES = {
  [NUKO_BOT_CHAT_WS_METHODS.subscribe]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: "nukoBotChat",
} as const;
