import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isBotChatMessage,
  isBotChatReplyInput,
  isBotPeerMessage,
  isBotTextWithoutContent,
  botReplyNotificationOwner,
} from "@t3tools/contracts/bots";
import type { NukoShows } from "@t3tools/contracts/nuko/botTurnNote";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { nukoIsBookkeeping } from "@t3tools/shared/nuko/chatEvent";
import { sentListOnlyFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import { nukoIsOwnersOwnStop } from "./ownerRunsNext.ts";

type Text = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;
type Asker = "owner" | "bot" | "nobody";

export type NukoOpening =
  | { readonly kind: "private" }
  | { readonly kind: "setup" }
  | { readonly kind: "start" }
  | { readonly kind: "final answer" }
  | { readonly kind: "item"; readonly itemId: string };

export interface NukoTurn {
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly opening: NukoOpening;
  readonly end: "running" | "completed" | "cut";
}

export interface NukoDecidedTexts {
  readonly decided: ReadonlyMap<TurnItemId, NukoShows>;
  readonly closing: TurnItemId | undefined;
}

export const nukoByOrdinal = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> =>
  items.every((item) => typeof item.ordinal === "number")
    ? items.toSorted((left, right) => left.ordinal - right.ordinal)
    : items;

const isFinished = (item: Text) =>
  item.status === "completed" && item.streaming !== true && item.delivery !== "async";

const isWork = (item: OrchestrationV2TurnItem): boolean => {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "todo_list":
    case "checkpoint":
    case "run_interrupt_request":
      return false;
    case "notification":
      return item.source.kind !== "nuko_bot_group";
    case "user_input_request":
      return item.questionAnswer === undefined;
    default:
      return true;
  }
};

const isListed = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" && item.status === "completed" && sentListOnlyFromToolItem(item);

const sentBy = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" && item.status === "completed"
    ? sentMessageFromToolItem({ toolName: item.toolName, output: item.output })?.trim()
    : undefined;

const isAnsweredCard = (item: OrchestrationV2TurnItem) =>
  item.type === "user_input_request" &&
  item.questionAnswer !== undefined &&
  item.responseMode !== "message";

export const nukoIsFromOwner = (
  item: OrchestrationV2TurnItem,
  counts: typeof isBotChatMessage = isBotChatReplyInput,
): boolean =>
  (item.type === "user_message" &&
    item.status === "completed" &&
    counts({ ...item, id: item.messageId, createdBy: item.createdBy ?? "user" })) ||
  isAnsweredCard(item);

const isFromBot = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" &&
  item.nukoBotGroup === undefined &&
  isBotPeerMessage({ ...item, id: item.messageId });

export const nukoIsOwnersInput = (item: OrchestrationV2TurnItem): boolean =>
  nukoIsFromOwner(item) ||
  (item.type === "notification" && botReplyNotificationOwner(item.id) === "human");

export function nukoDecideTexts(turn: NukoTurn): NukoDecidedTexts {
  const items = nukoByOrdinal(turn.items);
  const { opening } = turn;
  const opensAt =
    opening.kind === "item" ? items.findIndex((item) => item.id === opening.itemId) : -1;
  const decided = new Map<TurnItemId, NukoShows>();
  const decide = (text: Text | undefined, shows: NukoShows) => {
    if (text !== undefined && text.nukoShows === undefined && !decided.has(text.id))
      decided.set(text.id, shows);
  };

  let open = opening.kind !== "private" && opening.kind !== "item";
  let onlyFinalAnswer = opening.kind !== "start" && opening.kind !== "setup";
  let asker: Asker = "nobody";
  let settled: Text | undefined;
  let newest: Text | undefined;
  let thenSaved: Text | undefined;
  let overtaken: Text | undefined;
  let final: Text | undefined;
  let last: Text | undefined;
  let lastAnswer: Text | undefined;
  let latest:
    | { readonly text: Text; readonly fuller: ReadonlyArray<Text>; readonly wroteSince: boolean }
    | undefined;
  let noted = false;
  let wrote = false;
  const above: Text[] = [];
  const sent = new Set<string>();

  const show = (text: Text | undefined, value: NukoShows = "answer") => {
    const of = text !== undefined && latest?.text === text ? latest : undefined;
    for (const answer of of?.fuller ?? []) decide(answer, "answer");
    decide(text, of !== undefined && of.fuller.length > 0 && !of.wroteSince ? "also" : value);
  };
  const answerSoFar = () => final ?? settled;
  const showSettled = () => {
    if (asker === "bot" && (!open || onlyFinalAnswer)) {
      if (open) show(final === settled ? overtaken : (final ?? overtaken));
      decide(open ? settled : answerSoFar(), "bot");
    } else if (open) {
      show(final);
      show(settled ?? overtaken);
      if (latest !== undefined && latest.fuller.length > 0) show(latest.text);
    }
  };

  for (const [index, item] of items.entries()) {
    const fromOwner = nukoIsFromOwner(item);
    const input = fromOwner || item.type === "user_message";
    if (input || index === opensAt) showSettled();
    if (index === opensAt) {
      for (const text of above) decide(text, "kept");
      open = true;
      last = lastAnswer = latest = undefined;
      noted = false;
    }
    if (input) {
      if (fromOwner) {
        if (onlyFinalAnswer) last = lastAnswer = answerSoFar();
        if (asker !== "owner") {
          latest = undefined;
          noted = false;
        }
        onlyFinalAnswer = false;
        asker = "owner";
        if (nukoIsFromOwner(item, isBotChatMessage)) sent.clear();
      } else if (asker !== "owner") {
        asker = !isFromBot(item) ? "nobody" : opening.kind === "start" ? "owner" : "bot";
        if (asker === "owner") {
          latest = undefined;
          noted = false;
        }
      }
      if (fromOwner || !open) final = undefined;
      settled = newest = thenSaved = overtaken = undefined;
      wrote = true;
      continue;
    }
    if (item.type !== "assistant_message") {
      if (isListed(item)) noted = true;
      else if (isWork(item)) {
        const message = sentBy(item);
        if (message !== undefined) sent.add(message);
        settled = overtaken = undefined;
        if (nukoIsBookkeeping(item)) {
          noted = true;
          thenSaved = newest;
        } else latest = newest = thenSaved = undefined;
        if (sent.size > 0 && last?.phase === "commentary") last = lastAnswer;
      }
      continue;
    }
    newest = thenSaved = undefined;
    if (isBotTextWithoutContent(item.text)) continue;
    if (!isFinished(item)) {
      if (final === undefined) last = item;
      overtaken = settled ?? overtaken;
      if (asker === "bot" || !onlyFinalAnswer) settled = undefined;
      continue;
    }
    if (sent.has(item.text.trim())) continue;
    if (opensAt !== -1 && index < opensAt) above.push(item);
    const isAnswer = item.phase === undefined || item.phase === "final_answer";
    settled = isAnswer ? item : undefined;
    overtaken = undefined;
    newest = item;
    if (final !== undefined && item.phase !== "final_answer") continue;
    if (item.phase === "final_answer") final = item;
    const before = noted ? latest : undefined;
    latest = {
      text: item,
      fuller:
        !onlyFinalAnswer &&
        asker !== "nobody" &&
        before !== undefined &&
        before.text.text.length > item.text.length
          ? [...before.fuller, before.text]
          : [],
      wroteSince: wrote,
    };
    noted = wrote = false;
    last = item;
  }

  if (turn.end === "running") return { decided, closing: undefined };
  const finished = answerSoFar() ?? overtaken ?? (asker === "bot" ? undefined : thenSaved);
  const answer = onlyFinalAnswer ? finished : last;
  if (!open) {
    if (asker === "bot") decide(finished, "bot");
    return { decided, closing: undefined };
  }
  if (answer !== undefined && !isFinished(answer)) {
    const stoppedByOwner = items.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled" &&
        nukoIsOwnersOwnStop(item),
    );
    decide(overtaken, stoppedByOwner ? "also" : "answer");
    decide(answer, "also");
    return { decided, closing: undefined };
  }
  const quoted =
    opening.kind !== "setup" && !(turn.end === "cut" && answer?.phase === "commentary");
  show(answer, quoted ? "answer" : "also");
  return {
    decided,
    closing: (latest?.text === answer ? latest?.fuller[0] : undefined)?.id ?? answer?.id,
  };
}
