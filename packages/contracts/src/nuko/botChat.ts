import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { IsoDateTime, ScheduledTaskId, ThreadId, TurnItemId } from "../baseSchemas.ts";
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
    /** `waiting`: the pending change this card asks about, so a later one does not reuse it. */
    requestedAt: Schema.optional(IsoDateTime),
    requestId: Schema.optional(Id),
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

/** The app that showed a Bot's `send_to_user` message. */
export const NukoMessageSeenClient = Schema.Literals(["desktop", "web", "ios", "android"]);
export type NukoMessageSeenClient = typeof NukoMessageSeenClient.Type;

/** A client had the message's bubble on screen, in the foreground, with the Bot's chat open. */
export const NukoMessageSeenInput = Schema.Struct({
  threadId: ThreadId,
  /** The `send_to_user` tool item. */
  itemId: TurnItemId,
  client: NukoMessageSeenClient,
  appVersion: Schema.String.check(Schema.isMaxLength(64)),
  /** The client's clock when the bubble became visible. */
  seenAt: IsoDateTime,
});
export type NukoMessageSeenInput = typeof NukoMessageSeenInput.Type;

/** One client's first sight of a message. `recordedAt` is the server's clock. */
export const NukoMessageSeen = Schema.Struct({
  client: NukoMessageSeenClient,
  appVersion: Schema.String,
  /** The paired session's label, such as the machine's name. */
  session: Schema.NullOr(Schema.String),
  seenAt: IsoDateTime,
  recordedAt: IsoDateTime,
});
export type NukoMessageSeen = typeof NukoMessageSeen.Type;

/** On a `t3_thread_read` item for a `send_to_user` call: where and when it was on screen. */
export const NukoMessageSeenFields = {
  seen: Schema.optional(Schema.Array(NukoMessageSeen)),
};

export class NukoBotChatError extends Schema.TaggedError<NukoBotChatError>()("NukoBotChatError", {
  message: Schema.String,
}) {}

export const NUKO_BOT_CHAT_WS_METHODS = {
  subscribe: "nuko.botChat.subscribe",
  decideProposal: "nuko.botChat.decideProposal",
  undoMemory: "nuko.botChat.undoMemory",
  dismissOpenWork: "nuko.botChat.dismissOpenWork",
  recordSeen: "nuko.botChat.recordSeen",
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
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.recordSeen, {
    payload: NukoMessageSeenInput,
    success: Schema.Void,
    error,
  }),
] as const;

export const NUKO_BOT_CHAT_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: AuthOrchestrationOperateScope,
  // Anyone who can read the chat can say they saw it.
  [NUKO_BOT_CHAT_WS_METHODS.recordSeen]: AuthOrchestrationReadScope,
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
  [NUKO_BOT_CHAT_WS_METHODS.recordSeen]: "nukoBotChat",
} as const;
