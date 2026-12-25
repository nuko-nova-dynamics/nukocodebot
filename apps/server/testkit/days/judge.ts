import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as OwnerChat from "../../src/nuko/regression/bot-messaging/ownerChat.testkit.ts";
import { type LiveStory, Story } from "../story/Story.ts";
import type { Day } from "./day.ts";
import { marksOf, type Turn } from "./owed.ts";
import { readsAbandonedSends } from "./server.ts";

export interface Failure {
  readonly check:
    | "HIDDEN"
    | "DOUBLED"
    | "LOST"
    | "TWICE"
    | "NOT ARRIVED"
    | "GAVE UP"
    | "UNHEARD"
    | "NEVER ENDS"
    | "STALLED";
  readonly way: string;
  readonly detail: string;
}

export interface Note {
  readonly about: "PARTLY SHOWN" | "SHOWN, NOT OWED" | "TOLD";
  readonly way: string;
  readonly detail: string;
}

export interface Verdict {
  readonly found: ReadonlyArray<Failure>;
  readonly notes: ReadonlyArray<Note>;
}

const CHAT = ["server", "apps", "window"];

const withoutStack = (error: string) =>
  error
    .split("\n")
    .filter((line) => !/^\s*(at |$)/.test(line))
    .join(" | ")
    .slice(0, 300);

export const judge = Effect.fnUntraced(function* (
  story: LiveStory,
  { commands, ledger, lostCards, toSendAgain }: Day,
  isBot: (thread: string) => boolean,
) {
  const found: Array<Failure> = [];
  const notes: Array<Note> = [];
  const { order } = ledger;

  const chatSays = Effect.fnUntraced(function* (bot: string, title: string, mark: string) {
    const { turnItems } = yield* story.projection(bot as ThreadId);
    return turnItems.some(
      (item) =>
        item.type === "system_notice" &&
        item.nukoBotTool === true &&
        item.title === title &&
        item.message.includes(`${mark}X`),
    );
  });
  const saysWorkStopped = Effect.fnUntraced(function* ({ kind, startedWith, thread }: Turn) {
    if (kind !== "restart + stopped work") return false;
    for (const mark of startedWith.filter((news) => news.startsWith("BG")))
      if (yield* chatSays(thread, "Background work stopped before it finished", mark)) return true;
    return false;
  });

  for (const turn of order) {
    if (turn.reply === undefined || !isBot(turn.thread)) continue;
    const bot = turn.thread as ThreadId;
    const text = `Closing words RE${turn.reply}X.`;
    const way = `${turn.kind} | ${ledger.whyOwed(turn)}`;
    const { messages, runs } = yield* story.projection(bot);
    const stored = messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.text === text &&
        runs.some(({ id }) => id === message.runId),
    );
    if (stored.length === 0) {
      found.push({
        check: "LOST",
        way: "the answer was not saved",
        detail: `${bot} RE${turn.reply}, ${way}`,
      });
      continue;
    }
    let shown = "";
    yield* story.play(
      Story.perform(
        "what the owner sees",
        Effect.map(OwnerChat.shown(bot, text), (places) => {
          shown = places;
        }),
      ),
    );
    const seenIn =
      shown === "yes" ? CHAT : CHAT.filter((place) => shown.split(" ").includes(place));
    const owed = ledger.isOwed(turn.id);
    const detail = `${bot} RE${turn.reply}, turn with ${marksOf(turn).join(" ") || "no news"}, shown: ${shown}`;
    if (owed && seenIn.length === 0 && (yield* saysWorkStopped(turn)))
      notes.push({ about: "TOLD", way: "the chat says that the work was stopped", detail });
    else if (owed && seenIn.length < CHAT.length) found.push({ check: "HIDDEN", way, detail });
    else if (owed && shown !== "yes")
      notes.push({ about: "PARTLY SHOWN", way: `${way} | ${shown}`, detail });
    if (!owed && seenIn.length > 0)
      notes.push({ about: "SHOWN, NOT OWED", way: turn.kind, detail });
    if (stored.length > 1)
      found.push({ check: "DOUBLED", way, detail: `${detail}, stored ${stored.length} times` });
  }

  for (const [mark, thread] of ledger.arrivals) {
    const way = ledger.kindOfNews(mark);
    if (ledger.turnsReachedBy(mark).length === 0 && toSendAgain.has(mark))
      notes.push({
        about: "TOLD",
        way: "the card says Send again",
        detail: `${mark} to ${thread}`,
      });
    else if (ledger.turnsReachedBy(mark).length === 0 && ledger.namedInNote(mark, thread))
      notes.push({
        about: "TOLD",
        way: "a note says that it was stopped",
        detail: `${mark} to ${thread}`,
      });
    else if (ledger.turnsReachedBy(mark).length === 0)
      found.push({ check: "NOT ARRIVED", way, detail: `${mark} to ${thread}` });
    else if (ledger.cameAgainAfterItsAnswer(mark))
      found.push({ check: "TWICE", way, detail: `${mark} to ${thread}` });
  }
  for (const { mark, thread } of ledger.answersGivenTwice())
    found.push({ check: "TWICE", way: ledger.kindOfNews(mark), detail: `${mark} to ${thread}` });
  for (const card of lostCards) found.push({ check: "LOST", way: "a card", detail: card });
  for (const bot of new Set(commands)) {
    const typed = commands.filter((other) => other === bot).length;
    const { runs } = yield* story.projection(bot);
    const ranFor = new Map<string, Set<Turn>>();
    for (const turn of order) {
      if (turn.thread !== bot || turn.kind !== "owner's command") continue;
      const message = runs.find(({ id }) => id === turn.id)?.userMessageId ?? turn.id;
      ranFor.set(message, (ranFor.get(message) ?? new Set()).add(turn));
    }
    if (ranFor.size < typed)
      found.push({
        check: "LOST",
        way: "his command never reached a turn",
        detail: `${bot} ran ${ranFor.size} of ${typed}`,
      });
    for (const turns of ranFor.values())
      if ([...turns].slice(0, -1).some(({ ended }) => ended))
        found.push({
          check: "TWICE",
          way: "his command ran again after it had ended",
          detail: `${bot} ran it in ${turns.size} turns`,
        });
  }

  const carriedOnBy = (turn: Turn): ReadonlyArray<Turn> => [
    turn,
    ...order.filter(({ continues }) => continues === turn.id).flatMap(carriedOnBy),
  ];
  for (const [mark, thread] of ledger.ownerWrote) {
    const detail = `${mark} to ${thread}`;
    const reached = ledger.turnsReachedBy(mark).flatMap(carriedOnBy);
    if (ledger.cameAgainAfterItsAnswer(mark))
      found.push({ check: "TWICE", way: "owner's message in two turns", detail });
    if (reached.some(({ reply }) => reply !== undefined)) continue;
    const stoppedBy = reached.map((turn) => turn.stoppedBy).filter((by) => by !== undefined);
    if (stoppedBy.includes("owner")) continue;
    if (
      toSendAgain.has(mark) ||
      (yield* chatSays(thread, "Not answered yet", mark.replace("CA", "CQ")))
    ) {
      const way = toSendAgain.has(mark) ? "the card says Send again" : "the chat says so";
      notes.push({ about: "TOLD", way, detail });
      continue;
    }
    found.push({
      check: "LOST",
      way:
        reached.length === 0
          ? "never reached a turn"
          : stoppedBy.length > 0
            ? "a Bot stopped the turn that had read it"
            : "its turn never ended with a text",
      detail,
    });
  }

  for (const [id, { from, heard, to }] of ledger.questions)
    if (!heard && ledger.turnsReachedBy(`QU${id}`).length > 0)
      found.push({
        check: "UNHEARD",
        way: "a Bot asked, heard no answer",
        detail: `QU${id} by ${from} to ${to}`,
      });
  for (const { bot, mark, worker } of ledger.unheardWorkers())
    found.push({
      check: "UNHEARD",
      way: "a worker asked, heard no answer",
      detail: `${mark} by ${worker} to ${bot}`,
    });

  yield* story.play(
    readsAbandonedSends(({ effect_type, last_error, thread_id }) =>
      found.push({
        check: "GAVE UP",
        way: effect_type,
        detail: `${thread_id}: ${withoutStack(last_error ?? "")}`,
      }),
    ),
  );
  return { found, notes } satisfies Verdict;
});
