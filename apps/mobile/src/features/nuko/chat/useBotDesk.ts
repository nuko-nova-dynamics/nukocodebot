import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoAnswersInChat,
  nukoChatTellsAnswer,
} from "@t3tools/client-runtime/nuko/answer-reading";
import {
  deskCardsForOwner,
  deskDecisionKey,
  type DeskItem,
} from "@t3tools/client-runtime/nuko/desk";
import {
  type HomeFailure,
  homeDecisions,
  homeFailures,
  userWroteSinceFailure,
} from "@t3tools/client-runtime/nuko/home-brief";
import { nukoHeldOffer, nukoNextWaiting } from "@t3tools/client-runtime/nuko/next-bot";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { NukoBotQuestion, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { useState } from "react";

import { useEnvironmentQuery } from "../../../state/query";
import {
  botWorkerRequestsAtom,
  environmentThreadDetails,
  environmentThreads,
} from "../../../state/threads";
import { botChatEnvironment } from "../botChat/botChatState";
import { useLostMachines } from "../home/lostMachines";
import { useNukoBotOrder } from "../home/useNukoBotRoster";
import { useNukoDecisions } from "../home/useNukoDecisions";

type Shell = EnvironmentThreadShell;
type Item = DeskItem<Shell>;

const NONE: ReadonlyArray<string> = [];

export interface BotDesk {
  readonly bot: Shell | null;
  readonly ready: boolean;
  readonly asks: ReadonlyArray<Item>;
  readonly onTheWay: ReadonlyArray<NukoBotQuestion>;
  readonly failures: ReadonlyArray<HomeFailure<Shell>>;
  readonly next: Item | null;
}

export function useBotDesk(botRef: ScopedThreadRef): BotDesk {
  const { groups, shellByKey, queue, questionsWaiting } = useNukoDecisions();
  const requests = useAtomValue(botWorkerRequestsAtom(botRef));
  const chat = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: botRef.environmentId,
      input: { threadId: botRef.threadId },
    }),
  ).data;
  const answersInChat = useAtomValue(environmentThreadDetails.quietThreadAtom(botRef), (detail) =>
    nukoAnswersInChat(detail?.projection.visibleTurnItems ?? []).join("\n"),
  ).split("\n");
  const thread = useAtomValue(environmentThreads.stateAtom(botRef.environmentId, botRef.threadId));
  const ready = Option.exists(AsyncResult.value(thread), ({ data }) => Option.isSome(data));
  const botKey = scopedThreadKey(botRef);
  const bot = shellByKey.get(botKey) ?? null;
  const decisions = homeDecisions(queue, NONE);
  const isHere = (item: Item) =>
    item.bot.id === botRef.threadId && item.bot.environmentId === botRef.environmentId;
  const keyOfBot = (item: Item) =>
    scopedThreadKey(scopeThreadRef(item.bot.environmentId, item.bot.id));
  const lost = useLostMachines();
  const reachable = decisions.filter((item) => isHere(item) || !lost.has(item.bot.environmentId));
  const waiting = new Set(reachable.map(keyOfBot));
  const order = useNukoBotOrder(groups.bots);
  const nextKey = nukoNextWaiting({ order, waiting, here: botKey });
  const [held, setHeld] = useState(nextKey);
  const offer = nukoHeldOffer({ held, next: nextKey, waiting, pointing: false });
  if (offer !== held) setHeld(offer);
  const next = reachable.find((item) => keyOfBot(item) === offer) ?? null;
  if (bot === null) return { bot, ready, asks: [], onTheWay: [], failures: [], next };
  const approvals = requests.map(({ thread, title, approval }): Item => {
    const worker = shellByKey.get(scopedThreadKey(thread)) ?? null;
    return {
      key: `request:${approval.requestId}`,
      bot,
      worker,
      kind: "approval",
      since: approval.createdAt,
      requestId: approval.requestId,
      work: { id: approval.requestId, title, thread },
      approval: {
        thread,
        requestId: approval.requestId,
        live: approval.responseCapability === "live",
        yes: true,
        no: true,
        requestKind: approval.requestKind,
        ...(approval.detail === undefined ? {} : { detail: approval.detail }),
      },
    };
  });
  const linkedApprovals = decisions.filter(
    (item) =>
      isHere(item) &&
      item.kind === "approval" &&
      item.worker !== null &&
      item.worker.environmentId !== botRef.environmentId &&
      !requests.some(({ approval }) => approval.requestId === item.requestId),
  );
  const counted = questionsWaiting.find(
    (entry) => entry.threadId === botRef.threadId && entry.environmentId === botRef.environmentId,
  );
  const questions = deskCardsForOwner(chat?.questions ?? [], counted).map((card): Item => ({
    key: `question:${card.questionId}`,
    bot,
    worker: null,
    kind: "question",
    since: card.createdAt,
    question: card.question,
    questionId: card.questionId,
    card,
  }));
  const proposals = (chat?.proposals ?? [])
    .filter((proposal) => proposal.status === "open")
    .map((proposal): Item => ({
      key: `proposal:${proposal.proposalId}`,
      bot,
      worker: null,
      kind: "proposal",
      since: proposal.createdAt,
      proposalId: proposal.proposalId,
    }));
  const others = decisions.filter(
    (item) =>
      isHere(item) &&
      item.kind !== "approval" &&
      item.kind !== "proposal" &&
      item.questionId === undefined &&
      item.answerFailed !== true,
  );
  return {
    bot,
    ready,
    asks: [...approvals, ...linkedApprovals, ...questions, ...proposals, ...others],
    onTheWay: (chat?.questions ?? []).filter(
      (card) =>
        card.closed === undefined &&
        card.answeredBy === undefined &&
        (card.delivery === "pending" || card.delivery === "sent") &&
        !nukoChatTellsAnswer(card, answersInChat),
    ),
    failures: homeFailures(groups).filter(
      (row) =>
        row.bot.id === botRef.threadId &&
        row.bot.environmentId === botRef.environmentId &&
        !userWroteSinceFailure(row),
    ),
    next,
  };
}

export const askKey = (item: Item) => `${deskDecisionKey(item)}:${item.key}`;
