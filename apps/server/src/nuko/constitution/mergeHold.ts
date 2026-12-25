import { RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCardOfMessage } from "../botChat/answerMessage.ts";
import {
  isMessageSuppressedByControlRules,
  readActiveControlRules,
} from "../memory/controlRules.ts";
import { isPrivateText } from "../memory/privateText.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { evaluateSingleOwnerMessage, type LineageHold, type OwnerHoldWords } from "./lineage.ts";

type Threads = Pick<
  ThreadManagementService.ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords"
>;
type Message = OrchestrationV2ConversationMessage;

export interface ShownHold {
  readonly atMs: number;
  readonly private?: true;
  readonly chat?: string;
  readonly words?: OwnerHoldWords;
  readonly seemsAbout?: string;
}

const RECENT_OWNER_MESSAGES = 64;

const sentAt = (message: Message) => DateTime.toEpochMillis(message.createdAt);

const holdingMessages = (messages: ReadonlyArray<Message>) => {
  let holding: Array<{ readonly atMs: number; readonly words: OwnerHoldWords }> = [];
  for (const message of messages) {
    const { hold, explicitLift } = evaluateSingleOwnerMessage(message.text.trim());
    if (hold !== undefined) holding.push({ atMs: sentAt(message), words: hold });
    else if (explicitLift) holding = [];
  }
  return holding.toReversed();
};

const upTo = (hold: LineageHold, messages: ReadonlyArray<Message>) =>
  messages.filter((message) => sentAt(message) <= hold.grantedAtMs);

const readHoldTurn = Effect.fn("NukoMergeHold.readTurn")(function* (
  threads: Threads,
  hold: LineageHold,
) {
  const said = (messages: ReadonlyArray<Message>) =>
    messages.filter(nukoIsOwnerMessage).toSorted((left, right) => sentAt(left) - sentAt(right));
  const turn = yield* threads.getThreadRecords(hold.originBotThreadId, ["messages"], {
    messageRunIds: [RunId.make(hold.originRunId)],
    messageRoles: ["user"],
  });
  const own = said(turn.messages);
  if (holdingMessages(upTo(hold, own)).length > 0) return own;
  const recent = said(
    (yield* threads.getThreadRecords(hold.originBotThreadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: RECENT_OWNER_MESSAGES,
    })).messages,
  );
  const last = recent.findLast((message) => sentAt(message) === hold.grantedAtMs);
  return recent.filter(({ runId }) => runId !== null && runId === last?.runId);
});

export const privateMessagesOf = Effect.fn("NukoMergeHold.privateMessagesOf")(
  function* (sql: SqlClient.SqlClient, botThreadId: ThreadId) {
    const rules = yield* readActiveControlRules(sql, botThreadId);
    const withheld = new Set(
      rules.flatMap(({ excludedMessageIds }) =>
        excludedMessageIds.map((id) => nukoCardOfMessage(id) ?? id),
      ),
    );
    return ({ id, text }: Pick<Message, "id" | "text">): boolean =>
      isPrivateText(text) ||
      withheld.has(nukoCardOfMessage(id) ?? id) ||
      isMessageSuppressedByControlRules(rules, id, text);
  },
  Effect.catchCause(() => Effect.succeed(() => true)),
);

const explainHold = Effect.fn("NukoMergeHold.explainHold")(
  function* (threads: Threads, sql: SqlClient.SqlClient, hold: LineageHold) {
    const said = yield* readHoldTurn(threads, hold);
    const holding = holdingMessages(upTo(hold, said));
    if (said.some(yield* privateMessagesOf(sql, hold.originBotThreadId)))
      return [{ atMs: holding[0]?.atMs ?? hold.grantedAtMs, private: true as const }];
    const shell = yield* threads.getThreadShell(hold.originBotThreadId);
    return holding.map((one) => ({ ...one, ...(shell === null ? {} : { chat: shell.title }) }));
  },
  Effect.catchCause(() => Effect.succeed([])),
);

export const explainHolds = Effect.fn("NukoMergeHold.explainHolds")(function* (
  threads: Threads,
  sql: SqlClient.SqlClient,
  holds: ReadonlyArray<LineageHold>,
): Effect.fn.Return<ReadonlyArray<ShownHold>> {
  const turns = new Map<string, LineageHold>();
  for (const hold of holds.toSorted((left, right) => right.grantedAtMs - left.grantedAtMs)) {
    const turn = `${hold.originBotThreadId}\0${hold.originRunId}`;
    if (!turns.has(turn)) turns.set(turn, hold);
  }
  const shown = yield* Effect.forEach(turns.values(), (hold) =>
    explainHold(threads, sql, hold).pipe(
      Effect.map((found): ReadonlyArray<ShownHold> =>
        found.length === 0 ? [{ atMs: hold.grantedAtMs }] : found,
      ),
    ),
  );
  return shown.flat().toSorted((left, right) => right.atMs - left.atMs);
});
