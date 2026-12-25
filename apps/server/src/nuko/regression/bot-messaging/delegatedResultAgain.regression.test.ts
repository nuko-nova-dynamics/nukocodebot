import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { backgroundWorkEnds } from "../../../../testkit/days/server.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import type * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../../mcp/OrchestratorMcpService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { NUKO_AGENT_FORCE_STOP_REASON } from "../../ownerRunsNext.ts";
import {
  answers,
  createsBots,
  forceStops,
  home,
  layerMcpService,
  stopsBot,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const child = Thread.ref("review");
const secondChild = Thread.ref("docs-review");
const other = Thread.ref("bot-mail");

const asBot: McpInvocationContext.McpInvocationScope = {
  environmentId: home,
  requestNamespace: "session-guide",
  thread: {
    threadId: bot,
    bot: true,
    providerSessionId: "session-guide",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (
  name: string,
  options: {
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly providers?: { readonly codex: { readonly supportsResumeTurn: true } };
  },
  ...steps: ReadonlyArray<Nested>
) => Story.make({ name, openEnded: true, ...options })(...flat(steps));

const botDelegates: Nested = [
  createsBots(bot, other),
  Story.when(Thread.send(bot, "Check the release")),
  Story.turnStarts(bot, /Check the release/),
  Story.when(Thread.delegate(bot, "Review the fix", { as: child, completionWake: "always" })),
  Story.turnStarts(child, /Review the fix/),
];
const turnFails = Story.emit(Provider.turnFailed(bot, { message: "Connection lost" }));
const reviewEnds: Nested = [
  answers(child, "APPROVED"),
  Story.call(Provider.steerTurn, { threadId: bot, text: /APPROVED/ }),
  Story.succeed(Provider.steerTurn),
];
const ownersMessageComesBack: Nested = [
  Story.turnStarts(bot, /Check the release/),
  answers(bot, "I am on it."),
];
const resultComesAgain = Story.turnStarts(bot, /APPROVED/);
const botSends = (toolName: string, input: object, output: object) =>
  Story.emit(Provider.toolCompleted(bot, { toolName: `mcp__t3-code__${toolName}`, input, output }));

const assertTurns = (statuses: string) =>
  Story.projection(bot, ({ runs }) =>
    assert.strictEqual(runs.map(({ status }) => status).join(), statuses),
  );
const assertRunning = (running: boolean) =>
  Story.projection(bot, ({ runs }) =>
    assert.strictEqual(
      runs.some(({ status }) => status === "running" || status === "starting"),
      running,
    ),
  );
const assertResultCame = (times: number) =>
  Story.projection(bot, ({ messages }) =>
    assert.lengthOf(
      messages.filter(({ delegatedCompletion }) => delegatedCompletion !== undefined),
      times,
    ),
  );

// Regression for 177bcbd6a3
describe("a delegated result in a Bot turn that did not complete", () => {
  it.effect.each([
    { end: "finished", ends: answers(child, "APPROVED"), says: /APPROVED/ },
    {
      end: "failed",
      ends: [Story.emit(Provider.turnFailed(child, { message: "The disk is full" }))],
      says: /\[failed\].*The disk is full/su,
    },
  ])("177bcbd6a3 comes again, once, when the delegate $end", ({ end, ends, says }) =>
    story(
      `joined-${end}`,
      {},
      botDelegates,
      ends,
      Story.call(Provider.steerTurn, { threadId: bot, text: says }),
      Story.succeed(Provider.steerTurn),
      turnFails,
      Story.advance("1 minute"),
      assertTurns("failed"),
      Story.advance("1 minute"),
      Story.turnStarts(bot, says),
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertTurns("failed,completed"),
      assertResultCame(2),
    ),
  );

  it.effect("177bcbd6a3 waits twice as long after each turn of its own that fails", () =>
    story(
      "own-turns",
      {},
      botDelegates,
      answers(bot, "The review runs."),
      answers(child, "APPROVED"),
      resultComesAgain,
      turnFails,
      [2, 4, 8].map((pause) => [
        Story.advance(`${pause - 1} minutes`),
        Story.advance("59 seconds"),
        assertRunning(false),
        Story.advance("1 second"),
        resultComesAgain,
        turnFails,
      ]),
      assertTurns("completed,failed,failed,failed,failed"),
    ),
  );

  it.effect.each([
    {
      whom: "the owner",
      passesOn: botSends(
        "send_to_user",
        { message: "The review says APPROVED." },
        { sentMessage: "The review says APPROVED." },
      ),
    },
    {
      whom: "another thread",
      passesOn: botSends(
        "t3_thread_send",
        { threadId: other, message: "The review says APPROVED.", needsAnswer: false },
        { threadId: other, status: "running", delivery: "queued" },
      ),
    },
  ])("177bcbd6a3 does not come again when the turn had told $whom", ({ whom, passesOn }) =>
    story(
      `told-${whom.replaceAll(" ", "-")}`,
      {},
      botDelegates,
      reviewEnds,
      passesOn,
      turnFails,
      Story.advance("10 hours"),
      assertResultCame(1),
    ),
  );

  it.effect("177bcbd6a3 comes again with another when nobody knows which one was passed on", () =>
    story(
      "one-message-for-two",
      {},
      botDelegates,
      Story.when(
        Thread.delegate(bot, "Review the docs", { as: secondChild, completionWake: "always" }),
      ),
      Story.turnStarts(secondChild, /Review the docs/),
      reviewEnds,
      answers(secondChild, "DOCS_FINE"),
      Story.call(Provider.steerTurn, { threadId: bot, text: /DOCS_FINE/ }),
      Story.succeed(Provider.steerTurn),
      botSends(
        "send_to_user",
        { message: "The review says APPROVED." },
        { sentMessage: "The review says APPROVED." },
      ),
      turnFails,
      Story.advance("2 minutes"),
      Story.turnStarts(bot, /APPROVED.*DOCS_FINE|DOCS_FINE.*APPROVED/su),
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertResultCame(3),
    ),
  );

  it.effect("177bcbd6a3 comes again when the turn sent something only before it came", () =>
    story(
      "sent-before",
      {},
      botDelegates,
      botSends("send_to_user", { message: "I look at it." }, { sentMessage: "I look at it." }),
      reviewEnds,
      turnFails,
      Story.advance("2 minutes"),
      resultComesAgain,
      assertResultCame(2),
    ),
  );

  it.effect("177bcbd6a3 comes once when a restart cut the turn and the server resumed it", () =>
    story(
      "resumed",
      { continueThreadsAfterServerUpdate: true },
      botDelegates,
      reviewEnds,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      Story.turnStarts(bot, /Continue where you left off/),
      Story.advance("5 minutes"),
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertResultCame(1),
    ),
  );

  it.effect("177bcbd6a3 comes again when only work of the failed turn has reported since", () =>
    story(
      "work-reported",
      {},
      botDelegates,
      reviewEnds,
      turnFails,
      Story.drive("a command of that turn ends", (live) =>
        Effect.flatMap(live.projection(bot), ({ runs }) =>
          live.play(backgroundWorkEnds(bot, runs[0]!.id, "The build is done")),
        ),
      ),
      Story.turnStarts(bot, /The build is done/),
      answers(bot, "Built."),
      Story.advance("2 minutes"),
      resultComesAgain,
      assertResultCame(2),
    ),
  );

  it.effect("177bcbd6a3 stays with the turn that completed when its later work fails", () =>
    story(
      "work-of-a-completed-turn-fails",
      {},
      botDelegates,
      answers(bot, "The review runs."),
      answers(child, "APPROVED"),
      resultComesAgain,
      answers(bot, "Read."),
      Story.drive("a command of that turn ends", (live) =>
        Effect.flatMap(live.projection(bot), ({ runs }) =>
          live.play(backgroundWorkEnds(bot, runs[1]!.id, "The build is done")),
        ),
      ),
      Story.turnStarts(bot, /The build is done/),
      turnFails,
      Story.advance("10 hours"),
      assertResultCame(1),
    ),
  );

  it.effect("177bcbd6a3 stays with a resumed turn that completed when its later work fails", () =>
    story(
      "work-of-a-resumed-turn-fails",
      { continueThreadsAfterServerUpdate: true },
      botDelegates,
      reviewEnds,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      Story.turnStarts(bot, /Continue where you left off.*APPROVED/su),
      answers(bot, "Read."),
      Story.drive("a command of the resumed turn ends", (live) =>
        Effect.flatMap(live.projection(bot), ({ runs }) =>
          live.play(backgroundWorkEnds(bot, runs[1]!.id, "The build is done")),
        ),
      ),
      Story.turnStarts(bot, /The build is done/),
      turnFails,
      Story.advance("10 hours"),
      assertResultCame(1),
    ),
  );

  it.effect.each([
    {
      turn: "its own turn",
      reads: [answers(bot, "The review runs."), answers(child, "APPROVED"), resultComesAgain],
      ownersMessageComesBack: [],
    },
    { turn: "the turn it had joined", reads: [reviewEnds], ownersMessageComesBack },
    {
      turn: "the turn before it had read it",
      reads: [reviewEnds, Story.emit(Provider.steerUpdated(bot, { status: "pending" }))],
      ownersMessageComesBack,
    },
  ])(
    "177bcbd6a3 comes again half an hour after someone stopped $turn",
    ({ turn, reads, ...then }) =>
      story(
        `stopped-${turn.replaceAll(" ", "-")}`,
        {},
        botDelegates,
        reads,
        stopsBot(other, bot),
        Story.turnInterrupts(bot),
        then.ownersMessageComesBack,
        Story.advance("29 minutes"),
        assertResultCame(1),
        Story.advance("2 minutes"),
        resultComesAgain,
        answers(bot, "Read."),
        Story.advance("10 hours"),
        assertResultCame(2),
      ),
  );

  // Regression for #576
  it.effect.each(
    [
      { how: "Stop", ownerStops: [Story.when(Thread.stop(bot)), Story.turnInterrupts(bot)] },
      { how: "Force stop", ownerStops: [forceStops(bot)] },
      {
        how: "Stop after an agent's",
        ownerStops: [stopsBot(other, bot), Story.when(Thread.stop(bot)), Story.turnInterrupts(bot)],
      },
    ].flatMap(({ how, ownerStops }) => [
      { how, ownerStops, had: "read it", reads: [reviewEnds] },
      {
        how,
        ownerStops,
        had: "not read it yet",
        reads: [reviewEnds, Story.emit(Provider.steerUpdated(bot, { status: "pending" }))],
      },
    ]),
  )("#576 never comes again after the owner's $how when the Bot had $had", (stopped) =>
    story(
      `owner-${stopped.how}-${stopped.had}`.toLowerCase().replaceAll(" ", "-"),
      {},
      botDelegates,
      stopped.reads,
      stopped.ownerStops,
      Story.advance("10 hours"),
      assertRunning(false),
      assertResultCame(1),
    ),
  );

  // Regression for #576
  it.effect("#576 stays out of what the owner writes after their Stop", () =>
    story(
      "owner-stops-then-writes",
      {},
      botDelegates,
      reviewEnds,
      Story.when(Thread.stop(bot)),
      Story.turnInterrupts(bot),
      Story.when(Thread.send(bot, "Plan the party instead")),
      Story.turnStarts(bot, /Plan the party instead/),
      answers(bot, "Planned."),
      Story.advance("10 hours"),
      assertRunning(false),
      assertResultCame(1),
    ),
  );

  // Regression for #576
  it.effect("#576 comes again after an agent's forced stop", () =>
    story(
      "agent-forces",
      {},
      botDelegates,
      resultOpensATurn,
      forceStops(bot, NUKO_AGENT_FORCE_STOP_REASON),
      Story.advance("29 minutes"),
      assertResultCame(1),
      Story.advance("2 minutes"),
      resultComesAgain,
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertResultCame(2),
    ),
  );

  // Regression for #576
  it.effect("#576 comes again when the turn fails before the Bot had read it", () =>
    story(
      "unread-then-failed",
      {},
      botDelegates,
      reviewEnds,
      Story.emit(Provider.steerUpdated(bot, { status: "pending" })),
      turnFails,
      Story.advance("2 minutes"),
      resultComesAgain,
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertResultCame(2),
    ),
  );

  const readsItWithATool = Story.perform(
    "the Bot reads the result with task_status",
    Effect.gen(function* () {
      const { getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { subagents } = yield* getThreadProjection(bot);
      const tools = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { status } = yield* tools.taskStatus(asBot, subagents[0]!.id);
      assert.strictEqual(status, "completed");
    }).pipe(Effect.provide(layerMcpService)),
  );
  const resultOpensATurn: Nested = [
    answers(bot, "The review runs."),
    answers(child, "APPROVED"),
    resultComesAgain,
  ];

  it.effect("177bcbd6a3 comes again when the failed turn had read it with a tool", () =>
    story(
      "read-with-a-tool",
      {},
      botDelegates,
      reviewEnds,
      readsItWithATool,
      turnFails,
      Story.advance("2 minutes"),
      resultComesAgain,
      assertResultCame(2),
    ),
  );

  it.effect("177bcbd6a3 does not come again when a later turn looked it up too", () =>
    story(
      "looked-up-again",
      {},
      botDelegates,
      reviewEnds,
      readsItWithATool,
      turnFails,
      Story.when(Thread.send(bot, "What did the review say?")),
      Story.turnStarts(bot, /What did the review say/),
      readsItWithATool,
      answers(bot, "It approved."),
      Story.advance("10 hours"),
      assertResultCame(1),
    ),
  );

  it.effect("177bcbd6a3 comes again when the later turn that looked it up fails too", () =>
    story(
      "looked-up-in-vain",
      {},
      botDelegates,
      reviewEnds,
      readsItWithATool,
      turnFails,
      Story.when(Thread.send(bot, "What did the review say?")),
      Story.turnStarts(bot, /What did the review say/),
      readsItWithATool,
      Story.advance("10 minutes"),
      assertResultCame(1),
      turnFails,
      Story.advance("2 minutes"),
      resultComesAgain,
      assertResultCame(2),
    ),
  );

  it.effect("177bcbd6a3 does not come again when the Bot read it after the Stop", () =>
    story(
      "read-after-a-stop",
      {},
      botDelegates,
      resultOpensATurn,
      stopsBot(other, bot),
      Story.turnInterrupts(bot),
      Story.when(Thread.send(bot, "What did the review say?")),
      Story.turnStarts(bot, /What did the review say/),
      readsItWithATool,
      answers(bot, "It approved."),
      Story.advance("10 hours"),
      assertResultCame(1),
    ),
  );

  it.effect("177bcbd6a3 comes again when a stopped turn was resumed and then failed", () =>
    story(
      "stopped-resumed-failed",
      { providers: { codex: { supportsResumeTurn: true } } },
      botDelegates,
      resultOpensATurn,
      Story.when(Thread.stop(bot)),
      Story.turnInterrupts(bot),
      Story.when(Thread.continue(bot)),
      Story.call(Provider.resumeTurn, { threadId: bot }),
      Story.succeed(Provider.resumeTurn),
      Story.emit(Provider.turnRunning(bot)),
      turnFails,
      Story.advance("2 minutes"),
      resultComesAgain,
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertResultCame(2),
    ),
  );

  it.effect("177bcbd6a3 survives a restart while it waits", () =>
    story(
      "restart-in-the-pause",
      {},
      botDelegates,
      reviewEnds,
      turnFails,
      Story.advance("1 minute"),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("1 minute"),
      resultComesAgain,
      answers(bot, "Read."),
      Story.advance("10 hours"),
      assertResultCame(2),
    ),
  );
});
