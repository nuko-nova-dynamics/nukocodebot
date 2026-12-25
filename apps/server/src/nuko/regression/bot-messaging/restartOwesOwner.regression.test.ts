import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";

import { steerTaken } from "../../../../testkit/story/Step.ts";
import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const bot = Thread.ref("bot-guide");
const FIRST = "Which plan is cheaper?";
const SECOND = "And when does it renew?";

const story = (name: string) => Story.make({ name, continueThreadsAfterServerUpdate: true });
const ownerAsks = [
  Story.when(Thread.create(bot, { title: "Guide", bot: true })),
  Story.when(Thread.send(bot, FIRST)),
  ...Story.turnStarts(bot, /cheaper/),
];
const ownerJoins = [Story.when(Thread.steer(bot, SECOND)), ...steerTaken(bot)];
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const says = (text: string) => Story.emit(Provider.assistantMessage(bot, text));
const answers = (text: string) =>
  Story.emit(Provider.assistantMessage(bot, text, { phase: "final_answer" }));
const ends = Story.emit(Provider.turnCompleted(bot));

const noticesInTheChat = ({ turnItems }: OrchestrationV2ThreadProjection) =>
  turnItems.flatMap((item) =>
    item.type === "system_notice" && item.nukoBotTool === true ? [item.message] : [],
  );

// Regression for 33eeadd36f
describe("an owner message a restart left without an answer", () => {
  it.effect(
    "33eeadd36f is named to the Bot when the turn resumes, whether it started the turn or joined",
    () =>
      story("owes-both")(
        ...ownerAsks,
        ...ownerJoins,
        says("Let me look."),
        ...restarts,
        ...Story.turnStarts(bot, /Continue where you left off.*cheaper\?.*renew\?/su),
        answers("The small plan, and it renews in May."),
        ends,
        Story.projection(bot, (projection) => assert.deepEqual(noticesInTheChat(projection), [])),
      ),
  );

  it.effect("33eeadd36f shows as open when the resumed turn ends without an answer", () =>
    story("owes-no-response")(
      ...ownerAsks,
      ...ownerJoins,
      ...restarts,
      ...Story.turnStarts(bot, /Continue where you left off/),
      answers("No response requested."),
      ends,
      Story.projection(bot, (projection) => {
        const [notice, ...more] = noticesInTheChat(projection);
        assert.include(notice, FIRST);
        assert.include(notice, SECOND);
        assert.lengthOf(more, 0);
      }),
    ),
  );

  it.effect("33eeadd36f is not named again when the Bot answered it before the restart", () =>
    story("owes-second-only")(
      ...ownerAsks,
      answers("The small plan."),
      ...ownerJoins,
      ...restarts,
      ...Story.turnStarts(bot, /^(?!.*cheaper\?).*renew\?/su),
      answers("No response requested."),
      ends,
      Story.projection(bot, (projection) => {
        const [notice] = noticesInTheChat(projection);
        assert.include(notice, SECOND);
        assert.notInclude(notice, FIRST);
      }),
    ),
  );

  it.effect("33eeadd36f stays open through a second restart during the resumed turn", () =>
    story("owes-second-restart")(
      ...ownerAsks,
      ...ownerJoins,
      ...restarts,
      ...Story.turnStarts(bot, /cheaper\?.*renew\?/su),
      ...restarts,
      ...Story.turnStarts(bot, /cheaper\?.*renew\?/su),
      answers("No response requested."),
      ends,
      Story.projection(bot, (projection) => {
        const [notice, ...more] = noticesInTheChat(projection);
        assert.include(notice, FIRST);
        assert.include(notice, SECOND);
        assert.lengthOf(more, 0);
      }),
    ),
  );

  it.effect("33eeadd36f shows as open when the cut turn is not resumed", () =>
    story("owes-not-resumed")(
      ...ownerAsks,
      Story.emit(Provider.approvalRequest(bot, { id: "approval" })),
      ...restarts,
      Story.runs(bot, ["cancelled"]),
      Story.projection(bot, (projection) => assert.include(noticesInTheChat(projection)[0], FIRST)),
    ),
  );

  // Regression for 1d2ced608a
  it.effect.each([
    { asked: "drew no card", output: { next: "No longer pending." }, notices: 1 },
    {
      asked: "drew a card",
      output: {
        next: "The card is in your chat.",
        nukoChat: {
          kind: "question",
          questionId: "question-1",
          question: "Monthly or yearly?",
          options: [{ label: "Monthly" }, { label: "Yearly" }],
        },
      },
      notices: 0,
    },
  ])("1d2ced608a counts a question to the owner only when it $asked", ({ output, notices }) =>
    story("owes-question")(
      ...ownerAsks,
      ...restarts,
      ...Story.turnStarts(bot, /Continue where you left off/),
      Story.emit(
        Provider.toolCompleted(bot, {
          toolName: "mcp__t3-code__t3_bot_ask",
          input: { question: "Monthly or yearly?" },
          output: { structuredContent: output },
        }),
      ),
      ends,
      Story.projection(bot, (projection) => assert.lengthOf(noticesInTheChat(projection), notices)),
    ),
  );

  // Regression for 1d2ced608a
  it.effect("1d2ced608a stays open when only text sent during the turn came before the cut", () =>
    story("owes-async")(
      ...ownerAsks,
      Story.emit(
        Provider.assistantMessage(bot, "Looking at the plans.", {
          phase: "final_answer",
          delivery: "async",
        }),
      ),
      ...restarts,
      ...Story.turnStarts(bot, /cheaper\?/su),
      answers("The small plan."),
      ends,
      Story.projection(bot, (projection) => assert.deepEqual(noticesInTheChat(projection), [])),
    ),
  );
});
