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

export const nukoTurnRunIds = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  last: OrchestrationV2Run,
): ReadonlyArray<RunId> => {
  const runIds = [last.id];
  for (let run = last; ;) {
    const earlier = runs.find(({ id }) => id === nukoContinues(run));
    if (earlier === undefined || runIds.includes(earlier.id) || !nukoIsSameTurn(earlier, run))
      return runIds;
    runIds.push(earlier.id);
    run = earlier;
  }
};

export const nukoAnswersThisTurn = (
  selfId: ThreadId,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "nukoAskingRuns"
  >,
  runIds: { readonly has: (runId: RunId) => boolean },
) =>
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  (message.nukoAskingRuns ?? []).length > 0 &&
  message.nukoAskingRuns!.every(
    (asking) => asking.botThreadId === selfId && runIds.has(asking.originRunId),
  );

const QUESTION_MARK = /[?？]/u;
const NO_ANSWER = /\bno (?:answer|reply|response)(?: is| was)? (?:needed|necessary|required)\b/iu;

type Asking = Pick<
  OrchestrationV2ConversationMessage,
  "nukoNeedsAnswer" | "nukoAskingRuns" | "text"
>;

export const nukoAsksQuestion = (message: Asking) =>
  message.nukoNeedsAnswer ?? QUESTION_MARK.test(message.text);

export const nukoAsksSomething = (selfId: ThreadId, message: Asking) =>
  nukoAsksQuestion(message) ||
  (message.nukoNeedsAnswer === undefined &&
    !NO_ANSWER.test(message.text) &&
    message.nukoAskingRuns?.some(({ botThreadId }) => botThreadId === selfId) !== true);

const QUOTED =
  /(```|~~~)[\s\S]*?(?:\1|(?![\s\S]))|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])|^[ \t]*>.*$/gmu;
const ENDS_A_QUESTION = /[^\s=,(?]\s?\?+(?=[\s!)\]*_]|$)|？/u;

export const nukoAsksInItsOwnWords = (message: Asking) => {
  const ownWords = message.text.replace(QUOTED, "quoted");
  return message.nukoNeedsAnswer ?? (!NO_ANSWER.test(ownWords) && ENDS_A_QUESTION.test(ownWords));
};

const SOMEONE_ELSE = "";

type Written = Parameters<typeof nukoIsHandoff>[1] &
  Pick<OrchestrationV2ConversationMessage, "nukoAskingRuns"> & { readonly runId?: RunId | null };

export const nukoIsSharedTurn = (
  selfId: ThreadId,
  messages: ReadonlyArray<Written>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
) => {
  const runIds = new Set(messages.flatMap(({ runId }) => (runId == null ? [] : [runId])));
  const writers = new Set(
    messages.flatMap((message) =>
      message.role !== "user" || nukoAnswersThisTurn(selfId, message, runIds)
        ? []
        : [nukoIsHandoff(selfId, message) ? nukoAskerOf(message).key : SOMEONE_ELSE],
    ),
  );
  if (turnItems.some((item) => item.type === "user_input_request" && item.questionAnswer))
    writers.add(SOMEONE_ELSE);
  return writers.size > 1;
};

export const nukoAnswerByField = Effect.fnUntraced(function* <E>(input: {
  readonly self: Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId };
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly target: OrchestrationV2Run;
  readonly joining: Omit<Written, "role">;
  readonly readTurn: (runIds: ReadonlyArray<RunId>) => Effect.Effect<
    {
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    },
    E
  >;
}): Effect.fn.Return<{ readonly nukoAnswerBy?: "tool" }, E> {
  const { self, runs, target } = input;
  const joining = { ...input.joining, role: "user" as const };
  if (!nukoIsBot(self) || !nukoIsHandoff(self.id, joining)) return {};
  const runIds = nukoTurnRunIds(runs, target);
  const { messages, turnItems } = yield* input.readTurn(runIds);
  const prompts = new Set(
    runs.flatMap((run) =>
      runIds.includes(run.id) && nukoContinues(run) !== undefined ? [run.userMessageId] : [],
    ),
  );
  const written = messages.filter(({ id }) => !prompts.has(id));
  return nukoIsSharedTurn(self.id, [...written, joining], turnItems)
    ? { nukoAnswerBy: "tool" }
    : {};
});

const plainLabel = (label: string) =>
  label
    .replace(/\p{S}/gu, " ")
    .normalize("NFKD")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\p{Cf}\p{DI}\u0300-\u036F\u20D0-\u20FF]/gu, "")
    .replace(/[\u02B0-\u02FF]/gu, "'")
    .replace(/^(?:[^\p{L}\p{N}]|\d+[.)])+/gu, "");

const nameLetters = (name: string) => plainLabel(name).replace(/[^\p{L}\p{M}\p{N}]/gu, "");

const LIST_ITEM = /^[\s>]*(?:[-+•*]|\d+[.)])\s/u;

const ownerPartStart = (lines: ReadonlyArray<string>) => {
  const name = nukoOwner().name.trim() || ownerWords().name;
  const names = [name, name === "the user" ? name : name.split(/\s+/u)[0]!].map(nameLetters);
  const owner = new Set(names.filter((label) => label !== ""));
  return lines.findIndex((line) => {
    const [label = "", ...rest] = line.split(/[:：]/u);
    return (
      (rest.length > 0 || !LIST_ITEM.test(line)) &&
      [label, plainLabel(label).replace(/^(?:for|para)[^\p{L}\p{N}]+/u, "")].some((name) =>
        owner.has(nameLetters(name)),
      )
    );
  });
};

export const nukoWithoutOwnerPart = <M extends { readonly role: string; readonly text: string }>(
  messages: ReadonlyArray<M>,
  sinceEarlier = false,
): { readonly messages: ReadonlyArray<M>; readonly owners: boolean } => {
  let owners = sinceEarlier;
  const kept = messages.map((message) => {
    if (message.role !== "assistant") return message;
    if (owners) return { ...message, text: "" };
    const lines = message.text.split(/\r?\n/u);
    const start = ownerPartStart(lines);
    if (start === -1) return message;
    owners = true;
    return { ...message, text: lines.slice(0, start).join("\n").trim() };
  });
  return { messages: kept, owners };
};

export const nukoUnsentAnswerNotice = (input: {
  readonly botThreadId: ThreadId;
  readonly turnId: RunId;
  readonly asker: NukoAsker;
  readonly stillWorking: boolean;
  readonly shared: boolean;
  readonly question?: RunId | undefined;
  readonly wroteNothing?: boolean;
  readonly silentlyWaiting?: boolean;
  readonly owed?: boolean;
  readonly askedIn?: RunId | undefined;
}) => {
  const id = `${NUKO_LIST_ONLY_MESSAGE_PREFIX}shared-turn${input.stillWorking ? "-working" : input.silentlyWaiting === true ? "-silent" : ""}:${input.question === undefined ? input.turnId : `${input.botThreadId}/${input.question}`}:${input.asker.key}`;
  const where =
    input.asker.environmentId === undefined ? "" : `, environmentId ${input.asker.environmentId}`;
  const summary = "Your answer was not sent to a thread that asked you";
  const why = input.wroteNothing
    ? "your turn ended without one"
    : input.shared
      ? "someone else also wrote in that turn, so none of your closing text went to it"
      : input.question !== undefined
        ? "you were already told to answer it yourself, so your closing text did not go to it"
        : `your text from the label for ${ownerWords().name} on did not go to it`;
  return {
    threadId: input.botThreadId,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    text: `${summary}: ${why}. If it still needs an answer, send it with t3_thread_send (threadId ${input.asker.threadId}${where}, needsAnswer false unless you ask something), with only what is meant for that thread.${input.stillWorking ? " Work that turn started still ran when it ended. If it still runs and the answer depends on it, wait for it." : ""} Otherwise do nothing.`,
    attachments: [],
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "system" as const },
      outcome: "updated" as const,
      summary,
    },
    mode: "queue" as const,
    ...(input.owed === true
      ? {
          nukoOwedTo: {
            threadId: input.asker.threadId,
            ...(input.asker.environmentId === undefined
              ? {}
              : { environmentId: input.asker.environmentId }),
            ...(input.askedIn === undefined ? {} : { askedIn: input.askedIn }),
          },
        }
      : {}),
  };
};
