import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { NukoNeedsYouItem } from "./botChain.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { groupBots } from "../state/threadGrouping.ts";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoBotMessagePreview } from "@t3tools/contracts/nuko";
import type { NukoBotQuestion } from "@t3tools/contracts/nuko/botChat";
import type { NukoOpenWorkItem } from "@t3tools/contracts/nuko/openWork";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDeskQueue,
  deskCardsForOwner,
  deskChatShowsItem,
  mergeBotCards,
  buildMovingNow,
  deskBotsToLoad,
  DESK_CONFIRMATION_FADE_MS,
  DESK_CONFIRMATION_MIN_MS,
  DESK_CONFIRMATION_MS,
  deskConfirmation,
  deskConfirmationPhase,
  deskConfirmationsNextChange,
  deskDecisionKey,
  deskMovingDoing,
  deskPendingApproval,
  deskPendingQuestion,
  deskPreviewMessage,
  deskQuestionThread,
  deskQuestionThreads,
  deskShortMachine,
  deskSubline,
  deskThreadTarget,
  indexOpensDesk,
  proposalNeedsYouItems,
  pruneDeskConfirmations,
  withDeskQuestionRequests,
} from "./desk.ts";

const HOME = EnvironmentId.make("home");
const MAC = EnvironmentId.make("mac");

function shell(
  id: string,
  options: {
    readonly bot?: true;
    readonly under?: string;
    readonly running?: { readonly startedAt: string; readonly runId?: string };
    readonly progress?: string;
    readonly openWork?: ReadonlyArray<Partial<NukoOpenWorkItem>>;
    readonly archived?: true;
    readonly environment?: EnvironmentId;
    /** When its question to the user arrived. */
    readonly question?: string;
  } = {},
): EnvironmentThreadShell {
  const runId = options.running?.runId ?? `run-${id}`;
  return {
    id: ThreadId.make(id),
    environmentId: options.environment ?? HOME,
    title: id,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    groupedUnderThreadId: options.under === undefined ? null : ThreadId.make(options.under),
    botConfig:
      options.bot === undefined
        ? null
        : {
            enabled: true,
            muteChildren: false,
            ...(options.progress === undefined
              ? {}
              : { progress: { runId, text: options.progress } }),
            ...(options.openWork === undefined ? {} : { openWork: options.openWork }),
          },
    settledOverride: null,
    archivedAt: options.archived === true ? "2026-11-02T00:00:00.000Z" : null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: options.question !== undefined,
    pendingUserInputAt: options.question ?? null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    latestRun: null,
    runtime:
      options.running === undefined
        ? null
        : {
            status: "running",
            activeRunId: runId,
            activityStartedAt: options.running.startedAt,
          },
    source: { pendingRuntimeRequest: null },
  } as unknown as EnvironmentThreadShell;
}

const matchingPreview = (text: string) => nukoBotMessagePreview(text) ?? undefined;

const keyOfBot = (bot: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id));

function work(id: string, overrides: Partial<NukoOpenWorkItem>): Partial<NukoOpenWorkItem> {
  return {
    id,
    title: `Work ${id}`,
    threadId: ThreadId.make(`thread-${id}`),
    environmentId: MAC,
    machine: "the Mac",
    state: "running",
    startedAt: "2026-11-01T09:00:00.000Z",
    changedAt: "2026-11-01T09:00:00.000Z",
    ...overrides,
  };
}

function item(
  bot: EnvironmentThreadShell,
  kind: NukoNeedsYouItem<EnvironmentThreadShell>["kind"],
  since: string,
  worker: EnvironmentThreadShell | null = null,
): NukoNeedsYouItem<EnvironmentThreadShell> {
  return {
    key: `${kind}:${bot.id}:${worker?.id ?? ""}:${since}`,
    bot,
    worker,
    kind,
    since,
  };
}

const shellsByKey = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  new Map(
    threads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );

describe("buildDeskQueue", () => {
  it("keeps one card per item and puts decisions before news, newest first", () => {
    const scout = shell("scout", { bot: true });
    const pixel = shell("pixel", { bot: true });
    const message = item(scout, "message", "2026-11-01T12:00:00.000Z");
    const approval = item(pixel, "approval", "2026-11-01T10:00:00.000Z");
    const question = item(scout, "question", "2026-11-01T11:00:00.000Z");
    const older = item(pixel, "message", "2026-11-01T09:00:00.000Z");
    const queue = buildDeskQueue({
      items: [message, approval, question, older, approval],
      groups: groupBots([scout, pixel]),
      shellByKey: shellsByKey([scout, pixel]),
    });
    expect(queue.map((entry) => entry.kind)).toEqual([
      "question",
      "approval",
      "message",
      "message",
    ]);
  });

  it("adds open work waiting for input on another machine once, unless an item or a shell covers it", () => {
    const covered = work("covered", { state: "needsInput" });
    const known = work("known", { state: "needsInput", environmentId: HOME });
    const waiting = work("waiting", {
      state: "needsInput",
      changedAt: "2026-11-01T13:00:00.000Z",
    });
    const running = work("running", {});
    const scout = shell("scout", { bot: true, openWork: [covered, known, waiting, running] });
    const coveredWorker = {
      ...shell("thread-covered"),
      environmentId: MAC,
    } as EnvironmentThreadShell;
    const knownWorker = shell("thread-known");
    const queue = buildDeskQueue({
      items: [item(scout, "approval", "2026-11-01T10:00:00.000Z", coveredWorker)],
      groups: groupBots([scout]),
      shellByKey: shellsByKey([scout, knownWorker]),
    });
    expect(queue.map((entry) => [entry.kind, entry.work?.title ?? null, entry.machine])).toEqual([
      ["work", "Work waiting", "the Mac"],
      ["approval", null, undefined],
    ]);
  });
});

describe("buildDeskQueue with a linked worker's shell", () => {
  it("lists the question of a worker whose shell loaded on its machine, and leaves its approval to the grace period", () => {
    const asking = work("asking", { state: "needsInput" });
    const approving = work("approving", { state: "needsInput" });
    const scout = shell("scout", { bot: true, openWork: [asking, approving] });
    const askingWorker = shell("thread-asking", {
      environment: MAC,
      under: "scout",
      question: "2026-11-01T14:00:00.000Z",
    });
    const approvingWorker = {
      ...shell("thread-approving", { environment: MAC, under: "scout" }),
      hasPendingApprovals: true,
    } as EnvironmentThreadShell;
    const queue = buildDeskQueue({
      items: [],
      groups: groupBots([scout, askingWorker, approvingWorker]),
      shellByKey: shellsByKey([scout, askingWorker, approvingWorker]),
    });
    expect(
      queue.map((entry) => [entry.kind, entry.worker?.id ?? null, entry.since, entry.machine]),
    ).toEqual([["question", "thread-asking", "2026-11-01T14:00:00.000Z", "the Mac"]]);
  });

  it("lists a worker that waits only on the owner's sign-in by what it waits for", () => {
    const signIn = work("sign-in", { state: "needsInput" });
    const scout = shell("scout", { bot: true, openWork: [signIn] });
    const worker = {
      ...shell("thread-sign-in", { environment: MAC, under: "scout" }),
      hasPendingUserInput: true,
      pendingUserInputAt: "2026-11-01T15:00:00.000Z",
      pendingBackgroundTasks: [
        {
          kind: "command",
          taskId: "login",
          description: "Sign the acme CLI in",
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: "2026-11-01T15:00:00.000Z",
        },
      ],
    } as EnvironmentThreadShell;
    const queue = buildDeskQueue({
      items: [],
      groups: groupBots([scout, worker]),
      shellByKey: shellsByKey([scout, worker]),
    });
    expect(
      queue.map((entry) => [entry.kind, entry.waitingOn, entry.since, entry.work?.thread.threadId]),
    ).toEqual([["action", "Sign the acme CLI in", "2026-11-01T15:00:00.000Z", worker.id]]);
  });
});

it("shows the owner every open or failed card but the ones the server still holds", () => {
  const card = (questionId: string, extra: object = {}) =>
    ({ questionId, status: "open", delivery: null, ...extra }) as unknown as NukoBotQuestion;
  const cards = [
    card("older"),
    card("chief reads it", { held: true }),
    card("newer"),
    card("lost", { status: "answered", delivery: "failed" }),
    card("done", { status: "answered", delivery: "delivered" }),
    card("closed", { status: "answered", delivery: "delivered", closed: { by: "bot" } }),
  ];
  expect(deskCardsForOwner(cards).map(({ questionId }) => questionId)).toEqual([
    "older",
    "newer",
    "lost",
  ]);
});

it("gives a request one key, on the Bot's row and as the card in its chat", () => {
  const scout = shell("scout", { bot: true });
  const at = "2026-11-01T14:00:00.000Z";
  const proposal = { ...item(scout, "message", at), kind: "proposal" as const, proposalId: "p" };
  expect(deskDecisionKey({ ...proposal, key: "row" })).toBe(
    deskDecisionKey({ ...proposal, key: "card" }),
  );
  const worker = shell("near", { under: "scout" });
  const requestId = RuntimeRequestId.make("ask");
  const row = { ...item(scout, "approval", at, worker), requestId };
  const thread = scopeThreadRef(worker.environmentId, worker.id);
  const approval = { thread, requestId, live: true, yes: true, no: true, requestKind: "command" };
  expect(deskDecisionKey(row)).toBe(deskDecisionKey({ ...row, key: "card", approval }));
});

it("leaves a worker's approval to its Bot's chat, unless the worker is on another machine", () => {
  const scout = shell("scout", { bot: true });
  const asks = (worker: EnvironmentThreadShell | null) =>
    deskChatShowsItem(item(scout, "approval", "2026-11-01T14:00:00.000Z", worker));
  expect(asks(null)).toBe(true);
  const near = item(
    scout,
    "approval",
    "2026-11-01T14:00:00.000Z",
    shell("near", { under: "scout" }),
  );
  expect(deskChatShowsItem({ ...near, requestId: RuntimeRequestId.make("ask") })).toBe(true);
  expect(deskChatShowsItem(near)).toBe(false);
  expect(asks(shell("far", { environment: MAC, under: "scout" }))).toBe(false);
  const thread = scopeThreadRef(MAC, ThreadId.make("far"));
  const unreached = item(scout, "approval", "2026-11-01T14:00:00.000Z");
  expect(deskChatShowsItem({ ...unreached, work: { id: "w", title: "Far", thread } })).toBe(false);
});

describe("buildMovingNow", () => {
  it("reads local threads from their shells, adds other machines' running work, newest start first", () => {
    const scout = shell("scout", {
      bot: true,
      running: { startedAt: "2026-11-01T10:00:00.000Z" },
      progress: "Reading the PR",
      openWork: [
        work("local", { threadId: ThreadId.make("worker"), environmentId: HOME }),
        work("remote", { startedAt: "2026-11-01T11:00:00.000Z", stalled: true }),
        work("ended", { state: "ended" }),
      ],
    });
    const worker = shell("worker", {
      under: "scout",
      running: { startedAt: "2026-11-01T12:00:00.000Z" },
    });
    const idle = shell("idle", { under: "scout" });
    const rows = buildMovingNow({
      groups: groupBots([scout, worker, idle]),
      shellByKey: shellsByKey([scout, worker, idle]),
      machineById: new Map([[HOME, "laptop.example.ts.net"]]),
    });
    expect(
      rows.map((row) => [
        row.title,
        row.machine,
        row.startedAt,
        deskMovingDoing(row)?.kind ?? null,
      ]),
    ).toEqual([
      ["worker", "laptop", "2026-11-01T12:00:00.000Z", null],
      ["Work remote", "the Mac", "2026-11-01T11:00:00.000Z", "stalled"],
      ["scout", "laptop", "2026-11-01T10:00:00.000Z", "step"],
    ]);
    expect(deskMovingDoing(rows[2]!)).toEqual({ kind: "step", text: "Reading the PR" });
  });
});

describe("buildMovingNow with open work that has a shell", () => {
  it("builds one row from a linked worker's shell and keeps the open work's stalled mark", () => {
    const scout = shell("scout", {
      bot: true,
      openWork: [
        work("linked", { threadId: ThreadId.make("linked"), title: "Old title" }),
        work("local", { threadId: ThreadId.make("local"), environmentId: HOME, stalled: true }),
        work("idle", { threadId: ThreadId.make("idle") }),
      ],
    });
    const linked = shell("linked", {
      environment: MAC,
      under: "scout",
      running: { startedAt: "2026-11-01T12:00:00.000Z" },
    });
    const local = shell("local", {
      under: "scout",
      running: { startedAt: "2026-11-01T11:00:00.000Z" },
    });
    const idle = shell("idle", { environment: MAC, under: "scout" });
    const rows = buildMovingNow({
      groups: groupBots([scout, linked, local, idle]),
      shellByKey: shellsByKey([scout, linked, local, idle]),
      machineById: new Map([
        [HOME, "laptop"],
        [MAC, "the Mac"],
      ]),
    });
    expect(rows.map((row) => [row.title, row.machine, deskMovingDoing(row)?.kind ?? null])).toEqual(
      [
        ["linked", "the Mac", null],
        ["local", "laptop", "stalled"],
      ],
    );
  });
});

describe("deskConfirmations", () => {
  it("ties a confirmation to its question and drops it when the question leaves or asks again", () => {
    const scout = shell("scout", { bot: true });
    const card = (questionId: string, since: string) => ({
      ...item(scout, "question", since),
      key: "questions:scout",
      questionId,
    });
    const first = card("q1", "2026-11-01T10:00:00.000Z");
    const next = card("q2", "2026-11-01T11:00:00.000Z");
    expect(deskDecisionKey(first)).not.toEqual(deskDecisionKey(next));
    const decidedAt = 1_000_000;
    const confirmations = new Map([
      [deskDecisionKey(first), deskConfirmation(first, "Answered", decidedAt)],
    ]);
    const later = decidedAt + DESK_CONFIRMATION_MS + 1;
    // Still listed as decided: it stays, however long ago.
    expect(pruneDeskConfirmations(confirmations, [first], later)).toBe(confirmations);
    // Asks again: gone at once.
    expect(
      pruneDeskConfirmations(confirmations, [{ ...first, answerFailed: true as const }], decidedAt)
        .size,
    ).toBe(0);
    // Left the queue: it stays for a few seconds, fades, then goes.
    expect(pruneDeskConfirmations(confirmations, [next], decidedAt + 1)).toBe(confirmations);
    expect(pruneDeskConfirmations(confirmations, [next], later).size).toBe(0);
  });

  it("keeps a confirmation whose item left the queue, then fades it out", () => {
    const scout = shell("scout", { bot: true });
    const decided = {
      ...item(scout, "question", "2026-11-01T10:00:00.000Z"),
      questionId: "q1",
    };
    const confirmation = deskConfirmation(decided, "Out of date", 0);
    expect(deskConfirmationPhase(confirmation, [], 100)).toBe("shown");
    expect(
      deskConfirmationPhase(confirmation, [], DESK_CONFIRMATION_MS - DESK_CONFIRMATION_FADE_MS),
    ).toBe("fading");
    expect(deskConfirmationPhase(confirmation, [], DESK_CONFIRMATION_MS)).toBe("gone");
  });
  it("keeps a confirmation briefly when its item asks again at once, then shows the new ask", () => {
    const scout = shell("scout", { bot: true });
    const asked = item(scout, "question", "2026-11-01T10:00:00.000Z");
    const askedAgain = { ...asked, since: "2026-11-01T10:00:01.000Z" };
    const confirmations = new Map([
      [deskDecisionKey(asked), deskConfirmation(asked, "Answered: Strict schemas", 0)],
    ]);
    const confirmation = confirmations.get(deskDecisionKey(asked))!;
    expect(deskConfirmationPhase(confirmation, [askedAgain], 100)).toBe("shown");
    expect(
      deskConfirmationPhase(
        confirmation,
        [askedAgain],
        DESK_CONFIRMATION_MIN_MS - DESK_CONFIRMATION_FADE_MS,
      ),
    ).toBe("fading");
    expect(deskConfirmationPhase(confirmation, [askedAgain], DESK_CONFIRMATION_MIN_MS)).toBe(
      "gone",
    );
    // The page wakes when it starts to fade, not after the full time.
    expect(deskConfirmationsNextChange(confirmations, [askedAgain], 100)).toBe(
      DESK_CONFIRMATION_MIN_MS - DESK_CONFIRMATION_FADE_MS,
    );
    // Still listed as decided, it waits for the server and needs no timer.
    expect(deskConfirmationsNextChange(confirmations, [asked], 100)).toBeNull();
  });

  it("lets a confirmation on a failed answer run out, so a retry that fails again shows its retry", () => {
    const scout = shell("scout", { bot: true });
    const failed = {
      ...item(scout, "question", "2026-11-01T10:00:00.000Z"),
      questionId: "q1",
      answerFailed: true as const,
    };
    const confirmation = deskConfirmation(failed, "Sent again", 0);
    // The same failed card comes back with the same signature: shown at first, then gone on time.
    expect(deskConfirmationPhase(confirmation, [failed], 100)).toBe("shown");
    expect(deskConfirmationPhase(confirmation, [failed], DESK_CONFIRMATION_MS)).toBe("gone");
  });
});

describe("pending questions on the Desk", () => {
  it("finds the thread an item's own question waits in, and leaves Bot question cards out", () => {
    const scout = { ...shell("scout", { bot: true, question: "2026-11-01T10:00:00.000Z" }) };
    const worker = shell("worker", { under: "scout", question: "2026-11-01T10:00:00.000Z" });
    const ref = (thread: EnvironmentThreadShell) => scopeThreadRef(thread.environmentId, thread.id);
    expect(deskQuestionThread(item(scout, "question", "2026-11-01T10:00:00.000Z"))).toEqual(
      ref(scout),
    );
    expect(deskQuestionThread(item(scout, "question", "2026-11-01T10:00:00.000Z", worker))).toEqual(
      ref(worker),
    );
    // A Bot's question card answers through its card, not a runtime request.
    expect(
      deskQuestionThread({
        ...item(scout, "question", "2026-11-01T10:00:00.000Z"),
        questionId: "card-1",
      }),
    ).toBeNull();
    expect(deskQuestionThread(item(scout, "approval", "2026-11-01T10:00:00.000Z"))).toBeNull();
    // Open work that waits names its own thread.
    const thread = scopeThreadRef(MAC, ThreadId.make("remote"));
    expect(
      deskQuestionThread({
        ...item(shell("pixel", { bot: true }), "question", "2026-11-01T10:00:00.000Z"),
        work: { id: "w", title: "Remote", thread },
      }),
    ).toEqual(thread);
  });

  it("shows the oldest request first, at the step reached, with how many questions follow", () => {
    const request = (createdAt: string, questions: number) => ({
      requestId: createdAt,
      createdAt,
      questions: Array.from({ length: questions }, (_, index) => ({ id: `q${index}` })),
    });
    const newer = request("2026-11-01T11:00:00.000Z", 1);
    const older = request("2026-11-01T10:00:00.000Z", 3);
    expect(deskPendingQuestion([newer, older], 0)).toEqual({ request: older, index: 0, more: 3 });
    expect(deskPendingQuestion([newer, older], 2)).toEqual({ request: older, index: 2, more: 1 });
    // A step past the end stays on the last question.
    expect(deskPendingQuestion([older], 9)).toEqual({ request: older, index: 2, more: 0 });
    expect(deskPendingQuestion([], 0)).toBeNull();
  });
});

describe("questions tied to their request", () => {
  const scout = shell("scout", { bot: true, question: "2026-11-01T11:00:00.000Z" });
  const thread = scopeThreadRef(scout.environmentId, scout.id);
  const request = (requestId: string, createdAt: string) => ({
    requestId,
    createdAt,
    questions: [{ id: "choice" }],
  });
  const older = request("older", "2026-11-01T10:00:00.000Z");
  const newer = request("newer", "2026-11-01T11:00:00.000Z");
  // The shell's time is the newest request's.
  const asked = item(scout, "question", "2026-11-01T11:00:00.000Z");
  const byThread = (...requests: ReadonlyArray<ReturnType<typeof request>>) =>
    new Map([[scopedThreadKey(thread), requests]]);

  it("ties a card to the oldest request and its time, and gives the next request its own card", () => {
    const [first] = withDeskQuestionRequests([asked], byThread(newer, older));
    expect(first).toMatchObject({
      since: older.createdAt,
      questionRequest: { thread, requestId: "older" },
    });
    const [next] = withDeskQuestionRequests([asked], byThread(newer));
    expect(deskDecisionKey(next!)).not.toEqual(deskDecisionKey(first!));
    // A confirmation on the first request does not hold the next one's card: it runs out.
    const confirmation = deskConfirmation(first!, "Answered", 0);
    expect(deskConfirmationPhase(confirmation, [next!], 100)).toBe("shown");
    expect(deskConfirmationPhase(confirmation, [next!], DESK_CONFIRMATION_MS)).toBe("gone");
    expect(deskConfirmationsNextChange(new Map([["c", confirmation]]), [next!], 100)).toBe(
      DESK_CONFIRMATION_MS - DESK_CONFIRMATION_FADE_MS,
    );
  });

  it("leaves a question whose requests have not loaded, and items that hold none, as they are", () => {
    const approval = item(scout, "approval", "2026-11-01T09:00:00.000Z");
    expect(withDeskQuestionRequests([asked, approval], new Map())).toEqual([asked, approval]);
    expect(deskQuestionThreads([asked, approval, asked])).toEqual([thread]);
  });
});

describe("deskBotsToLoad", () => {
  it("opens the chats of Bots with something waiting, and no idle Bot's", () => {
    const scout = shell("scout", { bot: true });
    const remi = shell("remi", { bot: true });
    const idle = shell("idle", { bot: true });
    const items = [
      item(scout, "question", "2026-11-01T10:00:00.000Z"),
      item(scout, "message", "2026-11-01T09:00:00.000Z"),
      item(remi, "approval", "2026-11-01T08:00:00.000Z"),
    ];
    expect(deskBotsToLoad([scout, remi, idle], items)).toEqual([scout, remi]);
    expect(deskBotsToLoad([scout, remi, idle], [])).toEqual([]);
  });
});

describe("mergeBotCards", () => {
  const scout = shell("scout", { bot: true });
  const remi = shell("remi", { bot: true });
  const question = (questionId: string, overrides: Partial<NukoBotQuestion> = {}) =>
    ({
      questionId,
      createdAt: `2026-11-01T1${questionId.length}:00:00.000Z`,
      question: `Question ${questionId}`,
      options: [{ label: "Yes" }, { label: "No" }],
      status: "open",
      answer: null,
      answeredAt: null,
      delivery: null,
      unanchored: false,
      ...overrides,
    }) as unknown as NukoBotQuestion;
  const summary = {
    ...item(scout, "question", "2026-11-01T10:00:00.000Z"),
    questionId: "q1",
    question: "Question q1",
  };
  const message = item(scout, "message", "2026-11-01T09:00:00.000Z");
  // The server's waiting list: the newest announced card is q22, one answer failed.
  const waiting = (bot: EnvironmentThreadShell, newest: string | null, failed = 0) => ({
    environmentId: bot.environmentId,
    threadId: bot.id,
    count: 1,
    since: "2026-11-01T10:00:00.000Z",
    failed,
    newest:
      newest === null
        ? null
        : {
            questionId: newest,
            question: `Question ${newest}`,
            createdAt: question(newest).createdAt,
          },
  });

  it("lists the named open card, failed answers and proposals of a loaded Bot in place of its summary row", () => {
    const merged = mergeBotCards(
      [summary, message],
      [scout],
      new Map([
        [
          keyOfBot(scout),
          {
            chat: {
              questions: [
                question("q1"),
                question("q22"),
                question("q333", { status: "answered", delivery: "failed" } as never),
                question("q4444", { status: "answered", delivery: "delivered" } as never),
                question("q55555", { closed: { by: "owner" } } as never),
                // Held while linked machines decide which card stands: newer than q22.
                question("q666666"),
              ],
              proposals: [
                { proposalId: "p1", status: "open", createdAt: "2026-11-01T08:00:00.000Z" },
                { proposalId: "p2", status: "applied", createdAt: "2026-11-01T08:00:00.000Z" },
              ] as never,
            },
          },
        ],
      ]),
      [waiting(scout, "q22", 1) as never],
    );
    expect(
      merged.map((entry) => [
        entry.kind,
        entry.questionId ?? entry.proposal?.proposalId ?? null,
        entry.answerFailed ?? false,
      ]),
    ).toEqual([
      ["message", null, false],
      ["question", "q22", false],
      ["question", "q333", true],
      ["proposal", "p1", false],
    ]);
  });

  it("keeps the summary row for a Bot whose chat has not loaded", () => {
    const remiSummary = { ...item(remi, "question", "2026-11-01T10:00:00.000Z"), questionId: "r1" };
    const merged = mergeBotCards(
      [remiSummary],
      [remi],
      new Map([[keyOfBot(remi), { chat: null }]]),
      [],
    );
    expect(merged.map((entry) => [entry.kind, entry.key])).toEqual([["question", remiSummary.key]]);
  });
});

describe("proposalNeedsYouItems", () => {
  const scout = shell("scout", { bot: true });
  const idle = shell("idle", { bot: true });
  const waiting = {
    environmentId: idle.environmentId,
    threadId: idle.id,
    proposals: [{ proposalId: "p1", createdAt: "2026-11-01T08:00:00.000Z" }],
    suggestions: [],
  };

  it("counts an idle Bot's proposal, and opens its chat on the Desk", () => {
    const items = proposalNeedsYouItems([scout, idle], [waiting]);
    expect(items.map((entry) => [entry.kind, entry.key, entry.since])).toEqual([
      ["proposal", `proposal:${keyOfBot(idle)}:p1`, "2026-11-01T08:00:00.000Z"],
    ]);
    expect(deskBotsToLoad([scout, idle], items)).toEqual([idle]);
    // A Bot this client does not list, such as one on another machine with the same id, adds none.
    expect(proposalNeedsYouItems([scout], [waiting])).toEqual([]);
    expect(proposalNeedsYouItems([idle], [{ ...waiting, environmentId: MAC }])).toEqual([]);
  });

  it("gives way to the cards themselves once the Bot's chat loads, so each counts once", () => {
    const items = proposalNeedsYouItems([idle], [waiting]);
    const cards = {
      chat: {
        questions: [],
        proposals: [
          { proposalId: "p1", status: "open", createdAt: "2026-11-01T08:00:00.000Z" },
        ] as never,
      },
    };
    const loaded = mergeBotCards(items, [idle], new Map([[keyOfBot(idle), cards]]), []);
    expect(loaded.map((entry) => [entry.key, entry.proposal])).toEqual([
      [items[0]!.key, cards.chat.proposals[0]],
    ]);
    // Before the chat loads, the rows stand in.
    const notLoaded = mergeBotCards(items, [idle], new Map(), []);
    expect(notLoaded).toEqual(items);
  });

  it("keeps an open proposal's row when the loaded chat does not list that card", () => {
    const items = proposalNeedsYouItems([idle], [waiting]);
    // The chat lists only its newest cards: p1 is open but past them.
    const cards = {
      chat: {
        questions: [],
        proposals: [
          { proposalId: "p9", status: "applied", createdAt: "2026-11-02T08:00:00.000Z" },
        ] as never,
      },
    };
    const merged = mergeBotCards(items, [idle], new Map([[keyOfBot(idle), cards]]), []);
    expect(merged.map((entry) => [entry.key, entry.kind])).toEqual([[items[0]!.key, "proposal"]]);
  });
});

describe("mergeBotCards with held cards", () => {
  it("shows no open card of a Bot the server's waiting list leaves out", () => {
    const scout = shell("scout", { bot: true });
    const held = {
      questionId: "held",
      createdAt: "2026-11-01T12:00:00.000Z",
      question: "Held",
      options: [],
      status: "open",
      delivery: null,
    } as unknown as NukoBotQuestion;
    const merged = mergeBotCards(
      [],
      [scout],
      new Map([[keyOfBot(scout), { chat: { questions: [held], proposals: [] } }]]),
      [],
    );
    expect(merged).toEqual([]);
  });
});

describe("deskPendingApproval", () => {
  it("answers only the exact request the card names, never another one in the same thread", () => {
    const scout = shell("scout", { bot: true });
    const worker = shell("worker", { environment: MAC, under: "scout" });
    const pending = [{ requestId: "request-a" }, { requestId: "request-b" }];
    const forB = {
      ...item(scout, "approval", "2026-11-01T10:00:00.000Z", worker),
      requestId: "request-b" as never,
    };
    expect(deskPendingApproval(forB, pending)).toEqual({ requestId: "request-b" });
    expect(deskPendingApproval({ ...forB, requestId: "request-c" as never }, pending)).toBeNull();
    expect(
      deskPendingApproval(item(scout, "approval", "2026-11-01T10:00:00.000Z", worker), pending),
    ).toBeNull();
  });
});

describe("deskPreviewMessage", () => {
  let ordinal = 0;
  const base = (runId: string) => {
    ordinal += 1;
    return { id: `item-${ordinal}`, runId, ordinal, status: "completed" };
  };
  const user = (runId: string, extra: Record<string, unknown> = {}) => ({
    ...base(runId),
    type: "user_message",
    messageId: `m-${ordinal}`,
    createdBy: "user",
    ...extra,
  });
  const reply = (runId: string, text: string) => ({
    ...base(runId),
    type: "assistant_message",
    messageId: `a-${ordinal}`,
    text,
    streaming: false,
  });
  const long = `The venue confirmed Saturday at 7 PM for 8 people. ${"More details follow here. ".repeat(12)}`;

  it("finds the full reply to Alex the preview was cut from, past later peer and routine replies", () => {
    const items = [
      user("r1"),
      reply("r1", long),
      user("r2", { senderThreadId: "peer-bot" }),
      reply("r2", "A reply to another Bot"),
      user("r3", { scheduledTaskId: "routine-1" }),
      reply("r3", "A private routine reply"),
    ];
    expect(deskPreviewMessage(items as never, matchingPreview(long), new Set(["r1"]))).toBe(long);
  });

  it("opens the requesting Bot's full answer on Home after an owner relay", () => {
    const items = [
      user("relay", {
        messageId: "nuko-bot-reply:owner:source:recipient",
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: "peer-bot",
      }),
      reply("relay", long),
    ];
    expect(deskPreviewMessage(items as never, matchingPreview(long), new Set(["relay"]))).toBe(
      long,
    );
  });

  it("does not take a peer or routine reply, even one whose text matches the preview", () => {
    const peer = [user("r1", { senderThreadId: "peer-bot" }), reply("r1", long)];
    const routine = [user("r2", { scheduledTaskId: "routine-1" }), reply("r2", long)];
    const shown = new Set(["r3"]);
    expect(deskPreviewMessage(peer as never, matchingPreview(long), shown)).toBeNull();
    expect(deskPreviewMessage(routine as never, matchingPreview(long), shown)).toBeNull();
    expect(
      deskPreviewMessage([user("r3"), reply("r3", long)] as never, undefined, shown),
    ).toBeNull();
  });
});

describe("deskShortMachine", () => {
  it("cuts a machine label to its short host name", () => {
    expect(
      ["instabox-nuko-7f3a2", "laptop.example.ts.net", "laptop", "the Mac", undefined].map(
        deskShortMachine,
      ),
    ).toEqual(["instabox", "laptop", "laptop", "the Mac", undefined]);
  });
});

describe("deskSubline", () => {
  it("counts things and the Bots they come from, or says nothing waits", () => {
    const scout = shell("scout", { bot: true });
    const pixel = shell("pixel", { bot: true });
    expect(deskSubline([])).toEqual({ kind: "empty" });
    expect(deskSubline([{ bot: scout }, { bot: pixel }, { bot: scout }])).toEqual({
      kind: "count",
      things: 3,
      bots: 2,
    });
  });
});

describe("deskThreadTarget", () => {
  it("opens a thread directly when connected to its machine, else through the Bot's", () => {
    const thread = scopeThreadRef(MAC, ThreadId.make("worker"));
    expect(deskThreadTarget(thread, HOME, new Set([HOME, MAC]))).toEqual({
      kind: "local",
      thread,
    });
    expect(deskThreadTarget(thread, HOME, new Set([HOME]))).toEqual({
      kind: "linked",
      viaEnvironmentId: HOME,
      thread,
    });
  });
});

describe("indexOpensDesk", () => {
  it("opens the Desk only when an unarchived Bot exists", () => {
    expect(indexOpensDesk([shell("plain"), shell("gone", { bot: true, archived: true })])).toBe(
      false,
    );
    expect(indexOpensDesk([shell("plain"), shell("scout", { bot: true })])).toBe(true);
  });
});
