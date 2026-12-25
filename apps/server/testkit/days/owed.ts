export interface Recipient {
  readonly thread: string;
  readonly environmentId?: string;
}

export interface Turn {
  readonly id: string;
  readonly thread: string;
  readonly continues: string | undefined;
  readonly startedWith: Array<string>;
  readonly joinedBy: Array<string>;
  readonly mustAnswerItself: Array<Recipient>;
  kind: string;
  reply?: number;
  ended?: true;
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

const MARK = /\b(OW|RT|QU|RE|BG|WA|DE|WK|CB|RU|PR|BU|AN|TK)(\d+)X\b/g;

const NOTE = /(?<=^|\n\n)Note: .*(?:\n- .*)*/g;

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
  WK: "worker's message",
};

const fromTheOwner = (mark: string) => mark.startsWith("OW") || mark.startsWith("CA");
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
  const questions = new Map<number, Question>();
  const cards = new Map<number, { readonly askedIn: string; answeredBy?: "CA" | "CC" }>();
  const results = new Map<string, Result>();
  const tasks = new Map<string, string>();
  const reached = new Map<string, Array<string>>();
  const workerQuestions: Array<WorkerQuestion> = [];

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

  const isOwed = (turnId: string) =>
    withTurnsBefore(turnId).some((turn) => marksOf(turn).some(fromTheOwner));

  /** Whether the owner is owed this turn for more than the stopped work its note names. */
  const isOwedForMore = (turn: Turn) =>
    marksOf(turn).some(fromTheOwner) ||
    (turn.continues !== undefined && isOwed(turn.continues)) ||
    [...turn.startedWith.filter((mark) => !mark.startsWith("BG")), ...turn.joinedBy]
      .flatMap((mark) => results.get(mark)?.launchedBy ?? [])
      .some((launcher) => turns.get(launcher)?.thread === turn.thread && isOwed(launcher));

  const whyOwed = (turn: Turn): string => {
    if (turn.startedWith.some(fromTheOwner)) return "he wrote the first message";
    if (turn.joinedBy.some(fromTheOwner)) return "he joined it";
    const cut = turn.continues === undefined ? undefined : turns.get(turn.continues);
    if (cut !== undefined && isOwed(cut.id)) {
      return `the cut turn: ${whyOwed(cut).replace("the cut turn: ", "")}`;
    }
    const launcher = launchersOf(turn).find(isOwed);
    if (launcher === undefined) return "none";
    const { startedWith, joinedBy } = turns.get(launcher)!;
    return startedWith.some(fromTheOwner)
      ? "he started the turn that launched it"
      : joinedBy.some(fromTheOwner)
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
      how!.startsWith("will") || message!.includes("?") ? [recipient(thread!, environmentId)] : [],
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
    for (const mark of notes.flatMap(marksIn)) namedInNotes.add(`${mark} ${turn.thread}`);
    const text = notes.reduce((left, note) => left.replace(note, ""), said);
    turn.mustAnswerItself.push(...askersToAnswer(text));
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
      ].map(([, bot]) => bot!),
    );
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
    workerHears,
    workerAsks: (mark: string, worker: string, bot: string) =>
      workerQuestions.push({ mark, worker, bot, heard: false }),
    unheardWorkers: () => workerQuestions.filter(({ heard, mark }) => !heard && reached.has(mark)),
    cameAgainAfterItsAnswer,
    answersGivenTwice: () =>
      [...reached.keys()]
        .filter((mark) => mark.startsWith("RE"))
        .flatMap((mark) =>
          [...new Set(turnsReachedBy(mark).map(({ thread }) => thread))]
            .filter((thread) => cameAgainAfterItsAnswer(mark, thread))
            .map((thread) => ({ mark, thread })),
        ),
  };
};

export type Ledger = ReturnType<typeof makeLedger>;
