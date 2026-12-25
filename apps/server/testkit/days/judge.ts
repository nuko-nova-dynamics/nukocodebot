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
    | "LATE"
    | "NOT LISTED"
    | "STILL LISTED"
    | "WRONGLY TOLD"
    | "NOT STOPPED"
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
  {
    commands,
    jobsStillListed,
    toldNotTaken,
    notStopped,
    wronglyTold,
    lateNews,
    ledger,
    lostCards,
    toSendAgain,
    unlistedJobs,
  }: Day,
  isBot: (thread: string) => boolean,
) {
  const found: Array<Failure> = [];
  const notes: Array<Note> = [];
  const { order } = ledger;

  const saysNotAnsweredYet = Effect.fnUntraced(function* (bot: string, mark: string) {
    const { turnItems } = yield* story.projection(bot as ThreadId);
    return turnItems.some(
      (item) =>
        item.type === "system_notice" &&
        item.nukoBotTool === true &&
        item.title === "Not answered yet" &&
        item.message.includes(`${mark}X`),
    );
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
    if (
      owed &&
      seenIn.length === 0 &&
      turn.askedToDealWithIt === true &&
      !ledger.isOwedForMore(turn)
    )
      notes.push({
        about: "TOLD",
        way: "the Bot was asked to start the stopped work again or tell him",
        detail,
      });
    else if (owed && seenIn.length < CHAT.length) found.push({ check: "HIDDEN", way, detail });
    else if (owed && shown !== "yes")
      notes.push({ about: "PARTLY SHOWN", way: `${way} | ${shown}`, detail });
    if (!owed && seenIn.length > 0)
      notes.push({ about: "SHOWN, NOT OWED", way: turn.kind, detail });
    if (stored.length > 1)
      found.push({ check: "DOUBLED", way, detail: `${detail}, stored ${stored.length} times` });
  }

  const carriedOnBy = (turn: Turn): ReadonlyArray<Turn> => [
    turn,
    ...order.filter(({ continues }) => continues === turn.id).flatMap(carriedOnBy),
  ];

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
    else if (ledger.turnsReachedBy(mark).length === 0 && ledger.writerKnowsItWaits(mark))
      notes.push({
        about: "TOLD",
        way: "its writer was told that it waits behind a failed turn",
        detail: `${mark} to ${thread}`,
      });
    else if (ledger.turnsReachedBy(mark).length === 0 && ledger.pointedTo(mark))
      notes.push({
        about: "TOLD",
        way: "an update says that the worker replied, and where",
        detail: `${mark} to ${thread}`,
      });
    else if (ledger.turnsReachedBy(mark).length === 0 && ledger.laterEndArrived(mark, thread))
      notes.push({
        about: "TOLD",
        way: "the worker went straight on, and its later end arrived",
        detail: `${mark} to ${thread}`,
      });
    else if (ledger.turnsReachedBy(mark).length === 0)
      found.push({ check: "NOT ARRIVED", way, detail: `${mark} to ${thread}` });
    else if (ledger.cameAgainAfterItsAnswer(mark))
      found.push({ check: "TWICE", way, detail: `${mark} to ${thread}` });
    else if (
      mark.startsWith("RE") &&
      ledger
        .turnsReachedBy(mark)
        .flatMap(carriedOnBy)
        .every(({ failed }) => failed)
    )
      found.push({
        check: "NOT ARRIVED",
        way: `${way}, only in a turn that failed${ledger.remindedLater(mark, thread) ? ", then a reminder without it" : ""}`,
        detail: `${mark} to ${thread}`,
      });
  }
  for (const [mark, { bot, message }] of ledger.toldBy)
    if (
      [...ledger.turnsReachedBy(message), ...ledger.turnsReachedBy(mark)]
        .flatMap(carriedOnBy)
        .every(({ failed }) => failed)
    )
      found.push({
        check: "NOT ARRIVED",
        way: "a worker's end, told only by its message in a turn that failed",
        detail: `${mark} after ${message} to ${bot}`,
      });
  for (const { mark, thread } of ledger.answersGivenTwice())
    found.push({ check: "TWICE", way: ledger.kindOfNews(mark), detail: `${mark} to ${thread}` });
  for (const detail of lateNews) found.push({ check: "LATE", way: "a worker's end", detail });
  for (const detail of unlistedJobs)
    found.push({ check: "NOT LISTED", way: "a job a Bot gave", detail });
  for (const detail of jobsStillListed)
    found.push({ check: "STILL LISTED", way: "a job that is over", detail });
  for (const detail of wronglyTold)
    found.push({ check: "WRONGLY TOLD", way: "whether an answer to an approval counts", detail });
  for (const detail of notStopped)
    found.push({ check: "NOT STOPPED", way: "a worker the owner stopped", detail });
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

  for (const [mark, thread] of ledger.ownerWrote) {
    const detail = `${mark} to ${thread}`;
    const reached = ledger.turnsReachedBy(mark).flatMap(carriedOnBy);
    if (ledger.cameAgainAfterItsAnswer(mark))
      found.push({ check: "TWICE", way: "owner's message in two turns", detail });
    if (reached.some(({ reply }) => reply !== undefined)) continue;
    const stoppedBy = reached.map((turn) => turn.stoppedBy).filter((by) => by !== undefined);
    if (stoppedBy.includes("owner")) continue;
    if (toSendAgain.has(mark) || (yield* saysNotAnsweredYet(thread, mark.replace("CA", "CQ")))) {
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
  for (const { bot, mark, worker } of ledger.unheardWorkers()) {
    const detail = `${mark} by ${worker} to ${bot}`;
    if (ledger.stoppedWorkers.has(worker))
      notes.push({ about: "TOLD", way: "the owner stopped the worker that asked", detail });
    else if (ledger.noAnswerWaits(worker, bot))
      notes.push({
        about: "TOLD",
        way: "that no answer came waits behind its failed turn",
        detail,
      });
    else if (ledger.lastToldNoAnswer(worker))
      notes.push({ about: "TOLD", way: "it had just heard that no answer came", detail });
    else found.push({ check: "UNHEARD", way: "a worker asked, heard no answer", detail });
  }

  yield* story.play(
    readsAbandonedSends(({ effect_type, last_error, thread_id }) => {
      const detail = `${thread_id}: ${withoutStack(last_error ?? "")}`;
      if (toldNotTaken.some((requestId) => detail.includes(`request ${requestId} `)))
        notes.push({ about: "TOLD", way: "the Bot heard that its answer was not taken", detail });
      else found.push({ check: "GAVE UP", way: effect_type, detail });
    }),
  );
  return { found, notes } satisfies Verdict;
});
