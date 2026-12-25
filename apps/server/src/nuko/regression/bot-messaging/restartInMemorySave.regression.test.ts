import { botChatRunIds, type OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoCompactionCommand } from "../../botCompaction.ts";
import {
  answers,
  assertOwnerSees,
  createsBots,
  ownerJoins,
  ownerStarts,
  usageLimitSweep,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const QUESTION = "Which plan is cheaper?";
const ANSWER = "The small plan.";
const EARLIER = "The garden opens at nine.";

const story = (name: string) => Story.make({ name, continueThreadsAfterServerUpdate: true });

const savesMemory = [
  ...createsBots(bot),
  ...ownerStarts(bot, "When does the garden open?"),
  ...answers(bot, EARLIER),
  Story.perform(
    "the server saves the Bot's memory before a compaction",
    Effect.gen(function* () {
      const { thread, runs, messages } =
        yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(bot);
      const latest = runs.at(-1)!;
      const nowMs = yield* Clock.currentTimeMillis;
      const { kind, command } = nukoCompactionCommand({
        thread,
        runId: latest.id,
        latestUserMessage: messages.find(({ id }) => id === latest.userMessageId),
        windowEndMs: nowMs + 115_000,
        nowMs,
        alreadyFlushed: false,
      });
      assert.strictEqual(kind, "flush");
      yield* (yield* ThreadManagementService.ThreadManagementService).dispatch(command);
    }),
  ),
  ...Story.turnStarts(bot, /Pre-compaction memory flush/),
];
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const resumesAfterAUsageLimit = [
  Story.emit(
    Provider.turnFailed(bot, {
      message: "You've hit your usage limit.",
      class: "usage_limit",
      resetInMs: 60_000,
    }),
  ),
  usageLimitSweep(bot),
  Story.advance("2 minutes"),
  usageLimitSweep(bot),
  ...Story.turnStarts(bot),
];
const sentButNotTaken = (text: string) => [
  Story.when(Thread.steer(bot, text)),
  Story.call(Provider.steerTurn, { threadId: bot }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(bot, { status: "pending" })),
];
const resumesForTheOwner = Story.turnStarts(
  bot,
  /memory save is over: do not continue or repeat it.*Which plan is cheaper\?/su,
);

const textsIn = ({ messages }: OrchestrationV2ThreadProjection) =>
  messages.flatMap(({ role, text }) => (role === "assistant" ? [text] : []));
const noticesInTheChat = ({ turnItems }: OrchestrationV2ThreadProjection) =>
  turnItems.flatMap((item) =>
    item.type === "system_notice" && item.nukoBotTool === true ? [item.message] : [],
  );
const ended = (...texts: ReadonlyArray<string>) => [
  Story.advance("1 minute"),
  Story.projection(bot, (projection) => {
    assert.deepEqual(textsIn(projection), [EARLIER, ...texts]);
    assert.deepEqual(noticesInTheChat(projection), []);
    assert.isTrue(projection.runs.every(({ status }) => /completed|cancelled/.test(status)));
  }),
];

// Regression for 714d9dde32
describe("a restart that cuts a turn that saves memory", () => {
  it.effect("714d9dde32 answers the owner once when he wrote in it", () =>
    story("save-joined")(
      ...savesMemory,
      ...ownerJoins(bot, QUESTION),
      ...restarts,
      ...resumesForTheOwner,
      ...answers(bot, ANSWER),
      assertOwnerSees(bot, ANSWER),
      ...restarts,
      ...ended(ANSWER),
    ),
  );

  it.effect(
    "714d9dde32 still answers him once when the server restarts again before the answer",
    () =>
      story("save-joined-twice")(
        ...savesMemory,
        ...ownerJoins(bot, QUESTION),
        ...restarts,
        ...resumesForTheOwner,
        ...restarts,
        ...resumesForTheOwner,
        ...answers(bot, ANSWER),
        assertOwnerSees(bot, ANSWER),
        ...ended(ANSWER),
      ),
  );

  it.effect.each([
    { cut: "first", before: [] },
    { cut: "second", before: [...restarts, ...resumesForTheOwner] },
  ])(
    "714d9dde32 does not answer him again when the $cut restart came after the answer",
    ({ cut, before }) =>
      story(`save-answered-${cut}`)(
        ...savesMemory,
        ...ownerJoins(bot, QUESTION),
        ...before,
        Story.emit(Provider.assistantMessage(bot, ANSWER, { phase: "final_answer" })),
        ...restarts,
        assertOwnerSees(bot, ANSWER),
        ...ended(ANSWER),
      ),
  );

  it.effect(
    "714d9dde32 still answers him when the Bot had only said that its memory is saved",
    () =>
      story("save-flushed")(
        ...savesMemory,
        ...ownerJoins(bot, QUESTION),
        Story.emit(Provider.assistantMessage(bot, "FLUSHED", { phase: "final_answer" })),
        ...restarts,
        ...resumesForTheOwner,
        ...answers(bot, ANSWER),
        assertOwnerSees(bot, ANSWER),
        ...ended("FLUSHED", ANSWER),
      ),
  );

  it.effect(
    "714d9dde32 answers him when a usage limit had stopped the turn before the restart",
    () =>
      story("save-limit-joined")(
        ...savesMemory,
        ...ownerJoins(bot, QUESTION),
        ...resumesAfterAUsageLimit,
        ...restarts,
        ...resumesForTheOwner,
        ...answers(bot, ANSWER),
        assertOwnerSees(bot, ANSWER),
      ),
  );

  it.effect("714d9dde32 drops it after a usage limit too when he had no part in it", () =>
    story("save-limit-alone")(
      ...savesMemory,
      ...resumesAfterAUsageLimit,
      ...restarts,
      Story.advance("1 minute"),
      Story.projection(bot, (projection) => {
        assert.deepEqual(textsIn(projection), [EARLIER]);
        assert.isTrue(projection.runs.every(({ status }) => !/running|queued/.test(status)));
      }),
    ),
  );

  it.effect("714d9dde32 tells the Bot when it stopped work he had asked for in it", () =>
    story("save-joined-work")(
      ...savesMemory,
      ...ownerJoins(bot, "Build the page"),
      Story.emit(
        Provider.backgroundTasks(bot, [{ taskId: "build", kind: "command", awaited: true }]),
      ),
      ...answers(bot, "It is building."),
      ...restarts,
      ...Story.turnStarts(bot, /background work was cancelled before it finished/),
      ...answers(bot, "Built again."),
      Story.projection(bot, (projection) =>
        assert.deepEqual(textsIn(projection), [EARLIER, "It is building.", "Built again."]),
      ),
    ),
  );

  it.effect("714d9dde32 drops it without a word when he had no part in it", () =>
    story("save-alone")(
      ...savesMemory,
      ...restarts,
      ...ended(),
      Story.projection(bot, (projection) => {
        const [first, save, ...more] = projection.runs;
        assert.deepEqual([...botChatRunIds(projection)], [first!.id]);
        assert.strictEqual(save!.status, "cancelled");
        assert.lengthOf(more, 0);
      }),
    ),
  );

  it.effect("714d9dde32 answers each message once when the turn had taken only the first", () =>
    story("save-one-taken")(
      ...savesMemory,
      ...ownerJoins(bot, QUESTION),
      ...sentButNotTaken("When does it renew?"),
      ...restarts,
      ...Story.turnStarts(bot, /memory save is over(?!.*renew).*Which plan is cheaper\?/su),
      ...answers(bot, ANSWER),
      ...Story.turnStarts(bot, /^(?!.*memory save).*When does it renew\?/su),
      ...answers(bot, "In May."),
      assertOwnerSees(bot, ANSWER),
      assertOwnerSees(bot, "In May."),
      ...ended(ANSWER, "In May."),
    ),
  );

  // Regression for 541c7b1caf3
  it.effect("541c7b1caf3 also acts on a worker's news when both had written in it", () =>
    story("save-joined-by-both")(
      ...savesMemory,
      ...ownerJoins(bot, QUESTION),
      Story.when(
        Thread.steer(bot, "The change is green", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("worker"),
          nukoBotTurn: {
            bot: "Studio",
            personRunId: RunId.make("run-owner"),
            ownerMessage: "Turn a  b into a b",
          },
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: bot, text: /The change is green/ }),
      Story.succeed(Provider.steerTurn),
      ...restarts,
      ...Story.turnStarts(
        bot,
        /^(?!.*Only finish what).*memory save is over.*Which plan is cheaper\?.*"Turn a {2}b into a b".*The change is green/su,
      ),
      ...answers(bot, ANSWER),
      assertOwnerSees(bot, ANSWER),
    ),
  );

  it.effect("714d9dde32 runs a message by itself when the turn had not taken it yet", () =>
    story("save-not-taken")(
      ...savesMemory,
      ...sentButNotTaken(QUESTION),
      ...restarts,
      ...Story.turnStarts(bot, /^(?!.*memory save).*Which plan is cheaper\?/su),
      ...answers(bot, ANSWER),
      assertOwnerSees(bot, ANSWER),
      ...ended(ANSWER),
    ),
  );
});
