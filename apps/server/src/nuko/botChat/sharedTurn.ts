import {
  CommandId,
  type EnvironmentId,
  MessageId,
  nukoIsBot,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { runOutcome } from "../../orchestration-v2/RestartBackgroundNote.ts";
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

export const nukoContinues = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId ??
  run.backgroundContinuationOfRunId;

export const nukoIsSameTurn = (earlier: OrchestrationV2Run, later: OrchestrationV2Run) =>
  runOutcome(earlier) !== "completed" || later.backgroundContinuationOfRunId === earlier.id;

const SOMEONE_ELSE = "";

type Written = Parameters<typeof nukoIsHandoff>[1] &
  Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">;

export const nukoIsSharedTurn = (
  selfId: ThreadId,
  runIds: ReadonlyArray<RunId>,
  messages: ReadonlyArray<Written>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
) => {
  const writers = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    const ownWork = message.delegatedCompletion?.parentRunId;
    if (ownWork !== undefined && runIds.includes(ownWork)) continue;
    writers.add(nukoIsHandoff(selfId, message) ? nukoAskerOf(message).key : SOMEONE_ELSE);
  }
  if (turnItems.some((item) => item.type === "user_input_request" && item.questionAnswer))
    writers.add(SOMEONE_ELSE);
  return writers.size > 1;
};

export const nukoSharedTurnField = Effect.fnUntraced(function* <E>(input: {
  readonly self: Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId };
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly target: OrchestrationV2Run;
  readonly joining: Omit<Written, "role">;
  readonly readMessages: (
    runIds: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2ConversationMessage>, E>;
}): Effect.fn.Return<{ readonly nukoSharedTurn?: true }, E> {
  const { self, runs, target } = input;
  const joining = { ...input.joining, role: "user" as const };
  if (!nukoIsBot(self) || !nukoIsHandoff(self.id, joining)) return {};
  const runIds = [target.id];
  for (let run = target; ;) {
    const earlier = runs.find(({ id }) => id === nukoContinues(run));
    if (earlier === undefined || runIds.includes(earlier.id) || !nukoIsSameTurn(earlier, run))
      break;
    runIds.push(earlier.id);
    run = earlier;
  }
  const messages = yield* input.readMessages(runIds);
  const prompts = new Set(
    runs.flatMap((run) =>
      runIds.includes(run.id) && nukoContinues(run) !== undefined ? [run.userMessageId] : [],
    ),
  );
  const written = messages.filter(({ id }) => !prompts.has(id));
  return nukoIsSharedTurn(self.id, runIds, [...written, joining]) ? { nukoSharedTurn: true } : {};
});

const plainName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[*_`~]/gu, "")
    .replace(/^(?:[^\p{L}\p{N}]|\d+[.)])+|[^\p{L}\p{N}]+$/gu, "");

const labelOf = (line: string) =>
  plainName(line.split(/[:：]/u, 1)[0] ?? "").replace(/^for\s+/u, "");

export const nukoWithoutOwnerPart = (text: string, askerName: string | undefined) => {
  const name = nukoOwner().name.trim() || ownerWords().name;
  const owner = new Set([name, name === "the user" ? name : name.split(/\s+/u)[0]!].map(plainName));
  const asker = plainName(askerName ?? "");
  let owners = false;
  const kept = text.split(/\r?\n/u).filter((line) => {
    const label = labelOf(line);
    if (owner.has(label)) owners = true;
    else if (label !== "" && label === asker) owners = false;
    return !owners;
  });
  return kept.join("\n").trim();
};

export const nukoUnsentAnswerNotice = (input: {
  readonly botThreadId: ThreadId;
  readonly turnId: RunId;
  readonly asker: NukoAsker;
  readonly stillWorking: boolean;
}) => {
  const id = `${NUKO_LIST_ONLY_MESSAGE_PREFIX}shared-turn:${input.turnId}:${input.asker.key}`;
  const where =
    input.asker.environmentId === undefined ? "" : `, environmentId ${input.asker.environmentId}`;
  const summary = "Your answer was not sent to a thread that asked you";
  return {
    threadId: input.botThreadId,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    text: `${summary}: someone else also wrote in that turn, so none of your closing text went to it. If it still needs an answer, send it with t3_thread_send (threadId ${input.asker.threadId}${where}), with only what is meant for that thread.${input.stillWorking ? " Work that turn started still runs, so wait for it if the answer depends on it." : ""} Otherwise do nothing.`,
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
