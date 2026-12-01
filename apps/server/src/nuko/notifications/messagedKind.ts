import {
  isBotChatMessage,
  nukoBotMessagePreview,
  type OrchestrationV2ConversationMessage,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { holdsSecretValue } from "../memory/secrets.ts";

/** How much of a message's start is checked for a secret before its preview is kept. */
const PREVIEW_SECRET_SCAN_CHARS = 600;

/** Starts the id of the message that wakes the chief about a failed night. */
export const NUKO_MAINTENANCE_MESSAGE_PREFIX = "nuko-maintenance:";

/** Starts the id of a wake whose turn's message only goes on Julio's list, such as a heartbeat's. */
export const NUKO_LIST_ONLY_MESSAGE_PREFIX = "nuko-list-only:";

/**
 * Marks a Bot's message as a failed-night report when the turn that sent it began with the
 * failed-night wake, so clients and the push relay can apply that setting instead of the
 * message one. It rides on the same command as `messagedAt`, so no client sees one without the
 * other.
 */
export const nukoMessagedKind = (
  startedBy: Pick<OrchestrationV2ConversationMessage, "id"> | undefined,
  messagePreview: string | null = null,
) => ({
  nukoBotChain: {
    messagedKind:
      startedBy?.id.startsWith(NUKO_MAINTENANCE_MESSAGE_PREFIX) === true
        ? ("failedNight" as const)
        : null,
    messagedListOnly:
      startedBy?.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) === true ? (true as const) : null,
    messagePreview,
  },
});

interface ShownText {
  readonly text: string;
  readonly at: number;
}

/**
 * What the chat showed Julio last from one run, the same way the Bot's chat picks its rows: what
 * it sent with `send_to_user`, and its final reply only when Julio's or another agent's message
 * started the turn. A routine's or a wake's reply stays private, so it never becomes the preview.
 */
export function nukoShownText(input: {
  readonly chatTurn: boolean;
  /** The run's assistant messages, oldest first. */
  readonly replies: ReadonlyArray<ShownText>;
  readonly sent: ReadonlyArray<ShownText>;
}): string | undefined {
  const reply = input.chatTurn
    ? input.replies.findLast((message) => message.text.trim() !== "")
    : undefined;
  const sent = input.sent.reduce<ShownText | undefined>(
    (latest, next) => (latest === undefined || next.at >= latest.at ? next : latest),
    undefined,
  );
  if (reply === undefined) return sent?.text;
  if (sent === undefined) return reply.text;
  return sent.at > reply.at ? sent.text : reply.text;
}

const latestShownText = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy: OrchestrationV2ConversationMessage | undefined,
) {
  const chatTurn = startedBy !== undefined && isBotChatMessage(startedBy);
  const replies = chatTurn
    ? (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
        messageRoles: ["assistant"],
      })).messages.map((message) => ({
        text: message.text,
        at: DateTime.toEpochMillis(message.createdAt),
      }))
    : [];
  const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
    turnItemTypes: ["dynamic_tool"],
    turnItemStatuses: ["completed"],
  });
  const sent = turnItems.flatMap((item) => {
    if (item.type !== "dynamic_tool") return [];
    const text = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
    return text === undefined
      ? []
      : [{ text, at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt) }];
  });
  return nukoShownText({ chatTurn, replies, sent });
});

/**
 * The preview kept for a message. It goes to every client's list of Bots and to the phone's lock
 * screen, so a message that opens with something secret gets none: the cut could keep part of
 * the value.
 */
export const nukoStoredPreview = (text: string | undefined): string | null =>
  text === undefined || holdsSecretValue(text.slice(0, PREVIEW_SECRET_SCAN_CHARS))
    ? null
    : nukoBotMessagePreview(text);

/** `nukoMessagedKind` with the start of the message the run showed Julio. */
export const nukoMessaged = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy: OrchestrationV2ConversationMessage | undefined,
) {
  const text = yield* latestShownText(projectionStore, threadId, runId, startedBy).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return nukoMessagedKind(startedBy, nukoStoredPreview(text));
});
