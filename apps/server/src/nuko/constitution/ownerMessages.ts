import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsQuestionAnswerMessage } from "../botChat/answerMessage.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoAsksToWait, nukoLiftsWaitsAbout, nukoTakesBack } from "../takesBack.ts";
import { isLongEnough, onlyWords, type OwnerText } from "./handedOrder.ts";
import {
  evaluateSingleOwnerMessage,
  ownerMessageWithholdsMerge,
  speaksOfMerging,
} from "./lineage.ts";
import { endsOrLifts } from "./passedOn.ts";
import { activeConstitutionStore } from "./store.ts";

type Message = OrchestrationV2ConversationMessage;

const sentAt = (message: Message) => DateTime.toEpochMillis(message.createdAt);

const runsOfTurn = (runs: ReadonlyArray<OrchestrationV2Run>, first: RunId | null) => {
  const turn: Array<OrchestrationV2Run> = [];
  let next = runs.find(({ id }) => id === first);
  while (next !== undefined && !turn.includes(next)) {
    turn.push(next);
    const { id } = next;
    next = runs.find(
      (run) =>
        run.restartContinuationOfRunId === id ||
        run.usageLimitContinuationOfRunId === id ||
        run.manualContinuationOfRunId === id,
    );
  }
  return turn;
};

const FIRST_READ = 256;
const LINK_TARGET = /\]\([^)\s]*\)/gu;

export const olderWaitsOf = Effect.fn("NukoOwnerMessages.olderWaitsOf")(function* (
  botThreadId: ThreadId,
  {
    holdsByItself,
    heldIds,
    answeredIds,
    openedAtMs = -Infinity,
  }: {
    readonly holdsByItself: boolean;
    readonly heldIds: ReadonlySet<string>;
    readonly answeredIds: ReadonlySet<string>;
    readonly openedAtMs?: number | undefined;
  },
) {
  const texts = yield* activeConstitutionStore().ownerTexts(
    botThreadId,
    yield* Clock.currentTimeMillis,
  );
  const yeses = texts.flatMap(({ text, sentAtMs }) => {
    const lifts = nukoLiftsWaitsAbout(text);
    return lifts === undefined ? [] : [{ sentAtMs, lifts }];
  });
  const isLifted = (wait: OwnerText) =>
    yeses.some(({ sentAtMs, lifts }) => sentAtMs > wait.sentAtMs && lifts(wait.text));
  const refusals = new Set(texts.filter(({ text }) => ownerMessageWithholdsMerge(text)));
  const waits = texts.filter(
    (one) =>
      (holdsByItself && refusals.has(one)) ||
      ((refusals.has(one) ||
        nukoAsksToWait(one.text) ||
        (one.sentAtMs >= openedAtMs && nukoTakesBack(one))) &&
        (answeredIds.has(one.id) || !isLifted(one))),
  );
  const firstOf = (some: ReadonlyArray<OwnerText>) =>
    Math.min(...some.map(({ sentAtMs }) => sentAtMs));
  const firstMs = firstOf(
    waits.filter((one) => heldIds.has(one.id) || (holdsByItself && refusals.has(one))),
  );
  const firstAnsweredMs = firstOf(waits.filter(({ id }) => answeredIds.has(id)));
  const lifts = texts.filter(
    ({ id, text, sentAtMs }) =>
      (sentAtMs > firstMs || (answeredIds.has(id) && sentAtMs > firstAnsweredMs)) &&
      (evaluateSingleOwnerMessage(text.trim()).explicitLift ||
        (!nukoIsQuestionAnswerMessage(id) && speaksOfMerging(text.replace(LINK_TARGET, "]")))),
  );
  return [...new Set([...waits, ...lifts].map(({ id }) => id))];
});

export const ownerMessagesSince = Effect.fn("NukoOwnerMessages.messagesSince")(function* (
  threads: Pick<ThreadManagementService.ThreadManagementServiceShape, "getThreadRecords">,
  botThreadId: ThreadId,
  sinceMs: number | undefined,
  passedOn: ReadonlySet<string> = new Set(),
  olderIds: ReadonlyArray<MessageId> = [],
) {
  const older =
    olderIds.length === 0
      ? []
      : (yield* threads.getThreadRecords(botThreadId, ["messages"], {
          messageRoles: ["user"],
          messageIds: olderIds,
        })).messages.filter(nukoIsOwnerMessage);
  for (let limit = FIRST_READ; ; limit *= 4) {
    const { messages } = yield* threads.getThreadRecords(botThreadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: limit,
    });
    const own = messages
      .filter(nukoIsOwnerMessage)
      .toSorted((left, right) => sentAt(left) - sentAt(right));
    const recentIds = new Set(own.map(({ id }) => id));
    const missing = older.filter(({ id }) => !recentIds.has(id));
    const runIds = [
      ...new Set([...missing, ...messages].flatMap(({ runId }) => (runId === null ? [] : [runId]))),
    ];
    const { runs } =
      runIds.length === 0
        ? { runs: [] }
        : yield* threads.getThreadRecords(botThreadId, ["runs"], {
            runIds,
            includeRestartContinuations: true,
          });
    const passed = own.filter(({ id }) => passedOn.has(id));
    const passedSinceMs = Math.min(
      ...passed.filter(({ text }) => isLongEnough(onlyWords(text))).map(sentAt),
    );
    const withItsTurn = (message: Message) => {
      const turn = runsOfTurn(runs, message.runId);
      const isOpen = turn.some(
        ({ completedAt }) =>
          completedAt === null || DateTime.toEpochMillis(completedAt) >= (sinceMs ?? Infinity),
      );
      return {
        message,
        turnRunIds: turn.map(({ id }) => id),
        counts:
          (sinceMs !== undefined && (sentAt(message) >= sinceMs || isOpen)) ||
          passedOn.has(message.id) ||
          (sentAt(message) >= passedSinceMs && endsOrLifts(message)),
      };
    };
    const said = own.map(withItsTurn);
    const isBeforeAll =
      own[0] !== undefined && sentAt(own[0]) < Math.min(sinceMs ?? Infinity, passedSinceMs);
    if (
      messages.length < limit ||
      (isBeforeAll && passed.length === passedOn.size && !said[0]!.counts)
    ) {
      const isOlder = new Set<string>(olderIds);
      return [...missing.map(withItsTurn), ...said].flatMap(({ message, turnRunIds, counts }) =>
        counts || isOlder.has(message.id) ? [{ message, turnRunIds, isOlder: !counts }] : [],
      );
    }
  }
});
