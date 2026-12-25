import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { nukoCardOfMessage } from "../../botChat/answerMessage.ts";
import { withCards } from "./cards.testkit.ts";
import {
  answers,
  assertNoOwnerAuthority,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  QUEUE,
} from "./ownerChat.testkit.ts";

const asks = Thread.ref("bot-guide");
const chief = Thread.ref("bot-studio");
const answered = /> Merge it\?.*> A\. Yes/su;

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    providers: { codex: { reportsSteerAcceptance: true } },
  })(
    ...flat([
      createsBots(asks, chief),
      linkedTurnEnds(asks, "WORKER_DONE"),
      Story.turnStarts(asks, /WORKER_DONE/),
      steps,
    ]),
  );

const chiefAnswers = withCards(asks, "the chief answers the Bot's card", (cards, chat) =>
  Effect.gen(function* () {
    const { questionId } = yield* chat.ask({
      botThreadId: asks,
      question: "Merge it?",
      options: [{ label: "Yes" }, { label: "No" }],
      runId: null,
    });
    yield* cards.answerAsBot({
      threadId: asks,
      questionId,
      answer: { option: 0 },
      answeredBy: { botThreadId: chief, name: "Studio" },
    });
    yield* cards.reconcile;
    assert.equal((yield* chat.delivery.find(questionId))?.delivery, "sent");
  }),
);
const assertCard = (delivery: "sent" | "delivered", readsLate = false) =>
  withCards(
    asks,
    `the card says ${delivery}`,
    Effect.fnUntraced(function* (cards, chat, { messages }) {
      yield* cards.reconcile;
      const answer = messages.find((message) => answered.test(message.text));
      const card = yield* chat.delivery.find(nukoCardOfMessage(answer!.id)!);
      assert.equal(card?.delivery, delivery);
    }),
    readsLate,
  );

// Regression for #285
describe("the chief's answer to a Bot's card", () => {
  it.effect("#285 joins the turn that runs, ahead of what waits, without the owner's say", () =>
    story(
      "joins",
      linkedTurnEnds(chief, "OTHER_DONE"),
      Story.turnStarts(chief, /OTHER_DONE/),
      messagesBot(chief, asks, "ONE", QUEUE),
      chiefAnswers,
      Story.call(Provider.steerTurn, { threadId: asks, text: answered }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(asks, { status: "completed" })),
      assertCard("delivered"),
      Story.perform("no owner authority", assertNoOwnerAuthority(asks)),
      Story.projection(asks, ({ runs, messages }) => {
        assert.deepEqual(
          runs.map((run) => run.status),
          ["running", "queued"],
        );
        const answer = messages.find((message) => answered.test(message.text));
        assert.deepInclude(answer, { createdBy: "agent", senderThreadId: chief });
      }),
      answers(asks, "Merged."),
      Story.turnStarts(asks, /ONE/),
    ),
  );

  it.effect("#285 is not delivered while the Bot has not read it, also when the turn ends", () =>
    story(
      "unread",
      chiefAnswers,
      Story.call(Provider.steerTurn, { threadId: asks, text: answered }),
      Story.succeed(Provider.steerTurn),
      answers(asks, "Finishing."),
      Story.call(Provider.startTurn, { threadId: asks, text: answered }),
      assertCard("sent", true),
      Story.projection(asks, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it.effect("#285 waits when the turn waits for the owner", () =>
    story(
      "owner-first",
      Story.emit(Provider.approvalRequest(asks, { id: "request:may-i" })),
      chiefAnswers,
      Story.projection(asks, ({ runs, runtimeRequests }) => {
        assert.deepEqual(
          runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.equal(runtimeRequests[0]?.status, "pending");
      }),
    ),
  );
});
