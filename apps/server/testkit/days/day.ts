import * as NodeOS from "node:os";

import { type RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { NukoLinkedBotReplyHolder } from "../../src/nuko/botChat/linkedReply.ts";
import * as OwnerChat from "../../src/nuko/regression/bot-messaging/ownerChat.testkit.ts";
import type { PendingCall } from "../story/Calls.ts";
import { STALLED, StepFailed } from "../story/Report.ts";
import { type LiveStory, Provider, type Steps, Story, Thread } from "../story/Story.ts";
import type { CommandBuilder } from "../story/ThreadCommands.ts";
import * as Approvals from "./approvals.ts";
import { type Failure, judge, type Note, type Verdict } from "./judge.ts";
import { makeLinkedMachine } from "./linkedMachine.ts";
import { isFromTheOwner, type Ledger, makeLedger, marksIn, marksOf, type Turn } from "./owed.ts";
import { type DayKind, type DayStep, type Dice, pick, type StepKind } from "./plan.ts";
import * as Server from "./server.ts";

export interface PlayedStep extends DayStep {
  readonly did: string;
}

export interface Day {
  readonly ledger: Ledger;
  readonly log: Array<string>;
  readonly refused: Array<string>;
  readonly steps: Array<PlayedStep>;
  readonly commands: Array<ThreadId>;
  readonly toSendAgain: Set<string>;
  readonly lostCards: Array<string>;
  readonly unlistedJobs: Array<string>;
  readonly jobsStillListed: Array<string>;
  readonly lateNews: Array<string>;
  readonly wronglyTold: Array<string>;
  readonly toldNotTaken: Array<string>;
  readonly notStopped: Array<string>;
}

export interface PlayedDay {
  readonly found: ReadonlyArray<Failure>;
  readonly notes: ReadonlyArray<Note>;
  readonly unplayed?: string;
  readonly turns: number;
  readonly owed: number;
  readonly refused: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<PlayedStep>;
  readonly log: ReadonlyArray<string>;
}

interface Job {
  readonly thread: ThreadId;
  readonly bot: ThreadId;
  readonly how: "launched" | "delegated";
}

interface LinkedJob {
  readonly thread: ThreadId;
  readonly bot: ThreadId;
  asks: string | undefined;
  lastEnd: string | undefined;
}

interface Approval {
  readonly mark: string;
  readonly requestId: string;
  readonly worker: ThreadId;
  readonly bot: ThreadId;
  open: boolean;
  agent: Approvals.AgentDoes | undefined;
  taken: boolean;
}

/** A Bot asked for one update when all of these jobs are done. */
interface SharedWait {
  readonly bot: ThreadId;
  readonly open: Set<ThreadId>;
  readonly held: Array<string>;
}

interface Work {
  readonly id: number;
  readonly turn: Turn;
  readonly listed: boolean;
}

const BOTS = [0, 1, 2].map((n) => Thread.ref(`bot-${n}`));
const CHIEF = BOTS[0]!;
const WORKER = Thread.ref("worker-0");
const isBot = (thread: string) => BOTS.some((bot) => bot === thread);
const launcherOfLinked = (worker: string): ThreadId | undefined => BOTS[Number(worker.slice(-1))];

const CHIEF_REVIEWS = ["answer", "answer", "pass it on", "leave it"];
const MOST_TURNS_AT_THE_END = 240;
const TOLD_BY_ITS_MESSAGE_MS = 31_000;
const LATE_MS = 5 * 60_000;
const HELD_AT_MOST_MS = 9 * 60_000;
const LINKED_STOP_PAUSE_MS = 90_000;
const toldAgainAfter = (tries: number) => Math.min(2 * 2 ** tries, 240) * 60_000;
const REJECTIONS = [
  "CommandRejected",
  "CommandPreviouslyRejected",
  "NewerMessage",
  "ProviderSelectionBusy",
  "SteerBlockedByQuestion",
  "SubagentThreadReadOnly",
  "ThreadMoved",
].map((type) => `Orchestrator${type}Error: `);
const COMPACTION = /^(compaction|owner's command)$/;
/** The server tries five times, a second apart, and waits 20 seconds for an agent that hangs. */
const ANSWER_WAITS = [
  ...Array.from({ length: 6 }, () => "1 second" as const),
  "20 seconds",
] as const;
/** At the day's end, workers that still wait for an approval wait this long for their Bot. */
const APPROVAL_WAITS = ["1 minute", "3 minutes", "3 minutes"] as const;
const QUIET_WAITS = ["2 seconds", "2 minutes", "15 minutes", "16 minutes"] as const;

const playsOut = (story: LiveStory, day: Day, steps: ReadonlyArray<DayStep>, days: DayKind) => {
  const { ledger, log, refused } = day;
  const hasJobs = days !== "normal" && days !== "stops";
  const { arrivals } = ledger;
  const working = new Map<string, Turn>();
  const cards = new Map<
    number,
    { readonly questionId: string; readonly bot: ThreadId; readonly review: string }
  >();
  const backgroundWork: Array<Work> = [];
  const heldQueues = new Set<ThreadId>();
  const jobs = new Map<string, Job>();
  const linkedJobs = new Map<string, LinkedJob>();
  const approvals = new Map<string, Approval>();
  /** Workers whose agent never got its answer, with the request if the server still waits for it. */
  const frozen = new Map<string, string | undefined>();
  const machine = makeLinkedMachine((worker) => answersLinked("a Bot", worker));
  const wroteIn = new Map<string, { readonly run: string; readonly at: number }>();
  const lastTook = new Map<
    string,
    { readonly run: string; readonly at: number; readonly mark: string }
  >();
  const looks: Array<number> = [];
  const failedTries = new Map<string, number>();
  const sharedWaits: Array<SharedWait> = [];
  const mayArriveFrom = new Map<string, number>();
  /** News of the other machine that the server has not read yet, and from when it would tell it. */
  const unreadLinkedNews = new Map<string, { readonly worker: string; readonly from: number }>();
  const linkedNewsReadAt = new Map<string, number>();
  const idleSince = new Map<string, number>();
  let received = 0;

  const note = (line: string) => void log.push(line);
  let choices: Array<string> = [];
  let choicesBefore: ReadonlyArray<string> | undefined;
  const choose = (fresh: string) => {
    const choice = choicesBefore === undefined ? fresh : (choicesBefore[choices.length] ?? "none");
    choices.push(choice);
    return choice;
  };
  const pickBot = (bots: ReadonlyArray<ThreadId>, die: number) => {
    const choice = choose(pick(bots, die) ?? "none");
    return bots.find((bot) => bot === choice);
  };
  const callsOf = () => story.pending().filter((call) => !call.checked);

  const unloads = Effect.suspend(() =>
    Effect.forEach(
      callsOf().filter((call) => call.op === "unloadThread"),
      ({ view }) =>
        story.play(
          Story.call(Provider.unloadThread, { threadId: view.threadId }),
          Story.succeed(Provider.unloadThread),
        ),
      { discard: true },
    ),
  );
  const play = (...played: ReadonlyArray<Steps>) =>
    Effect.forEach(
      played.flat(),
      (step) => Effect.andThen(story.play(step), step._tag === "Advance" ? unloads : Effect.void),
      { discard: true },
    );
  const accepted = (what: string, ...played: ReadonlyArray<Steps>) =>
    play(...played).pipe(
      Effect.as(true),
      Effect.catchCause((cause) => {
        const why = Cause.pretty(cause).split("\n")[0]!.slice(0, 200);
        if (![Server.REFUSED, ...REJECTIONS].some((no) => why.includes(no)))
          return Effect.failCause(cause);
        return Effect.sync(() => {
          refused.push(`${what}: ${why}`);
          note(`    refused: ${why}`);
          return false;
        });
      }),
    );

  const lateBy = (mark: string, thread: string, now: number) => {
    const from = mayArriveFrom.get(mark);
    if (from === undefined) return 0;
    const free = Math.max(from, idleSince.get(thread) ?? 0);
    const mayComeAt = [linkedNewsReadAt.get(mark) ?? -1, ...looks];
    return now - (mayComeAt.find((at) => at >= free) ?? now);
  };
  const needsApproval = (thread: string) =>
    [...approvals.values()].find(({ open, worker }) => open && worker === thread);
  /** An agent that waits for an approval or is frozen does nothing: it can only fail or be stopped. */
  const works = (thread: string) =>
    working.has(thread) && !frozen.has(thread) && needsApproval(thread) === undefined;

  const stopsWorking = (thread: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      working.delete(thread);
      idleSince.set(thread, now);
      frozen.delete(thread);
      const approval = needsApproval(thread);
      if (approval === undefined) return;
      approval.open = false;
      const { bot, mark } = approval;
      if (!ledger.turnsReachedBy(mark).every(({ failed }) => failed)) return;
      arrivals.delete(mark);
      if (!working.has(bot) && lateBy(mark, bot, now) > LATE_MS)
        day.lateNews.push(`${mark} to ${bot}, not there when its worker ended`);
    });

  const takesMessages = Effect.fnUntraced(function* (thread: string, text: string) {
    const now = yield* Clock.currentTimeMillis;
    for (const mark of marksIn(text)) {
      unreadLinkedNews.delete(mark);
      if (!mayArriveFrom.has(mark) || arrivals.get(mark) !== thread) continue;
      const waited = lateBy(mark, thread, now);
      mayArriveFrom.delete(mark);
      if (waited > LATE_MS)
        day.lateNews.push(`${mark} to ${thread}, ${Math.round(waited / 60_000)} minutes late`);
    }
    for (const mark of marksIn(text)) {
      const writer = ledger.writers.get(mark);
      const wrote = wroteIn.get(mark);
      if (writer === undefined || wrote === undefined) continue;
      if (wrote.at >= (lastTook.get(writer)?.at ?? 0)) lastTook.set(writer, { ...wrote, mark });
    }
  });

  const kindOf = Effect.fnUntraced(function* (
    turn: Turn,
    call: Extract<PendingCall, { op: "startTurn" | "compactThread" }>,
  ) {
    const { messages, runs } = yield* story.projection(call.view.threadId);
    const run = runs.find(({ id }) => id === call.view.runId);
    const message = messages.find(({ id }) => id === run?.userMessageId);
    const text = call.view.text;
    if (/background work was cancelled before it finished/.test(text))
      return "restart + stopped work";
    if (turn.continues !== undefined) return "restart";
    if (turn.remindedOf.length > 0 && turn.startedWith.length === 0) return "open work";
    if (message?.text.startsWith("[Pre-compaction memory flush")) return "memory flush";
    if (message?.text.trim() === "/compact")
      return message.createdBy === "user" ? "owner's command" : "compaction";
    return (
      ledger.newsKind(turn) ||
      (/not sent/.test(text)
        ? "note"
        : /may not have arrived/.test(text)
          ? "note: may not have arrived"
          : /have waited 30 minutes/.test(text)
            ? "updates that waited"
            : "other")
    );
  });

  const withLinkedMarks = Effect.fnUntraced(function* (
    call: Extract<PendingCall, { op: "startTurn" | "compactThread" | "steerTurn" }>,
  ) {
    const { text } = call.view;
    const namesOnlyTheWorker =
      (linkedJobs.size > 0 && text.includes("Linked worker")) ||
      (approvals.size > 0 && text.includes("waits for an approval"));
    if (!namesOnlyTheWorker) return text;
    const { runs } = yield* story.projection(call.view.threadId);
    const messageId =
      call.op === "steerTurn"
        ? call.view.messageId
        : runs.find(({ id }) => id === call.view.runId)?.userMessageId;
    const news = new Set<string>();
    if (messageId !== undefined) yield* play(Server.newsIn(messageId, (about) => news.add(about)));
    const needed = [...approvals.values()].filter(({ bot, requestId }) =>
      news.has(Approvals.newsOf(requestId, bot)),
    );
    return [
      ledger.withLinkedMarks(text, news),
      ...needed.map(({ mark }) => `Approval ${mark}X.`),
    ].join("\n");
  });

  const turnStarts = Effect.fnUntraced(function* (
    call: Extract<PendingCall, { op: "startTurn" | "compactThread" }>,
  ) {
    const { threadId, runId } = call.view;
    const text = yield* withLinkedMarks(call);
    const turn = ledger.starts(runId, threadId, text);
    received += 1;
    yield* takesMessages(threadId, text);
    turn.kind = yield* kindOf(turn, call);
    turn.askedToDealWithIt = /in one sentence with send_to_user what stopped/.test(text);
    working.set(threadId, turn);
    note(
      `    ${threadId} starts a turn (${turn.kind}) with ${turn.startedWith.join(" ") || `"${text.slice(0, 160)}"`}`,
    );
    yield* call.op === "startTurn"
      ? play(Story.turnStarts(threadId))
      : play(
          Story.call(Provider.compactThread, { threadId }),
          Story.succeed(Provider.compactThread),
          Story.emit(Provider.turnRunning(threadId)),
        );
  });

  const messageJoins = Effect.fnUntraced(function* (
    call: Extract<PendingCall, { op: "steerTurn" }>,
  ) {
    const { threadId } = call.view;
    const text = yield* withLinkedMarks(call);
    const turn = working.get(threadId);
    if (turn === undefined) {
      note(`    ${threadId}: the turn ended before it read ${marksIn(text).join(" ")}`);
      return yield* play(
        Story.call(Provider.steerTurn, { threadId }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      );
    }
    ledger.joins(turn, text);
    received += 1;
    yield* takesMessages(threadId, text);
    note(`    ${threadId} takes ${marksIn(text).join(" ") || "a message"} into its running turn`);
    return yield* play(
      Story.call(Provider.steerTurn, { threadId }),
      Story.succeed(Provider.steerTurn),
      Story.emit(
        Provider.steerUpdated(threadId, { status: "completed", messageId: call.view.messageId }),
      ),
    );
  });

  const frozenAgentDies = Effect.fnUntraced(function* (thread: string) {
    const requestId = frozen.get(thread);
    frozen.delete(thread);
    if (requestId === undefined) return;
    note(`    the frozen agent of ${thread} dies`);
    approvals.get(requestId)!.agent = "refuses it";
    yield* play(Approvals.agentRefuses(requestId));
  });

  const turnIsInterrupted = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* frozenAgentDies(threadId);
    if (!working.has(threadId)) {
      note(`    the stop reaches ${threadId} after its turn`);
      return yield* play(
        Story.call(Provider.interruptTurn, { threadId }),
        Story.succeed(Provider.interruptTurn),
      );
    }
    const unread = callsOf().flatMap((call) =>
      call.op === "steerTurn" && call.view.threadId === threadId ? [call.view.messageId] : [],
    );
    for (const messageId of unread)
      yield* play(
        Story.call(Provider.steerTurn, { threadId }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(threadId, { status: "pending", messageId })),
      );
    note(`    ${threadId} is interrupted${unread.length > 0 ? ", with a message unread" : ""}`);
    yield* play(
      Story.call(Provider.interruptTurn, { threadId }),
      Story.succeed(Provider.interruptTurn),
      ...unread.map((messageId) =>
        Story.emit(Provider.steerUpdated(threadId, { status: "cancelled", messageId })),
      ),
      Story.emit(Provider.turnInterrupted(threadId)),
    );
    yield* stopsWorking(threadId);
  });

  const agentHearsTheAnswer = Effect.fnUntraced(function* (requestId: string) {
    const approval = approvals.get(requestId)!;
    const does = approval.agent;
    const how = does === "takes it" ? "takes" : does === "freezes on it" ? "freezes on" : "refuses";
    if (does === "takes it later") approval.agent = "takes it";
    if (how === "freezes on") frozen.set(approval.worker, requestId);
    if (how === "takes") approval.taken = true;
    note(`    the agent of ${approval.worker} ${how} the answer to ${approval.mark}`);
    yield* play(...Approvals.agentAnswers(requestId, how));
  });

  const agentsAnswer = Effect.gen(function* () {
    for (let answered = 0; answered < 40; answered += 1) {
      const calls = callsOf();
      const call = calls.find(({ op }) => op === "interruptTurn") ?? calls[0];
      if (call === undefined) return;
      if (call.op === "startTurn" || call.op === "compactThread") yield* turnStarts(call);
      else if (call.op === "steerTurn") yield* messageJoins(call);
      else if (call.op === "interruptTurn") yield* turnIsInterrupted(call.view.threadId);
      else if (call.op === "unloadThread") yield* unloads;
      else if (call.op === "respondToRuntimeRequest")
        yield* agentHearsTheAnswer(call.view.requestId);
      else return yield* new StepFailed({ message: `unexpected provider call ${call.op}` });
    }
    return yield* new StepFailed({ message: "provider calls never stop" });
  });

  const lookAtCards = Effect.suspend(() =>
    cards.size === 0
      ? Effect.void
      : play(Server.withCards("the server looks at the cards", () => Effect.void)),
  );
  const answersLinked = (from: string, worker: string) => {
    const bot = linkedJobs.get(worker)?.bot ?? from;
    note(`    ${bot}'s answer goes to ${worker}`);
    ledger.workerHears(worker, bot);
  };
  const linksTheMachine = Effect.gen(function* () {
    const linked = yield* NukoLinkedBotReplyHolder;
    linked.environmentId = OwnerChat.home;
    linked.ownsLinkedWorker = (bot, _, worker) =>
      Effect.succeed((linkedJobs.get(worker)?.bot ?? launcherOfLinked(worker)) === bot);
    linked.send = ({ botThreadId, threadId }) =>
      Effect.sync(() => answersLinked(botThreadId, threadId));
  });
  const looksAtTheOtherMachine = Effect.fnUntraced(function* (start: number) {
    if (linkedJobs.size === 0) return;
    yield* play(machine.look, Server.updatesGoOut).pipe(Effect.ensuring(linksTheMachine));
    for (const [mark, { from, worker }] of unreadLinkedNews) {
      if (machine.readAt(worker) < from) continue;
      unreadLinkedNews.delete(mark);
      const readAt = Math.max(from, start);
      linkedNewsReadAt.set(mark, readAt);
      mayArriveFrom.set(mark, readAt);
    }
  });

  const timers = Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    looks.push(start);
    yield* play(
      ...Server.timersRun,
      ...(jobs.size === 0 ? [] : [Server.botsHearOfWorkers("stale"), Server.openWorkReminds]),
    );
    yield* looksAtTheOtherMachine(start);
    yield* lookAtCards;
  });

  const sendsMissingAnswers = Effect.fnUntraced(function* (turn: Turn) {
    const from = { at: "here", thread: ThreadId.make(turn.thread), bot: true } as const;
    for (const { thread, environmentId, toldAsItJoined } of turn.mustAnswerItself.splice(0)) {
      if (toldAsItJoined === true && forgetsToAnswer(thread)) {
        note(`${turn.thread} forgets to answer ${thread}`);
        continue;
      }
      const id = ledger.answersItself(turn, thread);
      const to = ThreadId.make(thread);
      const message = `Own answer AN${id}X.`;
      note(`${turn.thread} sends the missing answer itself to ${thread}: AN${id}`);
      if (environmentId !== undefined) ledger.workerHears(thread, turn.thread);
      else if (yield* accepted("own answer", ...Server.sends(from, to, message, "queue", false))) {
        if (!isBot(to)) ledger.workerHears(thread, turn.thread);
        arrivals.set(`AN${id}`, to);
      }
      yield* play(
        Story.emit(
          Provider.toolCompleted(from.thread, {
            toolName: "mcp__t3-code__t3_thread_send",
            input: {
              threadId: thread,
              ...(environmentId === undefined ? {} : { environmentId }),
              message,
              needsAnswer: false,
            },
            output: { threadId: thread, status: "running", delivery: "queued" },
          }),
        ),
      );
    }
  });

  const chiefReviews = Effect.fnUntraced(function* (turn: Turn) {
    for (const mark of new Set(marksOf(turn).filter((mark) => mark.startsWith("CW")))) {
      const id = Number(mark.slice(2));
      const { bot, questionId, review } = cards.get(id)!;
      if (review === "leave it") {
        note(`the chief leaves card CQ${id} alone`);
        continue;
      }
      yield* accepted(
        "chief",
        Server.withCards("the chief acts on a card", (chat, delivery) =>
          Effect.gen(function* () {
            const card = yield* chat.delivery.find(questionId);
            if (card?.status !== "open" || card.chiefReviewBotId === null) return;
            if (review === "pass it on") {
              note(`the chief passes card CQ${id} on to the owner`);
              yield* chat.escalateToOwner(questionId);
              return;
            }
            const { accepted } = yield* delivery.answerAsBot({
              threadId: bot,
              questionId,
              answer: { option: 0 },
              answeredBy: { botThreadId: CHIEF, name: "bot-0" },
            });
            if (!accepted) return;
            ledger.chiefAnswers(id, CHIEF);
            arrivals.set(`CC${id}`, bot);
            note(`the chief answers card CQ${id} of ${bot}`);
          }),
        ),
      );
    }
  });

  const ownerAnswersCards = Effect.fnUntraced(function* (
    choose: (open: ReadonlyArray<number>) => ReadonlyArray<number>,
  ) {
    let answered = 0;
    yield* accepted(
      "card answer",
      Server.withCards("the owner answers a card", (chat, delivery) =>
        Effect.gen(function* () {
          const open: Array<number> = [];
          for (const [id, { questionId }] of cards) {
            if (ledger.cards.get(id)?.answeredBy !== undefined) continue;
            const card = yield* chat.delivery.find(questionId);
            if (card?.status === "open" && card.chiefReviewBotId === null) open.push(id);
          }
          for (const id of choose(open)) {
            const { bot, questionId } = cards.get(id)!;
            ledger.ownerAnswers(id, bot);
            answered += 1;
            note(
              `the owner answers card CQ${id} of ${bot} (${working.has(bot) ? "while it works" : "idle"})`,
            );
            yield* delivery.answer({
              threadId: bot,
              questionId,
              answer: { option: 0 },
              client: "web",
            });
          }
        }),
      ),
    );
    return answered;
  });

  const compact = (bot: ThreadId) =>
    play(Server.compacts(bot, (kind) => note(`${bot}: the server starts a ${kind}`)));

  const letsGo = (wait: SharedWait, now: number, atOnce: boolean) => {
    if (!atOnce && wait.open.size > 0) return;
    for (const mark of wait.held.splice(0))
      if (mayArriveFrom.has(mark)) mayArriveFrom.set(mark, now);
  };

  const botHears = Effect.fnUntraced(function* (
    { id: run, ...turn }: Turn,
    reply: number,
    end: "completed" | "asks" | "failed" | "stopped",
  ) {
    const thread = ThreadId.make(turn.thread);
    const job = jobs.get(thread);
    if (job === undefined) return;
    const mark = `RE${reply}`;
    const now = yield* Clock.currentTimeMillis;
    const took = lastTook.get(thread);
    const justWrote = took?.run === run && now - took.at < TOLD_BY_ITS_MESSAGE_MS;
    const toldAlready = end === "completed" && job.how === "launched" && justWrote;
    if (toldAlready) ledger.toldBy.set(mark, { message: took!.mark, bot: job.bot });
    else {
      arrivals.set(mark, job.bot);
      mayArriveFrom.set(mark, now);
      if (end === "completed") ledger.quietEnds.add(mark);
    }
    if (end === "asks" && job.how === "launched")
      for (const wait of sharedWaits) if (wait.bot === job.bot) letsGo(wait, now, true);
    const wait = sharedWaits.find(({ open }) => open.has(thread));
    if (wait === undefined) return;
    wait.open.delete(thread);
    if (!toldAlready) {
      wait.held.push(mark);
      if (wait.open.size > 0) mayArriveFrom.set(mark, now + HELD_AT_MOST_MS);
    }
    letsGo(wait, now, end !== "completed");
  });

  const turnEnds = Effect.fnUntraced(function* (turn: Turn) {
    const thread = ThreadId.make(turn.thread);
    turn.ended = true;
    yield* sendsMissingAnswers(turn);
    if (thread === CHIEF) yield* chiefReviews(turn);
    yield* stopsWorking(thread);
    if (COMPACTION.test(turn.kind) && turn.joinedBy.length === 0) {
      note(`${thread} ends its compaction`);
      return yield* play(Story.emit(Provider.turnCompleted(thread)));
    }
    const reply = ledger.closes(turn);
    const text = `Closing words RE${reply}X.`;
    note(`${thread} ends its turn: "${text}"`);
    yield* botHears(turn, reply, "completed");
    const launchedBefore = listedWork(thread).some((work) => work.turn !== turn);
    if (launchedBefore) yield* listsBackgroundWork(thread, listedWork(thread));
    yield* play(...OwnerChat.answers(thread, text));
    if (jobs.size > 0 && jobs.get(thread)?.how !== "delegated")
      yield* play(Server.seesTurnEnd(thread));
    yield* agentsAnswer;
    if (turn.kind === "memory flush" && !working.has(thread)) yield* compact(thread);
  });

  const listsBackgroundWork = (bot: ThreadId, listed: ReadonlyArray<Work>) =>
    play(
      Story.emit(
        Provider.noWait(
          Provider.backgroundTasks(
            bot,
            listed.map(({ id, turn }) => ({
              taskId: `task-${id}`,
              kind: "command",
              description: `BG${id}X job`,
              awaited: true,
              runId: turn.id as RunId,
            })),
          ),
        ),
      ),
    );
  const listedWork = (bot: ThreadId) =>
    backgroundWork.filter(({ listed, turn }) => listed && turn.thread === bot);
  const backgroundWorkEnds = Effect.fnUntraced(function* (work: Work) {
    const bot = ThreadId.make(work.turn.thread);
    backgroundWork.splice(backgroundWork.indexOf(work), 1);
    if (work.listed) yield* listsBackgroundWork(bot, listedWork(bot));
    note(`background work of ${bot} reports: BG${work.id}`);
    arrivals.set(`BG${work.id}`, bot);
    yield* play(Server.backgroundWorkEnds(bot, work.turn.id as RunId, `BG${work.id}X finished`));
  });

  const serverRestarts = Effect.suspend(() => {
    note("the server restarts");
    backgroundWork.splice(0);
    return Effect.forEach([...working.keys()], stopsWorking).pipe(
      Effect.andThen(
        play(
          Story.reconcile("startup", { abortInFlightCalls: true }),
          Story.advance("5 seconds"),
          ...(jobs.size === 0 ? [] : [Server.botsHearOfWorkers("all")]),
        ),
      ),
    );
  });

  const ownerWrites = Effect.fnUntraced(function* (bot: ThreadId, how: "send" | "steer" | "queue") {
    const mark = `OW${ledger.nextId()}`;
    ledger.ownerWrote.set(mark, bot);
    const meets = {
      send: "idle",
      steer: "joins the running turn",
      queue: "waits behind the turn",
    }[how];
    note(`owner writes to ${bot} (${meets}): ${mark}`);
    const wrote = yield* accepted("owner", Story.when(Thread[how](bot, `Owner asks ${mark}X`)));
    if (!wrote) ledger.ownerWrote.delete(mark);
    return wrote;
  });

  const arrives = Effect.fnUntraced(function* (
    prefix: string,
    to: ThreadId,
    told: (mark: string) => string,
    step: (mark: string, id: number) => ReadonlyArray<Steps>,
  ) {
    const id = ledger.nextId();
    const mark = `${prefix}${id}`;
    note(told(mark));
    const arrived = yield* accepted(prefix, ...step(mark, id));
    if (arrived) arrivals.set(mark, to);
    return arrived;
  });

  const delegates = (turn: Turn, id: number): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `delegate DE${id}X`,
    threadId: ThreadId.make(turn.thread),
    build: Effect.fnUntraced(function* (ctx, parentThreadId) {
      const { runs } = yield* story.projection(parentThreadId);
      const run = runs.find((candidate) => candidate.id === turn.id);
      if (run === undefined || run.rootNodeId === null)
        return yield* new StepFailed({ message: `${turn.id} cannot delegate` });
      return {
        type: "delegated_task.request" as const,
        commandId: ctx.nextCommandId("delegate"),
        parentThreadId,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId,
        task: `Task DE${id}X`,
        modelSelection: ctx.defaultModel,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        completionWake: "always" as const,
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      };
    }),
    bindAlias: (stored) => {
      for (const { event } of stored) {
        if (event.type !== "subagent.updated" || event.payload.childThreadId === null) continue;
        ledger.delegates(turn, event.payload.childThreadId);
        if (hasJobs)
          jobs.set(event.payload.childThreadId, {
            thread: event.payload.childThreadId,
            bot: ThreadId.make(turn.thread),
            how: "delegated",
          });
        return { alias: Thread.ref(`child-${id}`), threadId: event.payload.childThreadId };
      }
      return undefined;
    },
  });

  const unlisted = (job: string, thread: ThreadId) =>
    void day.unlistedJobs.push(`${job} of ${thread}`);
  const forgetsToAnswer = (thread: string) =>
    jobs.has(thread) && Number(thread.slice(-1)) % 2 === 0;
  const pickJob = (fits: (job: Job) => boolean, die: number) => {
    const fitting = [...jobs.values()].filter(fits);
    const choice = choose(pick(fitting, die)?.thread ?? "none");
    return fitting.find(({ thread }) => thread === choice);
  };
  const jobWrites = Effect.fnUntraced(function* (
    { bot, thread }: Pick<Job, "bot" | "thread">,
    asks: boolean,
    mode: "steer" | "queue",
  ) {
    const mark = `WK${ledger.nextId()}`;
    const text = `Report ${mark}X: ${asks ? "which branch do you want?" : "part one is done."}`;
    note(`${thread} writes to its Bot ${bot}: ${mark}${asks ? "?" : ""}`);
    const sender: Server.Sender = linkedJobs.has(thread)
      ? { at: "linked machine", thread }
      : { at: "here", thread, bot: false };
    const needsAnswer = asks ? true : undefined;
    const writes = (how: "steer" | "queue" | "auto") =>
      accepted("worker writes", ...Server.sends(sender, bot, text, how, needsAnswer));
    const run = linkedJobs.has(thread) ? machine.lastRun(thread).id : working.get(thread)?.id;
    if (run !== undefined) wroteIn.set(mark, { run, at: yield* Clock.currentTimeMillis });
    if (!((yield* writes(mode)) || (mode === "steer" && (yield* writes("auto"))))) return;
    arrivals.set(mark, bot);
    ledger.writers.set(mark, thread);
    if (asks) ledger.workerAsks(mark, thread, bot);
  });

  const hires = Effect.fnUntraced(function* (bot: ThreadId) {
    const id = ledger.nextId();
    const thread = ThreadId.make(`thread:hired-${id}`);
    note(`${bot} launches worker ${thread}`);
    const launched = yield* accepted("launch", ...Server.launchesWorker(bot, thread, id));
    if (!launched) return;
    jobs.set(thread, { thread, bot, how: "launched" });
    yield* play(
      Server.jobGoesOnTheList(bot, thread, `Job ${id},`, () => unlisted(`Job ${id}`, thread)),
    );
    yield* agentsAnswer;
  });

  const workerFails = Effect.fnUntraced(function* (turn: Turn) {
    const thread = ThreadId.make(turn.thread);
    if (frozen.has(thread)) {
      yield* frozenAgentDies(thread);
      yield* agentsAnswer;
      if (!working.has(thread)) return;
    }
    if (!turn.ended) {
      const reply = ledger.closes(turn);
      const text = `Closing words RE${reply}X.`;
      turn.ended = true;
      note(`${thread} fails: "${text}"`);
      yield* botHears(turn, reply, "failed");
      yield* play(Story.emit(Provider.assistantMessage(thread, text)));
    }
    yield* stopsWorking(thread);
    yield* play(Story.emit(Provider.turnFailed(thread, { message: "the provider broke" })));
    yield* agentsAnswer;
    if (jobs.get(thread)?.how === "launched") yield* play(Server.seesTurnEnd(thread));
  });

  const linkedWorks = ({ thread }: LinkedJob) => machine.lastRun(thread).status === "running";
  const pickLinked = (fits: (job: LinkedJob) => boolean, die: number) => {
    const fitting = [...linkedJobs.values()].filter(fits);
    const choice = choose(pick(fitting, die)?.thread ?? "none");
    return fitting.find(({ thread }) => thread === choice);
  };
  /** The server tells nothing of an end it had not read when the worker went on. */
  const linkedGoesOn = Effect.fnUntraced(function* ({ lastEnd, thread }: LinkedJob) {
    if (lastEnd !== undefined && unreadLinkedNews.delete(lastEnd)) arrivals.delete(lastEnd);
    return machine.starts(thread, yield* Clock.currentTimeMillis);
  });
  const linkedStarts = Effect.fnUntraced(function* (
    thread: ThreadId,
    turn: Turn,
    title: string,
    kind: "assignment" | "followUp",
  ) {
    const job = linkedJobs.get(thread)!;
    const { bot } = job;
    const runId = yield* linkedGoesOn(job);
    yield* play(
      machine.jobIsSaved(
        { bot, worker: thread, runId, title, givenIn: turn.id as RunId, kind },
        () => unlisted(title, thread),
      ),
    ).pipe(Effect.ensuring(linksTheMachine));
  });
  const linkedEnds = Effect.fnUntraced(function* (job: LinkedJob, how: string) {
    const now = yield* Clock.currentTimeMillis;
    const mark = ledger.linkedEnds(job.thread, how, (question) =>
      how === "asks" ? `input:question:${question}` : `run:${machine.lastRun(job.thread).id}`,
    );
    if (job.asks !== undefined && unreadLinkedNews.delete(job.asks)) {
      note(`    nobody here could read its question ${job.asks} in time`);
      arrivals.delete(job.asks);
    }
    note(`${job.thread} ${how === "asks" ? "asks" : `is ${how}`}: ${mark}`);
    const took = lastTook.get(job.thread);
    const toldAlready =
      how === "completed" &&
      took?.run === machine.lastRun(job.thread).id &&
      now - took.at < TOLD_BY_ITS_MESSAGE_MS;
    job.asks = how === "asks" ? mark : undefined;
    if (how === "asks") machine.asks(job.thread, `question:${mark}`);
    else machine.ends(job.thread, how as "completed" | "failed" | "interrupted", now);
    job.lastEnd = how === "completed" || how === "interrupted" ? mark : undefined;
    if (toldAlready) return void ledger.toldBy.set(mark, { message: took!.mark, bot: job.bot });
    arrivals.set(mark, job.bot);
    const from = now + (how === "interrupted" ? LINKED_STOP_PAUSE_MS : 0);
    unreadLinkedNews.set(mark, { worker: job.thread, from });
  });

  const workingBots = () => BOTS.filter((bot) => working.has(bot));
  const actingBots = () => workingBots().filter((bot) => !COMPACTION.test(working.get(bot)!.kind));
  const idleBots = () => BOTS.filter((bot) => !working.has(bot));
  const turnOf = (thread: ThreadId | undefined) =>
    thread === undefined ? undefined : working.get(thread);

  const happens: Record<
    StepKind,
    (...dice: Dice) => Effect.Effect<unknown, StepFailed, Scope.Scope>
  > = {
    owner: (who, how) => {
      const bot = pickBot(BOTS, who)!;
      return ownerWrites(bot, !working.has(bot) ? "send" : how < 0.7 ? "steer" : "queue");
    },
    routine: (who) => {
      const bot = pickBot(BOTS, who)!;
      return arrives(
        "RT",
        bot,
        (mark) => `routine on ${bot}: ${mark}`,
        (mark, id) => [
          Story.when(
            Thread[working.has(bot) ? "queue" : "send"](bot, `Routine ${mark}X`, {
              createdBy: "agent",
              creationSource: "server",
              scheduledTaskId: ScheduledTaskId.make(`scheduled-task:${id}`),
            }),
          ),
        ],
      );
    },
    ask: (who, whom, when) =>
      Effect.gen(function* () {
        const from = pickBot(actingBots(), who);
        const turn = turnOf(from);
        if (from === undefined || turn === undefined) return;
        const to = pickBot(
          BOTS.filter((bot) => bot !== from),
          whom,
        )!;
        const mark = `QU${ledger.asks(turn, to)}`;
        const mode = when < 0.5 ? OwnerChat.SEND_NOW : OwnerChat.QUEUE;
        note(`${from} asks ${to} (${when < 0.5 ? "send now" : "queue"}): ${mark}`);
        if (yield* accepted("ask", ...OwnerChat.messagesBot(from, to, `Question ${mark}X?`, mode)))
          arrivals.set(mark, to);
        ledger.writers.set(mark, from);
      }),
    finish: (who) => {
      const turn = turnOf(pickBot(workingBots(), who));
      return turn === undefined ? Effect.void : turnEnds(turn);
    },
    delegate: (who) => {
      const turn = turnOf(pickBot(actingBots(), who));
      if (turn === undefined) return Effect.void;
      const id = ledger.nextId();
      note(`${turn.thread} delegates DE${id}`);
      return Effect.gen(function* () {
        if (!(yield* accepted("delegate", Story.when(delegates(turn, id))))) return;
        const child = [...jobs.values()].at(-1);
        if (hasJobs && child !== undefined)
          yield* play(
            Server.jobGoesOnTheList(child.bot, child.thread, `DE${id}X`, () =>
              unlisted(`DE${id}`, child.thread),
            ),
          );
      });
    },
    bgLaunch: (who, listedDie) => {
      const bot = pickBot(actingBots(), who);
      const turn = turnOf(bot);
      if (bot === undefined || turn === undefined) return Effect.void;
      const listed = listedDie < 0.5;
      const id = ledger.launches(turn);
      backgroundWork.push({ id, turn, listed });
      note(`${bot} starts background work BG${id}${listed ? " (listed)" : ""}`);
      return listed ? listsBackgroundWork(bot, listedWork(bot)) : Effect.void;
    },
    bgReport: (which) => {
      const work = pick(
        backgroundWork.filter(({ turn }) => !working.has(turn.thread)),
        which,
      );
      return work === undefined ? Effect.void : backgroundWorkEnds(work);
    },
    childFinish: (which) => {
      const turn = pick(
        [...ledger.tasks.keys(), WORKER].filter((thread) => working.has(thread)),
        which,
      );
      return turn === undefined ? Effect.void : turnEnds(working.get(turn)!);
    },
    watch: (who) => {
      const bot = pickBot(BOTS, who)!;
      return arrives(
        "WA",
        bot,
        (mark) => `watch update for ${bot}: ${mark}`,
        (mark) => [OwnerChat.linkedTurnEnds(bot, `${mark}X`, Thread.ref("linked-worker"))],
      );
    },
    restart: () => (working.size === 0 ? Effect.void : serverRestarts),
    advance: () => {
      note("a minute passes");
      return Effect.andThen(play(Story.advance("1 minute")), timers);
    },
    cardAsk: (who, whom) =>
      Effect.gen(function* () {
        const bot = pickBot(actingBots(), who);
        const turn = turnOf(bot);
        if (bot === undefined || turn === undefined) return;
        const id = ledger.nextId();
        const toChief = bot !== CHIEF && whom < 0.6;
        const review = choose(CHIEF_REVIEWS[id % 4]!);
        note(`${bot} posts card CQ${id}${toChief ? ", to the chief first" : ""}`);
        yield* accepted(
          "card",
          Server.withCards("a Bot posts a card", (chat) =>
            chat
              .ask({
                botThreadId: bot,
                question: `Card CQ${id}X: go ahead?`,
                options: [{ label: "Yes" }, { label: "No" }],
                runId: turn.id,
                ...(toChief ? { chiefReviewBotId: CHIEF } : {}),
              })
              .pipe(
                Effect.map(({ questionId }) => {
                  cards.set(id, { questionId, bot, review });
                  ledger.cards.set(id, { askedIn: turn.id });
                  if (toChief) arrivals.set(`CW${id}`, CHIEF);
                }),
              ),
          ),
        );
      }),
    cardAnswer: (which) =>
      ownerAnswersCards((open) => {
        const chosen = pick(open, which);
        return chosen === undefined ? [] : [chosen];
      }),
    workerWrite: (who, whose, how) =>
      Effect.gen(function* () {
        const bot = pickBot(BOTS, who)!;
        const here = working.has(WORKER) && how > 0.6;
        const worker = here ? WORKER : ThreadId.make(`mcp:launch:${Math.floor(whose * 4)}`);
        const sender: Server.Sender = here
          ? { at: "here", thread: worker, bot: false }
          : { at: "linked machine", thread: worker };
        const asks = (whose * 40) % 1 < 0.4;
        const mode = how % 0.5 < 0.25 ? "steer" : "queue";
        const mark = `WK${ledger.nextId()}`;
        const text = `Report ${mark}X: ${asks ? "which branch do you want?" : "part one is done."}`;
        note(`${worker} writes to ${bot} (${mode}): ${mark}${asks ? "?" : ""}`);
        const needsAnswer = asks ? true : undefined;
        const writes = (how: "steer" | "queue" | "auto") =>
          accepted("worker writes", ...Server.sends(sender, bot, text, how, needsAnswer));
        const sent = (yield* writes(mode)) || (mode === "steer" && (yield* writes("auto")));
        if (!sent) return;
        arrivals.set(mark, bot);
        const launchedBy = here ? BOTS[1] : launcherOfLinked(worker);
        if (asks && launchedBy !== bot) ledger.workerAsks(mark, worker, bot);
      }),
    workerTask: (who) => {
      const bot = pickBot(actingBots(), who);
      if (bot === undefined) return Effect.void;
      return arrives(
        "TK",
        WORKER,
        (mark) => `${bot} gives the worker here a task: ${mark}`,
        (mark) =>
          Server.sends(
            { at: "here", thread: bot, bot: true },
            WORKER,
            `Task ${mark}X, please.`,
            "queue",
          ),
      );
    },
    compact: (who) => {
      const bot = pickBot(idleBots(), who);
      return bot === undefined ? Effect.void : compact(bot);
    },
    command: (who) =>
      Effect.gen(function* () {
        const bot = pickBot(
          BOTS.filter((bot) =>
            ledger.order.some(({ reply, thread }) => thread === bot && reply !== undefined),
          ),
          who,
        );
        if (bot === undefined) return;
        note(`the owner types /compact to ${bot}`);
        const how = working.has(bot) ? "queue" : "send";
        if (yield* accepted("command", Story.when(Thread[how](bot, "/compact"))))
          day.commands.push(bot);
      }),
    routineUpdate: (who) => {
      const bot = pickBot(BOTS, who)!;
      return arrives(
        "RU",
        bot,
        (mark) => `routine update for ${bot}: ${mark}`,
        (mark) => [Server.routineReports(bot, mark)],
      );
    },
    checkBack: (who, when) => {
      const bot = pickBot(BOTS, who)!;
      return arrives(
        "CB",
        bot,
        (mark) => `${bot} sets a check-back: ${mark}`,
        (mark) => [Server.setsCheckBack(bot, `${mark}X look again`, when < 0.5 ? "1m" : "3m")],
      );
    },
    burst: (who, howMany) =>
      Effect.gen(function* () {
        const bot = pickBot(BOTS, who)!;
        const marks = Array.from({ length: howMany < 0.5 ? 2 : 3 }, () => `BU${ledger.nextId()}`);
        note(`${marks.length} updates for ${bot} at once: ${marks.join(" ")}`);
        if (yield* accepted("burst", ...Server.updatesArriveTogether(bot, marks)))
          for (const mark of marks) arrivals.set(mark, bot);
        yield* timers;
      }),
    pullRequest: (who) => {
      const bot = pickBot(BOTS, who)!;
      return arrives(
        "PR",
        bot,
        (mark) => `pull request update for ${bot}: ${mark}`,
        (_, id) => [Server.checksPassOn(bot, id)],
      );
    },
    ownerStop: (who) => {
      const bot = pickBot(workingBots(), who);
      const turn = turnOf(bot);
      if (bot === undefined || turn === undefined) return Effect.void;
      turn.stoppedBy = "owner";
      heldQueues.add(bot);
      note(`the owner stops ${bot}`);
      return accepted("stop", Story.when(Thread.stop(bot)));
    },
    botStop: (who, whose) =>
      Effect.gen(function* () {
        const bot = pickBot(workingBots(), who);
        const turn = turnOf(bot);
        const by = pickBot(
          actingBots().filter((other) => other !== bot),
          whose,
        );
        if (bot === undefined || turn === undefined || by === undefined) return;
        turn.stoppedBy = by;
        heldQueues.add(bot);
        yield* ownerWrites(bot, "steer");
        note(`${by} stops ${bot} before it reads that`);
        yield* accepted("a Bot stops", Server.stops(by, bot));
      }),
    hire: (who) => {
      const bot = pickBot(actingBots(), who);
      return bot === undefined ? Effect.void : hires(bot);
    },
    waitForAll: (who) =>
      Effect.gen(function* () {
        const jobsOf = (bot: ThreadId) =>
          [...jobs.values()].filter(
            (job) =>
              job.bot === bot &&
              job.how === "launched" &&
              working.has(job.thread) &&
              !sharedWaits.some(({ held }) =>
                held.some((mark) => ledger.writerOfResult(mark) === job.thread),
              ),
          );
        const bot = pickBot(actingBots(), who);
        if (bot === undefined) return;
        while (jobsOf(bot).length < 2) yield* hires(bot);
        const workers = jobsOf(bot)
          .slice(-2)
          .map(({ thread }) => thread);
        note(`${bot} wants one update when ${workers.join(" and ")} are done`);
        yield* play(Server.waitsForAll(bot, workers));
        const now = yield* Clock.currentTimeMillis;
        for (const wait of sharedWaits) {
          if (wait.bot !== bot) continue;
          for (const worker of workers) wait.open.delete(worker);
          letsGo(wait, now, false);
        }
        sharedWaits.push({ bot, open: new Set(workers), held: [] });
      }),
    approvalNeeded: (which) =>
      Effect.gen(function* () {
        const job = pickJob(({ how, thread }) => how === "launched" && works(thread), which);
        if (job === undefined) return;
        const mark = `AP${ledger.nextId()}`;
        const requestId = `approval-${mark}`;
        const { bot, thread: worker } = job;
        note(`${worker} needs an approval: ${mark}`);
        const approval = {
          mark,
          requestId,
          worker,
          bot,
          open: true,
          agent: undefined,
          taken: false,
        };
        approvals.set(requestId, approval);
        arrivals.set(mark, bot);
        mayArriveFrom.set(mark, yield* Clock.currentTimeMillis);
        yield* play(...Approvals.workerNeeds(worker, requestId));
        yield* agentsAnswer;
      }),
    approvalAnswer: (which, how) =>
      Effect.gen(function* () {
        const fitting = [...approvals.values()].filter(
          ({ bot, mark, open }) =>
            open && actingBots().includes(bot) && ledger.turnsReachedBy(mark).length > 0,
        );
        const choice = choose(pick(fitting, which)?.requestId ?? "none");
        const approval = fitting.find(({ requestId }) => requestId === choice);
        if (approval === undefined) return;
        const { bot, mark, requestId, worker } = approval;
        const agent = Approvals.AGENTS[Math.floor(how * Approvals.AGENTS.length)]!;
        approval.agent = agent;
        note(`${bot} answers ${mark} of ${worker}, whose agent ${agent}`);
        const { declines, hears } = Approvals.botDeclines(
          bot,
          worker,
          requestId,
          () => approval.taken,
        );
        yield* play(declines);
        for (const wait of ANSWER_WAITS) {
          yield* agentsAnswer;
          yield* play(Story.advance(wait));
        }
        approval.open = false;
        yield* play(
          hears(({ counts, taken, why }) => {
            note(`    ${bot} hears that it ${counts ? "counts" : `does not count: ${why}`}`);
            if (!counts) day.toldNotTaken.push(requestId);
            if (counts !== taken)
              day.wronglyTold.push(
                `${bot} heard that ${mark} ${counts ? "counts" : "does not count"}, but the agent of ${worker} ${taken ? "had taken it" : `had not taken it (it ${agent})`}`,
              );
          }),
        );
        if (!approval.taken) frozen.set(worker, frozen.get(worker));
      }),
    linkedHire: (who) =>
      Effect.gen(function* () {
        const bot = pickBot(actingBots(), who);
        const turn = turnOf(bot);
        if (bot === undefined || turn === undefined) return;
        if (machine.isAway()) return note(`${bot} cannot reach the other machine`);
        const id = ledger.nextId();
        const thread = ThreadId.make(`mcp:linked:${id}`);
        note(`${bot} launches worker ${thread} on the other machine`);
        linkedJobs.set(thread, { thread, bot, asks: undefined, lastEnd: undefined });
        yield* linkedStarts(thread, turn, `Job ${id}`, "assignment");
      }),
    linkedAgain: (which, how) =>
      Effect.gen(function* () {
        const job = pickLinked((one) => !linkedWorks(one) && actingBots().includes(one.bot), which);
        const turn = turnOf(job?.bot);
        if (job === undefined || turn === undefined) return;
        if (how < 0.6) {
          if (machine.isAway()) return note(`${job.bot} cannot reach the other machine`);
          const id = ledger.nextId();
          note(`${job.bot} gives ${job.thread} another job: ${id}`);
          return yield* linkedStarts(job.thread, turn, `Job ${id}`, "followUp");
        }
        note(`${job.thread} goes on by itself`);
        yield* linkedGoesOn(job);
      }),
    linkedEnds: (which, how, before) =>
      Effect.gen(function* () {
        const job = pickLinked(linkedWorks, which);
        if (job === undefined) return;
        if (before < 0.3 && !machine.isAway()) {
          yield* jobWrites(job, false, "steer");
          yield* agentsAnswer;
        }
        yield* linkedEnds(
          job,
          choose(
            how < 0.4
              ? "completed"
              : how < 0.6 && job.asks === undefined
                ? "asks"
                : how < 0.8
                  ? "failed"
                  : "interrupted",
          ),
        );
        yield* timers;
      }),
    linkedAway: (how) => {
      const away = machine.isAway() ? undefined : how < 0.5 ? "asleep" : "forgotten";
      note(
        away === undefined
          ? "the other machine is back"
          : `the other machine ${away === "asleep" ? "falls asleep" : "loses its link"}`,
      );
      machine.goesAway(away);
      return Effect.void;
    },
    jobTells: (which, asks, how) => {
      const job = pickJob((one) => one.how === "launched" && works(one.thread), which);
      return job === undefined
        ? Effect.void
        : jobWrites(job, asks < 0.5, how < 0.6 ? "steer" : "queue");
    },
    jobEnds: (which, how, before) =>
      Effect.gen(function* () {
        const job = pickJob(
          ({ thread }) => working.has(thread) && !working.get(thread)!.ended,
          which,
        );
        const turn = turnOf(job?.thread);
        if (job === undefined || turn === undefined) return;
        const canOnlyFail = !works(job.thread);
        if (job.how === "launched" && before < 0.35 && !canOnlyFail) {
          yield* jobWrites(job, false, "steer");
          yield* agentsAnswer;
        }
        const chosen = choose(
          how < 0.45 && !canOnlyFail
            ? "completes"
            : how < 0.6 && !canOnlyFail
              ? "asks"
              : how < 0.8
                ? "fails"
                : "is stopped",
        );
        const end = canOnlyFail && chosen !== "is stopped" ? "fails" : chosen;
        if (end === "completes") return yield* turnEnds(turn);
        if (end === "fails") return yield* workerFails(turn);
        const reply = ledger.closes(turn);
        const text = `Closing words RE${reply}X${end === "asks" ? ", which one?" : "."}`;
        turn.ended = true;
        note(`${job.thread} ${end}: "${text}"`);
        yield* botHears(turn, reply, end === "asks" ? "asks" : "stopped");
        if (end === "asks") {
          yield* stopsWorking(job.thread);
          yield* play(...OwnerChat.answers(job.thread, text));
        } else {
          yield* play(Story.emit(Provider.assistantMessage(job.thread, text)));
          heldQueues.add(job.thread);
          ledger.stoppedWorkers.add(job.thread);
          yield* accepted("the owner stops a worker", Story.when(Thread.stop(job.thread)));
          yield* agentsAnswer;
          if (working.get(job.thread) === turn) {
            yield* play(Story.advance("30 seconds"));
            yield* agentsAnswer;
            if (working.get(job.thread) === turn) day.notStopped.push(job.thread);
          }
        }
        yield* agentsAnswer;
        if (job.how === "launched") yield* play(Server.seesTurnEnd(job.thread));
      }),
    jobAgain: (which) =>
      Effect.gen(function* () {
        const job = pickJob(
          (one) =>
            !working.has(one.thread) &&
            !heldQueues.has(one.thread) &&
            actingBots().includes(one.bot),
          which,
        );
        const turn = turnOf(job?.bot);
        if (job === undefined || turn === undefined) return;
        if (job.how === "delegated") ledger.delegates(turn, job.thread);
        let mark = "";
        const given = yield* arrives(
          "TK",
          job.thread,
          (given) => {
            mark = given;
            return `${job.bot} gives ${job.thread} another job: ${mark}`;
          },
          (mark) => [
            Story.when(
              Thread.send(job.thread, `Task ${mark}X, please.`, {
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: job.bot,
              }),
            ),
          ],
        );
        if (given)
          yield* play(
            Server.jobGoesOnTheList(job.bot, job.thread, `${mark}X`, () =>
              unlisted(mark, job.thread),
            ),
          );
      }),
    turnFails: (who) =>
      Effect.gen(function* () {
        const bot = pickBot(
          actingBots().filter((one) => {
            const marks = marksOf(working.get(one)!);
            return marks.some((mark) => /^(RE|QU|WK|AP)/.test(mark)) && !marks.some(isFromTheOwner);
          }),
          who,
        );
        const turn = turnOf(bot);
        if (bot === undefined || turn === undefined) return;
        turn.failed = true;
        const now = yield* Clock.currentTimeMillis;
        for (const mark of marksOf(turn)) {
          if (!/^(RE|AP)/.test(mark) || arrivals.get(mark) !== bot) continue;
          const tries = failedTries.get(mark) ?? 0;
          failedTries.set(mark, tries + 1);
          mayArriveFrom.set(mark, now + toldAgainAfter(tries));
        }
        note(`the turn of ${bot} fails`);
        yield* stopsWorking(bot);
        yield* play(Story.emit(Provider.turnFailed(bot, { message: "the provider broke" })));
        if (jobs.size > 0) yield* play(Server.seesTurnEnd(bot));
      }),
    slowStart: (who, which) =>
      Effect.gen(function* () {
        const bot = pickBot(
          idleBots().filter((one) =>
            [...jobs.values()].some((job) => job.bot === one && works(job.thread)),
          ),
          who,
        );
        if (bot === undefined) return;
        const job = pickJob((one) => one.bot === bot && works(one.thread), which);
        if (job === undefined || !(yield* ownerWrites(bot, "send"))) return;
        const start = callsOf().find(
          (call) => call.op === "startTurn" && call.view.threadId === bot,
        );
        if (start?.op !== "startTurn") return;
        note(`${bot} takes long to start that turn`);
        yield* play(Story.call(Provider.startTurn, { threadId: bot }));
        const turn = ledger.starts(start.view.runId, bot, yield* withLinkedMarks(start));
        turn.kind = yield* kindOf(turn, start);
        received += 1;
        const its = working.get(job.thread)!;
        const reply = ledger.closes(its);
        const text = `Closing words RE${reply}X.`;
        note(`${job.thread} ends its turn meanwhile: "${text}"`);
        yield* botHears(its, reply, "completed");
        yield* stopsWorking(job.thread);
        yield* play(...OwnerChat.answers(job.thread, text));
        if (job.how === "launched") yield* play(Server.seesTurnEnd(job.thread));
        yield* play(Story.advance("10 seconds"));
        working.set(bot, turn);
        yield* play(
          Story.succeed(Provider.startTurn),
          Story.emit(Provider.turnRunning(bot)),
          Story.advance("1 second"),
        );
      }),
    bgReportBusy: (which, then) =>
      Effect.gen(function* () {
        const busy = backgroundWork.filter(
          ({ turn }) => working.has(turn.thread) && working.get(turn.thread) !== turn,
        );
        const work = pick(busy, which);
        if (work === undefined) return;
        yield* backgroundWorkEnds(work);
        if (then < 0.5) yield* serverRestarts;
      }),
    openRestart: (who) =>
      Effect.gen(function* () {
        const bot = pickBot(idleBots(), who);
        if (bot === undefined) return;
        if (!(yield* ownerWrites(bot, "send"))) return;
        for (const { op, view } of callsOf())
          yield* play(Story.call(Provider[op], { threadId: view.threadId }));
        yield* serverRestarts;
      }),
  };

  const cardsAtTheEnd = Server.withCards("what became of the cards", (chat) =>
    Effect.gen(function* () {
      for (const [id, { questionId }] of cards) {
        const answeredBy = ledger.cards.get(id)?.answeredBy;
        const card = yield* chat.delivery.find(questionId);
        if (answeredBy !== undefined && card?.delivery === "failed")
          day.toSendAgain.add(`${answeredBy}${id}`);
        if (card === null) day.lostCards.push(`CQ${id}: the card is gone`);
        else if (answeredBy === undefined)
          day.lostCards.push(`CQ${id}: nobody could answer it (${card.status})`);
      }
    }),
  );

  const dayEnds = Effect.gen(function* () {
    note("the day ends; everything open is finished");
    machine.goesAway(undefined);
    if (linkedJobs.size > 0) yield* timers;
    for (const job of linkedJobs.values())
      if (linkedWorks(job)) yield* linkedEnds(job, "completed");
    yield* play(Story.advance("1 second"));
    for (const bot of heldQueues)
      yield* accepted("the owner lets the queue go on", Story.when(Thread.resumeQueue(bot)));
    let quiet = 0;
    let receivedBefore = -1;
    let waitedForApprovals = false;
    for (let round = 0; round < MOST_TURNS_AT_THE_END; round += 1) {
      const wait = QUIET_WAITS[quiet];
      if (wait === undefined) return true;
      yield* agentsAnswer;
      const turns = [...working.values()];
      const others = turns.filter(({ thread }) => needsApproval(thread) === undefined);
      if (others.length === 0 && turns.length > 0 && !waitedForApprovals) {
        waitedForApprovals = true;
        for (const wait of APPROVAL_WAITS) {
          yield* play(Story.advance(wait));
          yield* timers;
          yield* agentsAnswer;
        }
        continue;
      }
      const turn = others.find(({ thread }) => !isBot(thread)) ?? others[0] ?? turns[0];
      const work = backgroundWork[0];
      if (turn !== undefined) {
        yield* jobs.has(turn.thread) && !works(turn.thread) ? workerFails(turn) : turnEnds(turn);
        quiet = 0;
      } else if (work !== undefined) {
        yield* backgroundWorkEnds(work);
        quiet = 0;
      } else if (quiet === 1 && (yield* ownerAnswersCards((open) => open.slice(0, 1))) > 0) {
        quiet = 0;
      } else {
        yield* play(Story.advance(wait));
        yield* timers;
        yield* agentsAnswer;
        quiet = received === receivedBefore ? quiet + 1 : 0;
        receivedBefore = received;
      }
    }
    return false;
  });

  return Effect.gen(function* () {
    yield* linksTheMachine;
    for (const { kind, dice, choices: before } of steps) {
      const logged = log.length;
      choices = [];
      choicesBefore = before;
      yield* play(Story.advance("1 second"));
      yield* agentsAnswer;
      const step = day.steps.push({ kind, dice, choices, did: kind }) - 1;
      yield* happens[kind](...dice).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const did = log[logged] ?? `${kind}: nothing to do`;
            day.steps[step] = { ...day.steps[step]!, did };
          }),
        ),
      );
      yield* agentsAnswer;
      yield* lookAtCards;
      yield* agentsAnswer;
    }
    if (!(yield* dayEnds)) {
      const detail = `${ledger.order.length} turns`;
      const way = "Bots keep starting turns in each other";
      return { found: [{ check: "NEVER ENDS", way, detail } as const], notes: [] };
    }
    if (cards.size > 0) yield* play(cardsAtTheEnd);
    if (jobs.size > 0 || linkedJobs.size > 0)
      yield* play(Server.jobsListedAsRunning((job) => day.jobsStillListed.push(job)));
    return yield* judge(story, day, isBot);
  });
};

export const playDay = (name: string, steps: ReadonlyArray<DayStep>, days: DayKind) => {
  const day: Day = {
    ledger: makeLedger(),
    log: [],
    refused: [],
    steps: [],
    commands: [],
    toSendAgain: new Set(),
    lostCards: [],
    unlistedJobs: [],
    jobsStillListed: [],
    lateNews: [],
    wronglyTold: [],
    toldNotTaken: [],
    notStopped: [],
  };
  let judged: Verdict = { found: [], notes: [] };
  const story = Story.make({
    name,
    openEnded: true,
    cwd: NodeOS.tmpdir(),
    continueThreadsAfterServerUpdate: true,
    providers: {
      codex: { driver: "codex", ...(days === "stops" ? { reportsSteerAcceptance: true } : {}) },
    },
  });
  const played = (unplayed?: string): PlayedDay => ({
    ...judged,
    ...(unplayed === undefined ? {} : { unplayed }),
    turns: day.ledger.order.length,
    owed: day.ledger.order.filter(
      ({ id, reply, thread }) => reply !== undefined && isBot(thread) && day.ledger.isOwed(id),
    ).length,
    refused: day.refused,
    steps: day.steps,
    log: day.log,
  });
  return story(
    ...BOTS.map((bot) =>
      Story.when(Thread.create(bot, { title: bot, bot: bot === CHIEF ? "chief" : true })),
    ),
    Story.when(Thread.create(WORKER, { title: "Worker" })),
    Story.when({
      _tag: "CommandBuilder",
      label: "the worker belongs to a Bot",
      threadId: WORKER,
      build: (ctx, threadId) =>
        Effect.succeed({
          type: "thread.metadata.update",
          commandId: ctx.nextCommandId("group"),
          threadId,
          groupedUnderThreadId: BOTS[1]!,
        }),
    }),
    Story.drive("a day", (live) =>
      Effect.map(playsOut(live, day, steps, days), (verdict) => {
        judged = verdict;
      }),
    ),
  ).pipe(
    Effect.match({
      onFailure: ({ reason }) => {
        const [why = ""] = reason.split("\n");
        const waitsFor = why.split(STALLED)[1];
        if (waitsFor === undefined) return played(why);
        const way = [...new Set(waitsFor.split(", ").map((wait) => wait.split(" ")[0]))].join("+");
        judged = { found: [{ check: "STALLED", way, detail: waitsFor }], notes: [] };
        return played();
      },
      onSuccess: () => played(),
    }),
    Effect.provide([TestClock.layer(), Logger.layer([])]),
  );
};
