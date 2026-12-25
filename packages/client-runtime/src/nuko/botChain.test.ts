import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoQuestionsWaiting } from "@t3tools/contracts/nuko/botChat";
import type { NukoBotNotifications } from "@t3tools/contracts/nuko/notifications";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { groupBots } from "../state/threadGrouping.ts";
import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import {
  NUKO_BOT_APPROVAL_GRACE_MS,
  type NukoBotWorkerRequest,
  nukoBotTreeOf,
  nukoDismissMessageVisit,
  nukoLinkedWorkerApprovalItems,
  nukoMachineToolsState,
  nukoNeedsYou,
  nukoQuestionsWaitingOn,
  nukoWorkerApprovalItems,
} from "./botChain.ts";

function shell(
  id: string,
  options: {
    readonly environment?: string;
    readonly bot?: {
      readonly reportsTo?: string;
      readonly chief?: true;
      readonly asked?: Readonly<Record<string, string>>;
    };
    readonly under?: string;
    readonly approval?: boolean;
    readonly question?: boolean;
    readonly guests?: number;
    readonly requestedAt?: string;
    readonly updatedAt?: string;
    readonly messagedAt?: string;
    readonly lastVisitedAt?: string | null;
    readonly notifications?: NukoBotNotifications;
  } = {},
): EnvironmentThreadShell {
  const pending = options.approval === true || options.question === true;
  return {
    id: ThreadId.make(id),
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    environmentId: EnvironmentId.make(options.environment ?? "home"),
    title: id,
    groupedUnderThreadId: options.under === undefined ? null : ThreadId.make(options.under),
    botConfig:
      options.bot === undefined
        ? null
        : {
            enabled: true,
            muteChildren: false,
            ...(options.messagedAt === undefined ? {} : { messagedAt: options.messagedAt }),
            ...(options.notifications === undefined
              ? {}
              : { notifications: options.notifications }),
            ...(options.bot.chief === true ? { chief: true } : {}),
            ...(options.bot.reportsTo === undefined
              ? {}
              : { reportsTo: ThreadId.make(options.bot.reportsTo) }),
            ...(options.bot.asked === undefined
              ? {}
              : {
                  approvalQuestions: Object.entries(options.bot.asked).map(([worker, askedAt]) => ({
                    threadId: ThreadId.make(worker),
                    requestId: `request-${worker}`,
                    question: `Allow ${worker}? Yes / No`,
                    askedAt,
                  })),
                }),
          },
    settledOverride: null,
    archivedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: options.updatedAt ?? "2026-11-01T00:00:00.000Z",
    hasPendingApprovals: options.approval === true,
    hasPendingUserInput: options.question === true,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: options.guests ?? 0,
    lastVisitedAt:
      options.lastVisitedAt === undefined ? "2026-11-01T12:00:00.000Z" : options.lastVisitedAt,
    runtime: null,
    source: {
      pendingRuntimeRequest: pending
        ? {
            kind: options.approval === true ? "command" : "user_input",
            createdAt: DateTime.makeUnsafe(options.requestedAt ?? "2026-11-01T00:00:00.000Z"),
          }
        : null,
    },
  } as unknown as EnvironmentThreadShell;
}

const NOW = Date.parse("2026-11-28T10:00:00.000Z");

function request(
  bot: string,
  worker: string,
  createdAt: string,
  options: {
    readonly requestId?: string;
    readonly kind?: string;
    readonly decisions?: ReadonlyArray<string>;
  } = {},
): NukoBotWorkerRequest {
  return {
    botKey: scopedThreadKey(scopeThreadRef(EnvironmentId.make("home"), ThreadId.make(bot))),
    request: {
      thread: { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make(worker) },
      title: worker,
      approval: {
        requestId: RuntimeRequestId.make(options.requestId ?? `request-${worker}`),
        requestKind: (options.kind ?? "command") as never,
        createdAt,
        responseCapability: "live",
        ...(options.decisions === undefined
          ? {}
          : {
              options: options.decisions.map((decision) => ({
                decision: decision as never,
                label: decision,
              })),
            }),
      },
    },
  };
}

describe("nukoNeedsYou", () => {
  it("lists waiting items across Bots in arrival order, honors muted messages, and excludes inherited children", () => {
    const groups = groupBots([
      shell("nico", {
        bot: { chief: true },
        question: true,
        requestedAt: "2026-11-02T00:00:00.000Z",
        updatedAt: "2026-11-09T00:00:00.000Z",
      }),
      shell("ada", {
        bot: { reportsTo: "nico", asked: { "force-push": "2026-11-07T00:00:00.000Z" } },
      }),
      shell("bea", { bot: {}, messagedAt: "2026-11-05T00:00:00.000Z", lastVisitedAt: null }),
      shell("old-news", { bot: {}, messagedAt: "2026-11-01T06:00:00.000Z" }),
      shell("quiet", {
        bot: {},
        messagedAt: "2026-11-05T00:00:00.000Z",
        notifications: { message: "off" },
      }),
      shell("fix-login", { under: "ada", approval: true, requestedAt: "2026-11-03T00:00:00.000Z" }),
      shell("force-push", {
        under: "ada",
        approval: true,
        requestedAt: "2026-11-03T12:00:00.000Z",
      }),
      shell("guest-chat", { under: "ada", guests: 1, updatedAt: "2026-11-04T00:00:00.000Z" }),
      shell("pick-fixture", {
        under: "ada",
        question: true,
        requestedAt: "2026-11-06T00:00:00.000Z",
      }),
    ]);
    expect(
      nukoNeedsYou(
        groups,
        [],
        nukoWorkerApprovalItems(
          groups,
          [request("ada", "force-push", "2026-11-03T12:00:00.000Z")],
          NOW,
        ).items,
      ).map((item) => [item.bot.id, item.worker?.id ?? null, item.kind, item.question ?? null]),
    ).toEqual([
      ["ada", "force-push", "approval", "Allow force-push? Yes / No"],
      ["ada", "pick-fixture", "question", null],
      ["bea", null, "message", null],
      ["ada", "guest-chat", "guest", null],
      ["nico", null, "question", null],
    ]);

    // Subagent child inheriting chief config is deduplicated, and pendingSubagentRequest surfaces on chief.
    const chief = shell("Chief", { bot: { chief: true }, messagedAt: "2026-11-30T05:07:13.000Z" });
    const child = {
      ...chief,
      id: ThreadId.make("secret-tool"),
      lineage: {
        parentThreadId: chief.id,
        rootThreadId: chief.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const chiefGroups = groupBots([child, chief]);
    expect(chiefGroups.bots.map(({ id }) => id)).toEqual([chief.id]);
    expect(nukoBotTreeOf([child, chief]).map(({ bot, depth }) => [bot.id, depth])).toEqual([
      [chief.id, 0],
    ]);
    expect(nukoNeedsYou(chiefGroups).map(({ bot, kind }) => [bot.id, kind])).toEqual([
      [chief.id, "message"],
    ]);
    expect(
      nukoNeedsYou(
        groupBots([child, { ...chief, pendingSubagentRequest: "user_input" as const }]),
      ).map(({ bot, kind }) => [bot.id, kind]),
    ).toEqual([[chief.id, "question"]]);
  });

  it("dismisses a Bot's message by reading its chat up to it, and lists a newer message again", () => {
    const bea = shell("bea", {
      bot: {},
      messagedAt: "2026-11-05T00:00:00.000Z",
      lastVisitedAt: null,
    });
    const [message] = nukoNeedsYou(groupBots([bea]));
    const visit = nukoDismissMessageVisit(message!);
    expect(visit).toEqual({
      environmentId: bea.environmentId,
      input: { threadId: bea.id, visitedAt: "2026-11-05T00:00:00.000Z" },
    });
    const read = { ...bea, lastVisitedAt: visit!.input.visitedAt };
    expect(nukoNeedsYou(groupBots([read]))).toEqual([]);
    const newer = {
      ...read,
      botConfig: { ...read.botConfig!, messagedAt: "2026-11-05T00:00:01.000Z" },
    };
    expect(nukoNeedsYou(groupBots([newer])).map(({ kind }) => kind)).toEqual(["message"]);
    const asks = shell("asks", { bot: {}, question: true });
    expect(nukoDismissMessageVisit(nukoNeedsYou(groupBots([asks]))[0]!)).toBeNull();
  });

  it("includes toolsNeedYou counts and per-machine question cards (including failed delivery)", () => {
    const broken = shell("broken", { bot: {}, question: true });
    const withTools = {
      ...broken,
      botConfig: {
        ...broken.botConfig!,
        toolsNeedYou: { count: 2, since: "2026-11-03T00:00:00.000Z" },
      },
    } as EnvironmentThreadShell;
    expect(nukoNeedsYou(groupBots([withTools])).map((i) => [i.kind, i.toolsCount ?? null])).toEqual(
      [
        ["tools", 2],
        ["question", null],
      ],
    );

    const nico = shell("nico", { bot: {} });
    const waiting = {
      threadId: nico.id,
      count: 2,
      failed: 0,
      since: "2026-12-03T10:00:00.000Z",
      newest: {
        questionId: "q2",
        question: "Merge #12?",
        createdAt: "2026-12-03T11:00:00.000Z",
      } as {
        questionId: string;
        question: string;
        createdAt: string;
      } | null,
    };
    const listed = (
      bots: ReadonlyArray<
        typeof waiting & Pick<NukoQuestionsWaiting, "failedCard" | "failedCards">
      >,
      envId = nico.environmentId,
    ) =>
      nukoNeedsYou(groupBots([nico]), [], [], nukoQuestionsWaitingOn(envId, bots)).map((i) => [
        i.bot.id,
        i.kind,
        i.question ?? null,
        i.answerFailed ?? false,
        i.questionId ?? null,
      ]);
    expect(listed([waiting])).toEqual([["nico", "question", "Merge #12?", false, "q2"]]);
    expect(
      listed([
        {
          ...waiting,
          count: 1,
          failed: 1,
          newest: null,
          failedCard: { questionId: "q-failed", question: "Retry deploy?" },
        },
      ]),
    ).toEqual([["nico", "question", "Retry deploy?", true, "q-failed"]]);
    const open = ["nico", "question", "Merge #12?", false, "q2"];
    const failed = (questionId: string, question: string, answeredAt: string) => ({
      questionId,
      question,
      answeredAt,
    });
    expect(
      listed([
        {
          ...waiting,
          count: 4,
          failed: 2,
          failedCards: [
            failed("q-failed", "Retry deploy?", "2026-12-03T12:00:00.000Z"),
            failed("q-older", "Refund order 41?", "2026-12-03T09:00:00.000Z"),
          ],
        },
      ]),
    ).toEqual([
      ["nico", "question", "Retry deploy?", true, "q-failed"],
      open,
      ["nico", "question", "Refund order 41?", true, "q-older"],
    ]);
    expect(listed([{ ...waiting, failed: 1 }])).toEqual([
      open,
      ["nico", "question", null, true, null],
    ]);
    expect(listed([waiting], EnvironmentId.make("environment-other"))).toEqual([]);
  });

  it("lists work only the owner can finish by what it waits for, and lets a Bot's question card stand for its own wait", () => {
    const waitsOnOwner = (
      thread: EnvironmentThreadShell,
      description: string | undefined,
      at: string,
    ): EnvironmentThreadShell => ({
      ...thread,
      hasPendingUserInput: true,
      pendingUserInputAt: at,
      pendingBackgroundTasks: [
        { kind: "command", taskId: "dev-server" },
        {
          kind: "command",
          taskId: `${thread.id}-wait`,
          ...(description === undefined ? {} : { description }),
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: at,
        },
      ],
    });
    const jwc = waitsOnOwner(
      shell("jwc", { bot: {}, messagedAt: "2026-12-17T19:20:00.000Z", lastVisitedAt: null }),
      "Wait for Julio's first answer in the close-out handout",
      "2026-12-17T19:25:00.000Z",
    );
    const login = waitsOnOwner(
      shell("acme-login", { under: "jwc" }),
      "Sign the acme CLI in",
      "2026-12-17T19:10:00.000Z",
    );
    const quiet = waitsOnOwner(shell("quiet", { bot: {} }), undefined, "2026-12-17T19:00:00.000Z");
    const rows = (cards: Parameters<typeof nukoQuestionsWaitingOn>[1] = []) =>
      nukoNeedsYou(
        groupBots([jwc, login, quiet]),
        [],
        [],
        nukoQuestionsWaitingOn(jwc.environmentId, cards),
      ).map((item) => [
        item.bot.id,
        item.worker?.id ?? null,
        item.kind,
        item.waitingOn ?? item.question ?? null,
        item.since,
      ]);
    expect(rows()).toEqual([
      [
        "jwc",
        null,
        "action",
        "Wait for Julio's first answer in the close-out handout",
        "2026-12-17T19:25:00.000Z",
      ],
      ["jwc", "acme-login", "action", "Sign the acme CLI in", "2026-12-17T19:10:00.000Z"],
      ["quiet", null, "action", null, "2026-12-17T19:00:00.000Z"],
    ]);
    expect(
      rows([
        {
          threadId: jwc.id,
          count: 1,
          failed: 0,
          since: "2026-12-17T19:24:00.000Z",
          newest: {
            questionId: "q1",
            question: "Close out the season?",
            createdAt: "2026-12-17T19:24:00.000Z",
          },
        },
      ]),
    ).toEqual([
      ["jwc", null, "question", "Close out the season?", "2026-12-17T19:24:00.000Z"],
      ["jwc", null, "message", null, "2026-12-17T19:20:00.000Z"],
      ["jwc", "acme-login", "action", "Sign the acme CLI in", "2026-12-17T19:10:00.000Z"],
      ["quiet", null, "action", null, "2026-12-17T19:00:00.000Z"],
    ]);
    expect(
      rows([
        {
          threadId: jwc.id,
          count: 0,
          failed: 1,
          since: "2026-12-17T19:24:00.000Z",
          newest: null,
          failedCard: { questionId: "q0", question: "Close out the season?" },
        },
      ]).slice(0, 2),
    ).toEqual([
      [
        "jwc",
        null,
        "action",
        "Wait for Julio's first answer in the close-out handout",
        "2026-12-17T19:25:00.000Z",
      ],
      ["jwc", null, "question", "Close out the season?", "2026-12-17T19:24:00.000Z"],
    ]);
    const asks = {
      ...waitsOnOwner(
        shell("asks", { bot: {}, question: true }),
        "Sign in",
        "2026-12-17T19:00:00.000Z",
      ),
    };
    expect(nukoNeedsYou(groupBots([asks])).map(({ kind }) => kind)).toEqual(["question"]);
  });

  it("leaves work a Bot ended unreported to the Bot, listing only its message", () => {
    const nico = shell("nico", {
      bot: {},
      messagedAt: "2026-11-29T12:00:00.000Z",
      lastVisitedAt: null,
    });
    const bot = {
      ...nico,
      botConfig: {
        ...nico.botConfig!,
        openWork: [
          {
            id: "late",
            title: "Build the app",
            threadId: ThreadId.make("build"),
            state: "ended" as const,
            outcome: "completed" as const,
            startedAt: "2026-11-29T10:00:00.000Z",
            changedAt: "2026-11-29T11:00:00.000Z",
            unreported: true as const,
            listedAt: "2026-11-29T12:00:00.000Z",
          },
        ],
      },
    } as EnvironmentThreadShell;
    expect(nukoNeedsYou(groupBots([bot])).map(({ kind }) => kind)).toEqual(["message"]);
  });
});

describe("nukoMachineToolsState", () => {
  const base = {
    environmentId: EnvironmentId.make("environment-standby"),
    reachable: false,
    awaitingApproval: false,
    linksOff: false,
    reason: "It can't be reached now.",
    checkedAt: "2026-12-02T06:00:00.000Z" as string | null,
    driver: "codex" as string | null,
    checks: [
      { kind: "mcpServer", name: "linear", status: "missing", state: "needsSignIn", detail: "" },
    ] as const,
  };
  it.each([
    ["checking", null, { kind: "checking" }],
    [
      "unreachable with cache",
      base,
      { kind: "unreachable", lastCheckedAt: base.checkedAt, missing: 1 },
    ],
    [
      "unreachable never checked",
      { ...base, checkedAt: null, checks: [] },
      { kind: "unreachable", lastCheckedAt: null },
    ],
    [
      "live",
      { ...base, reachable: true, reason: null },
      { kind: "live", checkedAt: base.checkedAt, missing: 1 },
    ],
    [
      "awaitingApproval",
      { ...base, awaitingApproval: true, checkedAt: null, checks: [] },
      { kind: "awaitingApproval" },
    ],
    [
      "linksOff",
      { ...base, linksOff: true, reason: "Acme turned off linked environments." },
      {
        kind: "linksOff",
        lastCheckedAt: base.checkedAt,
        reason: "Acme turned off linked environments.",
        missing: 1,
      },
    ],
  ] as const)("%s", (_label, input, expected) => {
    expect(nukoMachineToolsState(input)).toMatchObject(expected);
  });
});

describe("nukoWorkerApprovalItems", () => {
  const groups = groupBots([
    shell("ada", { bot: { asked: { "force-push": "2026-11-28T09:59:00.000Z" } } }),
    shell("force-push", { under: "ada", approval: true }),
    shell("run-tests", { under: "ada", approval: true }),
  ]);
  const rows = (requests: ReadonlyArray<NukoBotWorkerRequest>, now = NOW) =>
    nukoWorkerApprovalItems(groups, requests, now);

  it("matches asked approvals strictly by requestId and only offers Yes for one-time accept", () => {
    const fresh = "2026-11-28T09:59:30.000Z";
    expect(rows([request("ada", "force-push", fresh)]).items).toMatchObject([
      {
        worker: { id: "force-push" },
        question: "Allow force-push? Yes / No",
        since: "2026-11-28T09:59:00.000Z",
        approval: { requestId: "request-force-push", live: true, yes: true, no: true },
      },
    ]);
    expect(rows([request("ada", "force-push", fresh, { requestId: "request-b" })]).items).toEqual(
      [],
    );
    expect(rows([]).items).toEqual([]);
    expect(
      rows([request("ada", "force-push", fresh, { decisions: ["acceptForSession", "decline"] })])
        .items[0]?.approval,
    ).toMatchObject({ yes: false, no: true });
  });

  it("surfaces unhandled approvals after grace expires, and person-targeted approvals immediately", () => {
    const createdAt = "2026-11-28T09:58:00.000Z";
    const waiting = rows([request("ada", "run-tests", createdAt)]);
    expect(waiting.items).toEqual([]);
    expect(waiting.nextChangeAt).toBe(Date.parse(createdAt) + NUKO_BOT_APPROVAL_GRACE_MS);

    const due = rows([request("ada", "run-tests", createdAt)], waiting.nextChangeAt!);
    expect(due.items).toMatchObject([
      { worker: { id: "run-tests" }, kind: "approval", surfacedAt: waiting.nextChangeAt },
    ]);
    expect(due.items[0]?.question).toBeUndefined();

    const person = rows([request("ada", "run-tests", createdAt, { kind: "mcp-elicitation" })]);
    expect(person.items).toHaveLength(1);
    expect(person.items[0]?.surfacedAt).toBe(Date.parse(createdAt));
  });
});

describe("nukoLinkedWorkerApprovalItems", () => {
  const mac = EnvironmentId.make("mac");
  const release = ThreadId.make("release");
  const askedAt = "2026-11-28T09:59:00.000Z";
  const bot = (
    state: "running" | "needsInput" | "ended" = "needsInput",
  ): EnvironmentThreadShell => {
    const ada = shell("ada", { bot: {} });
    return {
      ...ada,
      botConfig: {
        ...ada.botConfig!,
        openWork: [
          {
            id: "work-1",
            environmentId: mac,
            machine: "the Mac",
            threadId: release,
            title: "Release",
            state,
            startedAt: askedAt,
            changedAt: askedAt,
          },
        ],
        approvalQuestions: [
          {
            environmentId: mac,
            threadId: release,
            requestId: RuntimeRequestId.make("asked"),
            question: "Push to main? Yes / No",
            askedAt,
          },
        ],
      },
    };
  };
  const worker = (requestId: string, createdAt = askedAt): EnvironmentThreadShell => {
    const waiting = shell("release", {
      environment: "mac",
      approval: true,
      requestedAt: createdAt,
    });
    return {
      ...waiting,
      source: {
        ...waiting.source,
        pendingRuntimeRequest: {
          ...waiting.source.pendingRuntimeRequest!,
          id: RuntimeRequestId.make(requestId),
        },
      },
    };
  };
  const rows = (shells: ReadonlyArray<EnvironmentThreadShell>, now = NOW) =>
    nukoLinkedWorkerApprovalItems(groupBots(shells), shells, now);
  const asked = {
    kind: "approval",
    requestId: "asked",
    question: "Push to main? Yes / No",
    since: askedAt,
    machine: "the Mac",
  };

  it("lists what the Bot asked about once, with or without a connection to the worker's machine", () => {
    expect(rows([bot()]).items).toMatchObject([
      { ...asked, worker: null, work: { thread: { environmentId: mac, threadId: release } } },
    ]);
    expect(rows([bot(), worker("asked")]).items).toMatchObject([
      { ...asked, worker: { id: "release" } },
    ]);
    expect(rows([bot("ended")]).items).toEqual([]);
  });

  it("keeps it listed when the Bot has more open work than its shell carries", () => {
    const ada = bot();
    const { openWork: _dropped, ...config } = ada.botConfig!;
    expect(rows([{ ...ada, botConfig: { ...config, openWorkHidden: 1 } }]).items).toMatchObject([
      { kind: "approval", requestId: "asked", work: { thread: { threadId: release } } },
    ]);
    expect(rows([{ ...ada, botConfig: config }]).items).toEqual([]);
  });

  it("keeps it listed when the worker raises another approval, which waits for the Bot first", () => {
    const shells = [bot(), worker("another")];
    const waiting = rows(shells);
    expect(waiting.items).toMatchObject([asked]);
    expect(waiting.nextChangeAt).toBe(Date.parse(askedAt) + NUKO_BOT_APPROVAL_GRACE_MS);
    expect(rows(shells, waiting.nextChangeAt!).items.map((item) => item.requestId)).toEqual([
      "asked",
      "another",
    ]);
  });
});
