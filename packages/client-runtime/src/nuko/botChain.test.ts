import {
  EnvironmentId,
  type NukoBotNotifications,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { groupBots } from "../state/threadGrouping.ts";
import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import {
  NUKO_BOT_APPROVAL_GRACE_MS,
  type NukoBotWorkerRequest,
  nukoBotToolFixButton,
  nukoBotToolSecretName,
  nukoBotToolsInspectionKey,
  nukoBotTreeOf,
  nukoMachineToolsState,
  nukoNeedsYou,
  nukoQuestionsWaitingOn,
  nukoUnreportedWork,
  nukoWorkerApprovalItems,
} from "./botChain.ts";

function shell(
  id: string,
  options: {
    readonly environment?: string;
    readonly bot?: {
      readonly reportsTo?: string;
      readonly chief?: true;
      /** Workers whose approval the Bot asked the user about, with when it asked. */
      readonly asked?: Readonly<Record<string, string>>;
    };
    readonly under?: string;
    readonly approval?: boolean;
    readonly question?: boolean;
    readonly guests?: number;
    /** When its pending request arrived. */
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

const order = (bots: ReadonlyArray<EnvironmentThreadShell>) =>
  nukoBotTreeOf(bots).map(({ bot, depth }) => [bot.id, depth]);

describe("nukoBotTreeOf", () => {
  it("keeps the given order when no Bot reports to another", () => {
    expect(
      order([
        shell("b", { bot: {} }),
        shell("v", { bot: {}, environment: "vps" }),
        shell("a", { bot: {} }),
      ]),
    ).toEqual([
      ["b", 0],
      ["v", 0],
      ["a", 0],
    ]);
  });

  it("nests each Bot under its manager on its own machine", () => {
    expect(
      order([
        shell("ada", {
          bot: { reportsTo: "nico", asked: { "force-push": "2026-11-07T00:00:00.000Z" } },
        }),
        shell("far", { bot: {}, environment: "vps" }),
        shell("nico", { bot: { chief: true } }),
      ]),
    ).toEqual([
      ["far", 0],
      ["nico", 0],
      ["ada", 1],
    ]);
  });
});

describe("nukoNeedsYou", () => {
  it("lists what waits on the user across Bots, by when it arrived, naming each Bot", () => {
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
      // Never opened: its first message is unread.
      shell("bea", { bot: {}, messagedAt: "2026-11-05T00:00:00.000Z", lastVisitedAt: null }),
      shell("old-news", { bot: {}, messagedAt: "2026-11-01T06:00:00.000Z" }),
      shell("fix-login", {
        under: "ada",
        approval: true,
        requestedAt: "2026-11-03T00:00:00.000Z",
        updatedAt: "2026-11-10T00:00:00.000Z",
      }),
      // A worker's approval is its Bot's to answer, until the Bot asks the user about it.
      shell("force-push", {
        under: "ada",
        approval: true,
        requestedAt: "2026-11-03T12:00:00.000Z",
      }),
      shell("guest-chat", { under: "ada", guests: 1, updatedAt: "2026-11-04T00:00:00.000Z" }),
      // A worker's question notifies Julio, so it is listed too.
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
  });

  it("leaves out a message Julio turned off for that Bot, never what waits on him", () => {
    const groups = groupBots([
      shell("quiet", {
        bot: {},
        messagedAt: "2026-11-05T00:00:00.000Z",
        notifications: { message: "off" },
      }),
      shell("asks", {
        bot: {},
        question: true,
        notifications: { message: "off", question: "list" },
      }),
    ]);
    expect(nukoNeedsYou(groups).map((item) => [item.bot.id, item.kind])).toEqual([
      ["asks", "question"],
    ]);
  });
});

describe("a Bot whose own tools need the user", () => {
  it("is one item next to what else it waits on, with how many need the user", () => {
    const broken = shell("broken", { bot: {}, question: true });
    const withTools = {
      ...broken,
      botConfig: {
        ...broken.botConfig!,
        toolsNeedYou: { count: 2, since: "2026-11-03T00:00:00.000Z" },
      },
    } as EnvironmentThreadShell;
    expect(
      nukoNeedsYou(groupBots([withTools])).map((item) => [item.kind, item.toolsCount ?? null]),
    ).toEqual([
      ["tools", 2],
      ["question", null],
    ]);
  });
});

describe("a Bot's question cards", () => {
  it("are one item per Bot, read from the cards that wait on its own machine", () => {
    const nico = shell("nico", { bot: {} });
    const newest = {
      questionId: "q2",
      question: "Merge #12?",
      createdAt: "2026-12-03T11:00:00.000Z",
    };
    const waiting = {
      threadId: nico.id,
      count: 2,
      failed: 0,
      since: "2026-12-03T10:00:00.000Z",
      newest: newest as typeof newest | null,
    };
    const groups = groupBots([nico]);
    const listed = (bots: ReadonlyArray<typeof waiting>, environmentId = nico.environmentId) =>
      nukoNeedsYou(groups, [], [], nukoQuestionsWaitingOn(environmentId, bots)).map((item) => [
        item.bot.id,
        item.kind,
        item.since,
        item.question ?? null,
        item.answerFailed ?? false,
      ]);
    expect(listed([waiting])).toEqual([
      ["nico", "question", "2026-12-03T10:00:00.000Z", "Merge #12?", false],
    ]);
    // Only an answer that did not reach the Bot waits: the row says so, not "asks you something".
    expect(listed([{ ...waiting, count: 1, failed: 1, newest: null }])).toEqual([
      ["nico", "question", "2026-12-03T10:00:00.000Z", null, true],
    ]);
    expect(listed([waiting], EnvironmentId.make("environment-other"))).toEqual([]);
  });
});

describe("another machine's chip", () => {
  const standby = EnvironmentId.make("environment-standby");
  const needsSignIn = {
    kind: "mcpServer",
    name: "linear",
    status: "missing",
    state: "needsSignIn",
    detail: "Sign in on Codex.",
  } as const;

  it("shows the last answer and when it came while the machine can't be reached", () => {
    expect(
      nukoMachineToolsState({
        environmentId: standby,
        reachable: false,
        awaitingApproval: false,
        linksOff: false,
        reason: "It can't be reached now.",
        checkedAt: "2026-12-02T06:00:00.000Z",
        driver: "codex",
        checks: [needsSignIn],
      }),
    ).toEqual({
      kind: "unreachable",
      lastCheckedAt: "2026-12-02T06:00:00.000Z",
      reason: "It can't be reached now.",
      missing: 1,
    });
  });

  it("says it never answered when the home kept no answer, and live once it does", () => {
    const never = {
      environmentId: standby,
      reachable: false,
      awaitingApproval: false,
      linksOff: false,
      reason: "It can't be reached now.",
      checkedAt: null,
      driver: null,
      checks: [],
    };
    expect(nukoMachineToolsState(never)).toMatchObject({
      kind: "unreachable",
      lastCheckedAt: null,
    });
    expect(
      nukoMachineToolsState({
        ...never,
        reachable: true,
        reason: null,
        checkedAt: "2026-12-02T08:00:00.000Z",
        checks: [needsSignIn],
      }),
    ).toEqual({ kind: "live", checkedAt: "2026-12-02T08:00:00.000Z", missing: 1 });
    expect(nukoMachineToolsState(null)).toEqual({ kind: "checking" });
  });

  it("waits for approval, not for the machine, when it answers but its owner hasn't approved", () => {
    expect(
      nukoMachineToolsState({
        environmentId: standby,
        reachable: false,
        awaitingApproval: true,
        linksOff: false,
        reason: "Its owner hasn't approved this Bot there yet.",
        checkedAt: null,
        driver: null,
        checks: [],
      }),
    ).toEqual({ kind: "awaitingApproval" });
  });

  it("says Linked environments is off on the home, with the last answer's time", () => {
    expect(
      nukoMachineToolsState({
        environmentId: standby,
        reachable: false,
        awaitingApproval: false,
        linksOff: true,
        reason: "Linked environments is off on this machine. Turn it on in Settings → Labs.",
        checkedAt: "2026-12-02T06:00:00.000Z",
        driver: "codex",
        checks: [needsSignIn],
      }),
    ).toEqual({ kind: "linksOff", lastCheckedAt: "2026-12-02T06:00:00.000Z", missing: 1 });
  });
});

describe("nukoUnreportedWork", () => {
  it("lists only ended work the server moved to Julio's list, opening its own thread", () => {
    const item = {
      title: "Build the app",
      threadId: ThreadId.make("build"),
      startedAt: "2026-11-29T10:00:00.000Z",
      changedAt: "2026-11-29T11:00:00.000Z",
    };
    const nico = shell("nico", { bot: {} });
    const bot = {
      ...nico,
      botConfig: {
        ...nico.botConfig!,
        openWork: [
          { ...item, id: "late", state: "ended" as const, unreported: true as const },
          { ...item, id: "fresh", state: "ended" as const },
          {
            ...item,
            id: "remote",
            state: "ended" as const,
            unreported: true as const,
            environmentId: EnvironmentId.make("builder"),
          },
          { ...item, id: "running", state: "running" as const },
        ],
      },
    };
    const quiet = { ...bot, botConfig: { ...bot.botConfig, notifications: { message: "off" } } };
    // A Bot whose messages are off keeps its unreported work on its own page only.
    expect(nukoUnreportedWork(groupBots([quiet as typeof bot]))).toEqual([]);
    expect(
      nukoUnreportedWork(groupBots([bot])).map((entry) => [entry.kind, entry.openWork?.thread]),
    ).toEqual([
      ["unreported", scopeThreadRef(EnvironmentId.make("home"), ThreadId.make("build"))],
      ["unreported", scopeThreadRef(EnvironmentId.make("builder"), ThreadId.make("build"))],
    ]);
  });
});

const NOW = Date.parse("2026-11-28T10:00:00.000Z");

/** An open approval of `worker`, grouped under `bot`, as the Bot's request atom reports it. */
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

describe("nukoWorkerApprovalItems", () => {
  const groups = groupBots([
    shell("ada", { bot: { asked: { "force-push": "2026-11-28T09:59:00.000Z" } } }),
    shell("force-push", { under: "ada", approval: true }),
    shell("run-tests", { under: "ada", approval: true }),
  ]);
  const rows = (requests: ReadonlyArray<NukoBotWorkerRequest>, now = NOW) =>
    nukoWorkerApprovalItems(groups, requests, now);

  it("5. shows the Bot's question only on the request it asked about, and answers that one", () => {
    const fresh = "2026-11-28T09:59:30.000Z";
    expect(rows([request("ada", "force-push", fresh)]).items).toMatchObject([
      {
        worker: { id: "force-push" },
        question: "Allow force-push? Yes / No",
        since: "2026-11-28T09:59:00.000Z",
        approval: { requestId: "request-force-push", live: true },
      },
    ]);
    // A later request on the same worker is not the one the Bot asked about.
    expect(rows([request("ada", "force-push", fresh, { requestId: "request-b" })]).items).toEqual(
      [],
    );
    // Once the asked request is no longer pending, nothing shows its question.
    expect(rows([]).items).toEqual([]);
  });

  it("offers Yes only when the request has a one-time accept", () => {
    const fresh = "2026-11-28T09:59:30.000Z";
    expect(rows([request("ada", "force-push", fresh)]).items[0]?.approval).toMatchObject({
      yes: true,
      no: true,
    });
    // Kiro's "always allow" alone: Julio answers it on the worker, with its own label.
    expect(
      rows([request("ada", "force-push", fresh, { decisions: ["acceptForSession", "decline"] })])
        .items[0]?.approval,
    ).toMatchObject({ yes: false, no: true });
  });

  it("6. shows an approval the Bot has not handled once its time runs out, and not before", () => {
    const createdAt = "2026-11-28T09:58:00.000Z";
    const waiting = rows([request("ada", "run-tests", createdAt)]);
    expect(waiting.items).toEqual([]);
    expect(waiting.nextChangeAt).toBe(Date.parse(createdAt) + NUKO_BOT_APPROVAL_GRACE_MS);
    const due = rows([request("ada", "run-tests", createdAt)], waiting.nextChangeAt!);
    expect(due.items).toMatchObject([{ worker: { id: "run-tests" }, kind: "approval" }]);
    expect(due.items[0]?.question).toBeUndefined();
    expect(due.items[0]?.surfacedAt).toBe(waiting.nextChangeAt);
    // An approval meant for a person never waits on the Bot, and surfaced when it arrived.
    const person = rows([request("ada", "run-tests", createdAt, { kind: "mcp-elicitation" })]);
    expect(person.items).toHaveLength(1);
    expect(person.items[0]?.surfacedAt).toBe(Date.parse(createdAt));
  });
});

it("lists only the chief Bot and its unread message when a child inherited both", () => {
  const chief = shell("Nico", { bot: { chief: true }, messagedAt: "2026-11-30T05:07:13.000Z" });
  const child = {
    ...chief,
    id: ThreadId.make("secret-tool"),
    title: "t3-code/request_secret",
    lineage: {
      parentThreadId: chief.id,
      rootThreadId: chief.id,
      relationshipToParent: "subagent" as const,
    },
  };
  const waitingChief = { ...chief, pendingSubagentRequest: "user_input" as const };
  const groups = groupBots([child, chief]);
  expect(groups.bots.map(({ id }) => id)).toEqual([chief.id]);
  expect(order([child, chief])).toEqual([[chief.id, 0]]);
  expect(nukoNeedsYou(groups).map(({ bot, kind }) => [bot.id, kind])).toEqual([
    [chief.id, "message"],
  ]);
  expect(
    nukoNeedsYou(groupBots([child, waitingChief])).map(({ bot, kind }) => [bot.id, kind]),
  ).toEqual([[chief.id, "question"]]);
});

it("re-reads a Bot's tools after a status change or a save of its names, provider or home", () => {
  const nico = shell("nico", { bot: {} });
  const withConfig = (botConfig: object, modelSelection = { instanceId: "claude", model: "a" }) =>
    ({ ...nico, botConfig: { ...nico.botConfig, ...botConfig }, modelSelection }) as never;
  const base = withConfig({ tools: { secrets: ["A"] } });
  const key = nukoBotToolsInspectionKey(base);
  expect(nukoBotToolsInspectionKey(withConfig({ tools: { secrets: ["A"] } }))).toBe(key);
  for (const changed of [
    withConfig({ tools: { secrets: ["A"] }, toolsNeedYou: { count: 1, since: "", revision: "r" } }),
    withConfig({ tools: { secrets: ["B"] } }),
    withConfig({ tools: { secrets: ["A"] } }, { instanceId: "codex", model: "a" }),
    withConfig({ tools: { secrets: ["A"] } }, { instanceId: "claude", model: "b" }),
    withConfig({
      tools: { secrets: ["A"] },
      homeProject: { environmentId: "home", projectId: "p" },
    }),
  ])
    expect(nukoBotToolsInspectionKey(changed)).not.toBe(key);
  expect(nukoBotToolsInspectionKey(shell("plain"))).toBeNull();
});

describe("nukoBotToolFixButton", () => {
  const check = (kind: "skill" | "mcpServer" | "secret", fix?: string, status = "missing") =>
    ({ kind, name: "linear", status, detail: "", ...(fix === undefined ? {} : { fix }) }) as never;

  it("offers the one button that fixes each row", () => {
    expect(nukoBotToolFixButton(check("mcpServer", "signIn"), "provider-thread")).toBe("signIn");
    expect(nukoBotToolFixButton(check("secret", "addSecret"), null)).toBe("addSecret");
    expect(nukoBotToolFixButton(check("mcpServer", "tryAgain"), null)).toBe("tryAgain");
    expect(nukoBotToolFixButton(check("skill", "tryAgain"), null)).toBe("tryAgain");
    expect(nukoBotToolFixButton(check("skill", "remove"), null)).toBe("remove");
  });

  it("offers an MCP server's Add only for the Bot secret it names", () => {
    const needs = { ...(check("mcpServer", "addSecret") as object), secret: "LINEAR_TOKEN" };
    expect(nukoBotToolFixButton(needs as never, null)).toBe("addSecret");
    expect(nukoBotToolSecretName(needs as never)).toBe("LINEAR_TOKEN");
    expect(nukoBotToolFixButton(check("mcpServer", "addSecret"), null)).toBe(null);
  });

  it("asks for a message first when no session can take the sign-in", () => {
    expect(nukoBotToolFixButton(check("mcpServer", "signIn"), null)).toBe("messageFirst");
  });

  it("offers nothing for a ready row, an unbuilt fix or an older server's check", () => {
    expect(nukoBotToolFixButton(check("mcpServer", "signIn", "ready"), "provider-thread")).toBe(
      null,
    );
    expect(nukoBotToolFixButton(check("mcpServer", "setUp"), null)).toBe(null);
    expect(nukoBotToolFixButton(check("mcpServer", "askBot"), null)).toBe(null);
    expect(nukoBotToolFixButton(check("secret"), null)).toBe(null);
  });
});
