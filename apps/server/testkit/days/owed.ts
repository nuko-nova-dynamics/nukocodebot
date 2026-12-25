export interface Recipient {
  readonly thread: string;
  readonly environmentId?: string;
  readonly toldAsItJoined?: true;
}

export interface Turn {
  readonly id: string;
  readonly thread: string;
  readonly continues: string | undefined;
  readonly startedWith: Array<string>;
  readonly joinedBy: Array<string>;
  readonly mustAnswerItself: Array<Recipient>;
  /** Background work a restart stopped, as its note named it. Work it starts may be that work again. */
  readonly stoppedWork: Array<string>;
  /** Workers whose ended job the open work list named to it. */
  readonly remindedOf: Array<string>;
  kind: string;
  reply?: number;
  ended?: true;
  failed?: true;
  stoppedBy?: string;
  /** Its note about stopped work asks the Bot to start it again or tell the owner. */
  askedToDealWithIt?: boolean;
}

interface Question {
  readonly askedIn: string;
  readonly from: string;
  readonly to: string;
  heard: boolean;
}

interface WorkerQuestion {
  readonly mark: string;
  readonly worker: string;
  readonly bot: string;
  heard: boolean;
}

interface Result {
  readonly from: string;
  readonly launchedBy: ReadonlyArray<string>;
  readonly answers: ReadonlyArray<number>;
}

const MARK = /\b(OW|RT|QU|RE|BG|WA|DE|WK|CB|RU|PR|BU|AN|TK|AP)(\d+)X\b/g;

const NOTE = /(?<=^|\n\n)Note: .*(?:\n- .*)*/g;

const REMINDER = /Open work update\..*(?:\n.+)*/g;

const NEWS: Readonly<Record<string, string>> = {
  OW: "owner",
  CA: "owner's card answer",
  CC: "chief's card answer",
  CW: "card for the chief",
  RT: "routine",
  RU: "routine update",
  QU: "another Bot's question",
  RE: "another Bot's answer",
  AN: "answer a Bot sent itself",
  NO: "notice about a question",
  BG: "background work",
  WA: "watch",
  BU: "batched updates",
  CB: "check-back",
  PR: "pull request update",
  DE: "task",
  TK: "task for a worker",
  AP: "worker's approval",
  WK: "worker's message",
};

export const isFromTheOwner = (mark: string) => mark.startsWith("OW") || mark.startsWith("CA");
const numberOf = (mark: string) => Number(mark.slice(2));

export const marksIn = (text: string) => [
  ...new Set([...text.matchAll(MARK)].map(([, prefix, id]) => `${prefix}${id}`)),
];
export const marksOf = (turn: Turn) => [...turn.startedWith, ...turn.joinedBy];

export const makeLedger = () => {
  let lastId = 0;
  const turns = new Map<string, Turn>();
  const order: Array<Turn> = [];
  const ownerWrote = new Map<string, string>();
  const arrivals = new Map<string, string>();
  const namedInNotes = new Set<string>();
  const writers = new Map<string, string>();
  const toldThatTheyWait = new Set<string>();
  const noAnswerWaitsIn = new Set<string>();
  const questions = new Map<number, Question>();
  const cards = new Map<number, { readonly askedIn: string; answeredBy?: "CA" | "CC" }>();
  const results = new Map<string, Result>();
  const tasks = new Map<string, string>();
  const reached = new Map<string, Array<string>>();
  const workerQuestions: Array<WorkerQuestion> = [];
  const quietEnds = new Set<string>();
  const toldBy = new Map<string, { readonly message: string; readonly bot: string }>();
  const lastToldNoAnswer = new Set<string>();
  const stoppedWorkers = new Set<string>();
  const linkedEnds: Array<{
    readonly mark: string;
    readonly worker: string;
    readonly how: string;
    readonly news: string;
  }> = [];
  const repliesPointedTo = new Set<string>();

  const nextId = () => (lastId += 1);
  const turnsReachedBy = (mark: string) =>
    [...new Set(reached.get(mark) ?? [])].map((turnId) => turns.get(turnId)!);
  const cameAgainAfterItsAnswer = (mark: string, thread?: string) =>
    turnsReachedBy(mark)
      .filter((turn) => thread === undefined || turn.thread === thread)
      .slice(0, -1)
      .some(({ reply }) => reply !== undefined);
  const workerHears = (worker: string, bot: string) => {
    for (const question of workerQuestions)
      if (question.worker === worker && question.bot === bot && reached.has(question.mark))
        question.heard = true;
  };
  const kindOfNews = (mark: string) => NEWS[mark.slice(0, 2)]!;

  const launchersOf = (turn: Turn) =>
    marksOf(turn)
      .flatMap((mark) => results.get(mark)?.launchedBy ?? [])
      .filter((launcher) => turns.get(launcher)?.thread === turn.thread);
  const withTurnsBefore = (turnId: string, seen = new Set<string>()): ReadonlyArray<Turn> => {
    const turn = turns.get(turnId);
    if (turn === undefined || seen.has(turnId)) return [];
    seen.add(turnId);
    return [
      turn,
      ...launchersOf(turn).flatMap((launcher) => withTurnsBefore(launcher, seen)),
      ...(turn.continues === undefined ? [] : withTurnsBefore(turn.continues, seen)),
    ];
  };

  const stoppedBefore = (turnId: string, seen = new Set<string>()): ReadonlyArray<string> => {
    const turn = turns.get(turnId);
    if (turn === undefined || seen.has(turnId)) return [];
    seen.add(turnId);
    return [
      ...turn.stoppedWork
        .flatMap((mark) => results.get(mark)?.launchedBy ?? [])
        .flatMap((launcher) => [launcher, ...stoppedBefore(launcher, seen)]),
      ...(turn.continues === undefined ? [] : stoppedBefore(turn.continues, seen)),
    ];
  };
  const isOwed = (turnId: string, seen = new Set<string>()): boolean => {
    if (seen.has(turnId)) return false;
    seen.add(turnId);
    const before = withTurnsBefore(turnId);
    return (
      before.some((turn) => marksOf(turn).some(isFromTheOwner)) ||
      before
        .flatMap(launchersOf)
        .flatMap((launcher) => stoppedBefore(launcher))
        .some((earlier) => isOwed(earlier, seen))
    );
  };

  /** Whether the owner is owed this turn for more than the stopped work its note names. */
  const isOwedForMore = (turn: Turn) =>
    marksOf(turn).some(isFromTheOwner) ||
    (turn.continues !== undefined && isOwed(turn.continues)) ||
    [...turn.startedWith.filter((mark) => !mark.startsWith("BG")), ...turn.joinedBy]
      .flatMap((mark) => results.get(mark)?.launchedBy ?? [])
      .some((launcher) => turns.get(launcher)?.thread === turn.thread && isOwed(launcher));

  const whyOwed = (turn: Turn): string => {
    if (turn.startedWith.some(isFromTheOwner)) return "he wrote the first message";
    if (turn.joinedBy.some(isFromTheOwner)) return "he joined it";
    const cut = turn.continues === undefined ? undefined : turns.get(turn.continues);
    if (cut !== undefined && isOwed(cut.id)) {
      return `the cut turn: ${whyOwed(cut).replace("the cut turn: ", "")}`;
    }
    const launcher = launchersOf(turn).find((earlier) => isOwed(earlier));
    if (launcher === undefined)
      return isOwed(turn.id) ? "it was started again after a restart had stopped his" : "none";
    const { startedWith, joinedBy } = turns.get(launcher)!;
    return startedWith.some(isFromTheOwner)
      ? "he started the turn that launched it"
      : joinedBy.some(isFromTheOwner)
        ? "he joined the turn that launched it"
        : "the launching turn was itself inherited";
  };

  const readQuestions = (from: string, to: string) =>
    [...questions].filter(
      ([id, question]) => question.from === from && question.to === to && reached.has(`QU${id}`),
    );
  const openOf = (read: ReadonlyArray<readonly [number, Question]>) =>
    read.flatMap(([, question]) => (question.heard ? [] : [question]));
  const launchersIfAllOwed = (open: ReadonlyArray<Question>) =>
    open.every(({ askedIn }) => isOwed(askedIn)) ? open.map(({ askedIn }) => askedIn) : [];

  const hears = (thread: string, mark: string) => {
    const result = results.get(mark);
    if (result === undefined) return;
    for (const [id, question] of questions) {
      if (question.from !== thread || question.to !== result.from) continue;
      if (result.answers.includes(id)) question.heard = true;
    }
  };

  const cardMarksIn = (text: string) =>
    text.includes("posted a decision card (questionId")
      ? [
          ...text.matchAll(/posted a decision card \(questionId [^)]*\)[\s\S]*?> Card CQ(\d+)X/g),
        ].map(([, id]) => `CW${id}`)
      : [...text.matchAll(/> Card CQ(\d+)X/g)].flatMap(([, id]) => {
          const answeredBy = cards.get(Number(id))?.answeredBy;
          return answeredBy === undefined ? [] : [`${answeredBy}${id}`];
        });

  const askersToAnswer = (text: string): ReadonlyArray<Recipient> => {
    const recipient = (thread: string, environmentId: string | undefined) => ({
      thread,
      ...(environmentId === undefined ? {} : { environmentId }),
    });
    const unsent = text.includes("was not sent to a thread that asked you")
      ? [
          ...text.matchAll(/t3_thread_send \(threadId ([^,)\s]+)(?:, environmentId ([^,)\s]+))?/g),
        ].map(([, thread, environmentId]) => recipient(thread!, environmentId))
      : [];
    const joined = [
      ...text.matchAll(
        /(will not go to this thread\. Answer it with|does not reach this worker\.[^\]]*?send it with) t3_thread_send \(threadId "([^"]+)"(?:, environmentId "([^"]+)")?[^\]]*\]\s*(.*)/g,
      ),
    ].flatMap(([, how, thread, environmentId, message]) =>
      how!.startsWith("will") || message!.includes("?")
        ? [{ ...recipient(thread!, environmentId), toldAsItJoined: true as const }]
        : [],
    );
    return [...unsent, ...joined];
  };

  const receives = (turn: Turn, received: string, how: "startedWith" | "joinedBy") => {
    const said = received.split("\n\n[Earlier in this chat,")[0]!;
    const goesOn = said.includes("Continue where you left off");
    const [inFront] = said.split("\n\nUser message:\n");
    const notes = (inFront!.match(NOTE) ?? []).filter(
      (note) => !(goesOn && note.includes("background work was cancelled before it finished")),
    );
    for (const mark of notes.flatMap(marksIn)) {
      namedInNotes.add(`${mark} ${turn.thread}`);
      if (mark.startsWith("BG")) turn.stoppedWork.push(mark);
    }
    const withoutNotes = notes.reduce((left, note) => left.replace(note, ""), said);
    for (const [reminder] of withoutNotes.matchAll(REMINDER))
      for (const [, worker] of reminder.matchAll(/\(item [^,]+, threadId ([^,)\s]+)/g))
        turn.remindedOf.push(worker!);
    const text = withoutNotes.replace(REMINDER, "");
    turn.mustAnswerItself.push(...askersToAnswer(text));
    for (const [, job] of text.matchAll(/\bJob (\d+) replied and is still working/g))
      for (const [mark, { from }] of results)
        if (from === `thread:hired-${job}` && arrivals.get(mark) === turn.thread)
          repliesPointedTo.add(mark);
    let heldIn = "";
    for (const [held, thread] of text.matchAll(
      /t3_thread_read \(threadId ([^)]+)\)|^- queuedRunId .*$/gm,
    )) {
      heldIn = thread ?? heldIn;
      for (const mark of marksIn(held)) toldThatTheyWait.add(mark);
      if (held.includes(`"${turn.thread} has not answered your message`))
        noAnswerWaitsIn.add(`${heldIn} ${turn.thread}`);
    }
    const news = [
      ...cardMarksIn(text),
      ...marksIn(text).filter((mark) => {
        if (mark.startsWith("OW")) return ownerWrote.get(mark) === turn.thread;
        const addressee = arrivals.get(mark);
        return addressee === undefined
          ? results.get(mark)?.from !== turn.thread
          : addressee === turn.thread;
      }),
    ];
    for (const mark of news) {
      turn[how].push(mark);
      reached.set(mark, [...(reached.get(mark) ?? []), turn.id]);
      hears(turn.thread, mark);
      if (mark.startsWith("RE")) workerHears(turn.thread, results.get(mark)!.from);
    }
    const silentBots = new Set(
      [
        ...text.matchAll(
          /(thread:bot-\d) (?:finished the turn your message|has not answered your message)/g,
        ),
      ].flatMap(([, bot]) => (bot === turn.thread ? [] : [bot!])),
    );
    if (silentBots.size > 0 && news.length === 0) lastToldNoAnswer.add(turn.thread);
    else lastToldNoAnswer.delete(turn.thread);
    for (const about of silentBots) {
      workerHears(turn.thread, about);
      const open = openOf(readQuestions(turn.thread, about));
      const mark = `NO${nextId()}`;
      results.set(mark, { from: about, launchedBy: launchersIfAllOwed(open), answers: [] });
      turn[how].push(mark);
      for (const question of open) question.heard = true;
    }
  };

  const newsKind = (turn: Turn) =>
    [
      ...new Set(
        turn.startedWith.map((mark) =>
          mark.startsWith("RE") && tasks.has(results.get(mark)!.from)
            ? "delegated task"
            : kindOfNews(mark),
        ),
      ),
    ]
      .sort()
      .join("+");

  return {
    order,
    ownerWrote,
    arrivals,
    namedInNote: (mark: string, thread: string) => namedInNotes.has(`${mark} ${thread}`),
    writers,
    writerKnowsItWaits: (mark: string) => toldThatTheyWait.has(mark),
    quietEnds,
    /** Ends the server does not tell, because the worker's last message had just said it. */
    toldBy,
    stoppedWorkers,
    /** The Bot was told that the worker replied, and where to read it. */
    pointedTo: (mark: string) => repliesPointedTo.has(mark),
    /** The worker went on after an end without a question, and the Bot heard a later end. */
    laterEndArrived: (mark: string, thread: string) =>
      quietEnds.has(mark) &&
      [...arrivals].some(
        ([later, to]) =>
          to === thread &&
          later.startsWith("RE") &&
          numberOf(later) > numberOf(mark) &&
          results.get(later)?.from === results.get(mark)?.from &&
          reached.has(later),
      ),
    writerOfResult: (mark: string) => results.get(mark)?.from,
    remindedLater: (mark: string, thread: string) => {
      const last = Math.max(-1, ...turnsReachedBy(mark).map((turn) => order.indexOf(turn)));
      return order
        .slice(last + 1)
        .some(
          (turn) =>
            turn.thread === thread &&
            turn.failed !== true &&
            turn.remindedOf.includes(results.get(mark)?.from ?? ""),
        );
    },
    questions,
    cards,
    tasks,
    nextId,
    isOwed,
    isOwedForMore,
    whyOwed,
    newsKind,
    kindOfNews,
    turnsReachedBy,

    starts: (id: string, thread: string, text: string) => {
      const before = turns.get(id);
      const turn: Turn = {
        id,
        thread,
        continues: text.includes("Continue where you left off")
          ? order.findLast((earlier) => earlier.thread === thread && earlier.id !== id)?.id
          : undefined,
        startedWith: [],
        joinedBy: [],
        mustAnswerItself: [],
        stoppedWork: [],
        remindedOf: [],
        kind: "",
        ...(before?.stoppedBy === undefined ? {} : { stoppedBy: before.stoppedBy }),
      };
      receives(turn, text, "startedWith");
      turns.set(id, turn);
      order.push(turn);
      return turn;
    },
    joins: (turn: Turn, text: string) => receives(turn, text, "joinedBy"),

    asks: (turn: Turn, to: string) => {
      const id = nextId();
      questions.set(id, { askedIn: turn.id, from: turn.thread, to, heard: false });
      return id;
    },
    launches: (turn: Turn) => {
      const id = nextId();
      results.set(`BG${id}`, { from: "background work", launchedBy: [turn.id], answers: [] });
      return id;
    },
    delegates: (turn: Turn, child: string) => tasks.set(child, turn.id),
    ownerAnswers: (card: number, bot: string) => {
      cards.get(card)!.answeredBy = "CA";
      ownerWrote.set(`CA${card}`, bot);
    },
    chiefAnswers: (card: number, chief: string) => {
      const { askedIn } = cards.get(card)!;
      cards.get(card)!.answeredBy = "CC";
      results.set(`CC${card}`, { from: chief, launchedBy: [askedIn], answers: [] });
    },

    answersItself: (turn: Turn, to: string) => {
      const id = nextId();
      const read = readQuestions(to, turn.thread);
      results.set(`AN${id}`, {
        from: turn.thread,
        launchedBy: launchersIfAllOwed(openOf(read)),
        answers: read.map(([question]) => question),
      });
      return id;
    },
    closes: (turn: Turn) => {
      const id = nextId();
      const asked = withTurnsBefore(turn.id).flatMap((before) =>
        marksOf(before)
          .filter((mark) => mark.startsWith("QU"))
          .map(numberOf),
      );
      const launchedIn = tasks.get(turn.thread);
      turn.reply = id;
      results.set(`RE${id}`, {
        from: turn.thread,
        launchedBy:
          launchedIn === undefined
            ? [...new Set(asked.map((question) => questions.get(question)!.askedIn))]
            : [launchedIn],
        answers: asked,
      });
      return id;
    },
    /** What came of a job on another machine. The server's text names only the worker and how it ended. */
    linkedEnds: (worker: string, how: string, newsOf: (mark: string) => string) => {
      const mark = `RE${nextId()}`;
      results.set(mark, { from: worker, launchedBy: [], answers: [] });
      linkedEnds.push({ mark, worker, how, news: newsOf(mark) });
      return mark;
    },
    /** Adds the mark of each such end to the text. `news`: what the server's update is about. */
    withLinkedMarks: (text: string, news: ReadonlySet<string>) => {
      const used = new Set<string>();
      return text.replace(
        /Linked worker(?:'s turn (\w+)| requested an answer)\.\nRead it with t3_thread_read using threadId "([^"]+)"/g,
        (whole, status: string | undefined, worker: string) => {
          const ends = linkedEnds.filter(
            (end) => end.worker === worker && end.how === (status ?? "asks"),
          );
          const end =
            ends.find((one) => news.has(one.news) && !used.has(one.mark)) ??
            (news.size === 0 ? ends.findLast(({ mark }) => reached.has(mark)) : undefined);
          if (end === undefined) return whole;
          used.add(end.mark);
          return `${whole}\nClosing words ${end.mark}X.`;
        },
      );
    },
    workerHears,
    workerAsks: (mark: string, worker: string, bot: string) =>
      workerQuestions.push({ mark, worker, bot, heard: false }),
    /** The server tells a worker only once in a row that no answer came, or the two would loop. */
    lastToldNoAnswer: (worker: string) => lastToldNoAnswer.has(worker),
    /** The line that no answer came waits in the worker's held queue, and the Bot knows. */
    noAnswerWaits: (worker: string, bot: string) => noAnswerWaitsIn.has(`${worker} ${bot}`),
    unheardWorkers: () => workerQuestions.filter(({ heard, mark }) => !heard && reached.has(mark)),
    cameAgainAfterItsAnswer,
    answersGivenTwice: () =>
      [...reached.keys()]
        .filter((mark) => mark.startsWith("RE") && !arrivals.has(mark))
        .flatMap((mark) =>
          [...new Set(turnsReachedBy(mark).map(({ thread }) => thread))]
            .filter((thread) => cameAgainAfterItsAnswer(mark, thread))
            .map((thread) => ({ mark, thread })),
        ),
  };
};

export type Ledger = ReturnType<typeof makeLedger>;
