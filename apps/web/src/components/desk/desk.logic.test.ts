import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import {
  EnvironmentId,
  type NukoBotQuestion,
  type NukoOpenWorkItem,
  nukoBotMessagePreview,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDeskQueue,
  mergeBotCards,
  buildMovingNow,
  DESK_CONFIRMATION_FADE_MS,
  DESK_CONFIRMATION_MS,
  deskConfirmation,
  deskConfirmationPhase,
  deskDecisionKey,
  deskMovingDoing,
  deskPendingApproval,
  deskPreviewMessage,
  deskShortMachine,
  deskSubline,
  deskThreadTarget,
  indexOpensDesk,
  pruneDeskConfirmations,
} from "./desk.logic";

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
    const unreported = item(pixel, "unreported", "2026-11-01T09:00:00.000Z");
    const queue = buildDeskQueue({
      items: [message, approval, question, unreported, approval],
      groups: groupBots([scout, pixel]),
      shellByKey: shellsByKey([scout, pixel]),
    });
    expect(queue.map((entry) => entry.kind)).toEqual([
      "question",
      "approval",
      "message",
      "unreported",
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
      machineById: new Map([[HOME, "hermes-home.tail1.ts.net"]]),
    });
    expect(
      rows.map((row) => [
        row.title,
        row.machine,
        row.startedAt,
        deskMovingDoing(row)?.kind ?? null,
      ]),
    ).toEqual([
      ["worker", "hermes-home", "2026-11-01T12:00:00.000Z", null],
      ["Work remote", "the Mac", "2026-11-01T11:00:00.000Z", "stalled"],
      ["scout", "hermes-home", "2026-11-01T10:00:00.000Z", "step"],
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
        [HOME, "hermes-home"],
        [MAC, "the Mac"],
      ]),
    });
    expect(rows.map((row) => [row.title, row.machine, deskMovingDoing(row)?.kind ?? null])).toEqual(
      [
        ["linked", "the Mac", null],
        ["local", "hermes-home", "stalled"],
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

  it("lists the named open card, failed answers, proposals and suggestions of a loaded Bot in place of its summary row", () => {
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
                question("q55555", { closed: { by: "julio" } } as never),
                // Held while linked machines decide which card stands: newer than q22.
                question("q666666"),
              ],
              proposals: [
                { proposalId: "p1", status: "open", createdAt: "2026-11-01T08:00:00.000Z" },
                { proposalId: "p2", status: "applied", createdAt: "2026-11-01T08:00:00.000Z" },
              ] as never,
            },
            suggestions: [
              { proposalId: "s1", state: "pending", createdAt: "2026-11-01T07:00:00.000Z" },
              { proposalId: "s2", state: "dismissed", createdAt: "2026-11-01T07:00:00.000Z" },
            ] as never,
          },
        ],
      ]),
      [waiting(scout, "q22", 1) as never],
    );
    expect(
      merged.map((entry) => [
        entry.kind,
        entry.questionId ?? entry.proposal?.proposalId ?? entry.suggestion?.proposalId ?? null,
        entry.answerFailed ?? false,
      ]),
    ).toEqual([
      ["message", null, false],
      ["question", "q22", false],
      ["question", "q333", true],
      ["proposal", "p1", false],
      ["suggestion", "s1", false],
    ]);
  });

  it("keeps the summary row for a Bot whose chat has not loaded, and adds its suggestions", () => {
    const remiSummary = { ...item(remi, "question", "2026-11-01T10:00:00.000Z"), questionId: "r1" };
    const merged = mergeBotCards(
      [remiSummary],
      [remi],
      new Map([
        [
          keyOfBot(remi),
          {
            chat: null,
            suggestions: [
              { proposalId: "s9", state: "pending", createdAt: "2026-11-01T07:00:00.000Z" },
            ] as never,
          },
        ],
      ]),
      [],
    );
    expect(merged.map((entry) => [entry.kind, entry.key])).toEqual([
      ["question", remiSummary.key],
      ["suggestion", `suggestion:${keyOfBot(remi)}:s9`],
    ]);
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
      new Map([[keyOfBot(scout), { chat: { questions: [held], proposals: [] }, suggestions: [] }]]),
      [],
    );
    expect(merged).toEqual([]);
  });

  const card = (questionId: string, createdAt: string, held?: boolean) =>
    ({
      questionId,
      createdAt,
      question: `Question ${questionId}`,
      options: [],
      status: "open",
      answer: null,
      answeredAt: null,
      delivery: null,
      unanchored: false,
      ...(held === undefined ? {} : { held }),
    }) as unknown as NukoBotQuestion;
  const listed = (
    questions: ReadonlyArray<NukoBotQuestion>,
    newest: NukoBotQuestion | null,
  ): ReadonlyArray<string | undefined> => {
    const scout = shell("scout", { bot: true });
    return mergeBotCards(
      [],
      [scout],
      new Map([[keyOfBot(scout), { chat: { questions, proposals: [] }, suggestions: [] }]]),
      newest === null
        ? []
        : [
            {
              environmentId: scout.environmentId,
              threadId: scout.id,
              count: 1,
              since: newest.createdAt,
              failed: 0,
              newest: {
                questionId: newest.questionId,
                question: newest.question,
                createdAt: newest.createdAt,
              },
            },
          ],
    ).map((entry) => entry.questionId);
  };

  it("lists every open card the server does not mark held, whatever its waiting list names", () => {
    const older = card("older", "2026-11-01T10:00:00.000Z", false);
    const newer = card("newer", "2026-11-01T11:00:00.000Z", false);
    const held = card("held", "2026-11-01T12:00:00.000Z", true);
    expect(listed([older, newer, held], older)).toEqual(["older", "newer"]);
    expect(listed([older, newer, held], null)).toEqual(["older", "newer"]);
  });

  it("for an older server that marks no card, lists only the open card its waiting list names", () => {
    const older = card("older", "2026-11-01T10:00:00.000Z");
    const newer = card("newer", "2026-11-01T11:00:00.000Z");
    expect(listed([older, newer], older)).toEqual(["older"]);
    expect(listed([older, newer], newer)).toEqual(["newer"]);
    expect(listed([older, newer], null)).toEqual([]);
  });
});

describe("buildDeskQueue with a Bot card that relays a worker's question", () => {
  const asked = "2026-11-01T11:00:00.000Z";
  const workerAsking = (userOnly?: true) =>
    ({
      ...shell("worker", { under: "scout", question: asked }),
      source: {
        pendingRuntimeRequest: {
          id: "request-a",
          kind: "user_input",
          createdAt: undefined,
          ...(userOnly === undefined ? {} : { userOnly }),
        },
      },
    }) as unknown as EnvironmentThreadShell;
  const worker = workerAsking();
  const scout = shell("scout", {
    bot: true,
    openWork: [
      work("w", {
        threadId: worker.id,
        environmentId: HOME,
        state: "needsInput",
        changedAt: asked,
      }),
    ],
  });
  const relayCard = (requestId?: string) =>
    ({
      questionId: "relay",
      createdAt: "2026-11-01T11:05:00.000Z",
      question: "Turn on live streaming?",
      options: [{ label: "Yes" }, { label: "No" }],
      status: "open",
      answer: null,
      answeredAt: null,
      delivery: null,
      unanchored: false,
      held: false,
      ...(requestId === undefined
        ? {}
        : {
            source: {
              environmentId: HOME,
              threadId: worker.id,
              requestId: RuntimeRequestId.make(requestId),
            },
          }),
    }) as unknown as NukoBotQuestion;
  const queueWith = (questionCard: NukoBotQuestion, asking = workerAsking()) =>
    buildDeskQueue({
      items: mergeBotCards(
        [item(scout, "question", asked, asking)],
        [scout],
        new Map([
          [
            keyOfBot(scout),
            { chat: { questions: [questionCard], proposals: [] }, suggestions: [] },
          ],
        ]),
        [],
      ),
      groups: groupBots([scout, asking]),
      shellByKey: shellsByKey([scout, asking]),
    }).map((entry) => (entry.worker === null ? `card:${entry.questionId}` : "worker"));

  it("lists only the Bot's card when it relays the worker's pending request", () => {
    expect(queueWith(relayCard("request-a"))).toEqual(["card:relay"]);
  });

  it("keeps the worker's row when the card names no source", () => {
    expect(queueWith(relayCard())).toEqual(["card:relay", "worker"]);
  });

  it("keeps the worker's row when the card relays another request", () => {
    expect(queueWith(relayCard("request-b"))).toEqual(["card:relay", "worker"]);
  });

  it("keeps the worker's row while the Bot's answer on the card failed to reach it", () => {
    const failed = {
      ...relayCard("request-a"),
      status: "answered",
      answer: { option: 0 },
      answeredAt: "2026-11-01T11:10:00.000Z",
      delivery: "failed",
    } as unknown as NukoBotQuestion;
    const queue = buildDeskQueue({
      items: mergeBotCards(
        [item(scout, "question", asked, worker)],
        [scout],
        new Map([
          [keyOfBot(scout), { chat: { questions: [failed], proposals: [] }, suggestions: [] }],
        ]),
        [
          {
            environmentId: scout.environmentId,
            threadId: scout.id,
            count: 1,
            since: asked,
            failed: 1,
            newest: null,
          },
        ],
      ),
      groups: groupBots([scout, worker]),
      shellByKey: shellsByKey([scout, worker]),
    });
    expect(
      queue.map((entry) =>
        entry.worker === null ? `card:${entry.questionId}:${entry.answerFailed}` : "worker",
      ),
    ).toEqual(["card:relay:true", "worker"]);
  });

  it("keeps a user-only request's row, which only the user answers in the worker's thread", () => {
    expect(queueWith(relayCard("request-a"), workerAsking(true))).toEqual(["card:relay", "worker"]);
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

  it("finds the full reply to Julio the preview was cut from, past later peer and routine replies", () => {
    const items = [
      user("r1"),
      reply("r1", long),
      user("r2", { senderThreadId: "peer-bot" }),
      reply("r2", "A reply to another Bot"),
      user("r3", { scheduledTaskId: "routine-1" }),
      reply("r3", "A private routine reply"),
    ];
    expect(deskPreviewMessage(items as never, matchingPreview(long))).toBe(long);
  });

  it("does not take a peer or routine reply, even one whose text matches the preview", () => {
    const peer = [user("r1", { senderThreadId: "peer-bot" }), reply("r1", long)];
    const routine = [user("r2", { scheduledTaskId: "routine-1" }), reply("r2", long)];
    expect(deskPreviewMessage(peer as never, matchingPreview(long))).toBeNull();
    expect(deskPreviewMessage(routine as never, matchingPreview(long))).toBeNull();
    expect(deskPreviewMessage([user("r3"), reply("r3", long)] as never, undefined)).toBeNull();
  });
});

describe("deskShortMachine", () => {
  it("cuts a machine label to its short host name", () => {
    expect(
      ["instabox-nuko-7f3a2", "hermes-home.tail1.ts.net", "buypower", "the Mac", undefined].map(
        deskShortMachine,
      ),
    ).toEqual(["instabox", "hermes-home", "buypower", "the Mac", undefined]);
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
