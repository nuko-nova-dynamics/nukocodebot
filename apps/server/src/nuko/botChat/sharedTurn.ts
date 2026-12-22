import {
  CommandId,
  type EnvironmentId,
  MessageId,
  NUKO_OWNER_RELAY_PREFIX,
  nukoIsBot,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";

import { nukoIsWakeMessage } from "../botTurnNote.ts";
import { NUKO_LIST_ONLY_MESSAGE_PREFIX } from "../notifications/messagedKind.ts";
import { nukoOwner, ownerWords } from "../owner.ts";

export const nukoIsHandoff = (
  selfId: ThreadId,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "role" | "createdBy" | "creationSource" | "senderThreadId" | "linkedSender" | "nukoBotGroup"
  >,
) =>
  message.role === "user" &&
  message.createdBy === "agent" &&
  message.creationSource === "mcp" &&
  message.nukoBotGroup === undefined &&
  (message.linkedSender === undefined
    ? message.senderThreadId !== undefined && message.senderThreadId !== selfId
    : message.linkedSender.nukoBot === undefined);

export type NukoAsker =
  | { readonly key: string; readonly threadId: ThreadId; readonly environmentId?: undefined }
  | { readonly key: string; readonly threadId: ThreadId; readonly environmentId: EnvironmentId };

export const nukoAskerKey = (threadId: string, environmentId?: string) =>
  environmentId === undefined ? threadId : `${environmentId}/${threadId}`;

export const nukoAskerOf = (
  message: Pick<OrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">,
): NukoAsker =>
  message.linkedSender === undefined
    ? { key: nukoAskerKey(message.senderThreadId!), threadId: message.senderThreadId! }
    : {
        key: nukoAskerKey(message.linkedSender.threadId, message.linkedSender.environmentId),
        threadId: message.linkedSender.threadId,
        environmentId: message.linkedSender.environmentId,
      };

const SOMEONE_ELSE = "";

type Written = Parameters<typeof nukoIsHandoff>[1] & Parameters<typeof nukoIsWakeMessage>[0];

const writerOf = (selfId: ThreadId, message: Written) => {
  if (message.role !== "user") return undefined;
  if (nukoIsHandoff(selfId, message)) return nukoAskerOf(message).key;
  return nukoIsWakeMessage(message) &&
    !message.id.startsWith(NUKO_OWNER_RELAY_PREFIX) &&
    !message.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX)
    ? undefined
    : SOMEONE_ELSE;
};

export const nukoIsSharedTurn = (
  selfId: ThreadId,
  messages: ReadonlyArray<Written>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
) => {
  const writers = new Set(
    messages.flatMap((message) => {
      const writer = writerOf(selfId, message);
      return writer === undefined ? [] : [writer];
    }),
  );
  if (turnItems.some((item) => item.type === "user_input_request" && item.questionAnswer))
    writers.add(SOMEONE_ELSE);
  return writers.size > 1;
};

export const nukoSharedTurnField = (
  self: Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId },
  runMessages: ReadonlyArray<Written>,
  joining: Omit<Written, "role">,
): { readonly nukoSharedTurn?: true } => {
  const message = { ...joining, role: "user" as const };
  return nukoIsBot(self) &&
    nukoIsHandoff(self.id, message) &&
    nukoIsSharedTurn(self.id, [...runMessages, message])
    ? { nukoSharedTurn: true }
    : {};
};

const labelOf = (line: string) =>
  /^(?:[-+•]|\d+[.)])?\s*(?:for\s+)?([^:]{1,120}?)\s*:/u
    .exec(
      line
        .replace(/[*_`#>~]/gu, "")
        .trim()
        .toLowerCase(),
    )?.[1]
    ?.trim();

export const nukoWithoutOwnerPart = (text: string, askerName: string | undefined) => {
  const name = (nukoOwner().name.trim() || ownerWords().name).toLowerCase();
  const owner = new Set([name, name === "the user" ? name : name.split(/\s+/u)[0]]);
  let owners = false;
  const kept = text.split(/\r?\n/u).filter((line) => {
    const label = labelOf(line);
    if (label !== undefined && owner.has(label)) owners = true;
    else if (label !== undefined && label === askerName?.trim().toLowerCase()) owners = false;
    return !owners;
  });
  return kept.join("\n").trim();
};

export const nukoUnsentAnswerNotice = (input: {
  readonly botThreadId: ThreadId;
  readonly turnId: RunId;
  readonly asker: NukoAsker;
}) => {
  const id = `${NUKO_LIST_ONLY_MESSAGE_PREFIX}shared-turn:${input.turnId}:${input.asker.key}`;
  const where =
    input.asker.environmentId === undefined ? "" : `, environmentId ${input.asker.environmentId}`;
  const summary = "Your answer was not sent to a thread that asked you";
  return {
    threadId: input.botThreadId,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    text: `${summary}: someone else also wrote in that turn, so none of your closing text went to it. If it still needs an answer, send it with t3_thread_send (threadId ${input.asker.threadId}${where}), with only what is meant for that thread. Otherwise do nothing.`,
    attachments: [],
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "system" as const },
      outcome: "updated" as const,
      summary,
    },
    mode: "queue" as const,
  };
};
