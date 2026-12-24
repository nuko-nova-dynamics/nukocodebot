import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { nukoDeriveBotTurnTaskGrant } from "../../constitution/propagate.ts";
import {
  answers,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerJoins,
  QUEUE,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(createsBots(bot, other)), ...flat(steps));

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-typed-yes-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const asks = (question: string | undefined) =>
  Story.perform(
    `the Bot asks: ${question ?? "nothing"}`,
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      if (question !== undefined)
        yield* chat.ask({
          botThreadId: bot,
          question,
          options: [{ label: "Yes" }, { label: "No" }],
          runId: null,
        });
    }).pipe(Effect.provide(layerCards), Effect.scoped),
  );
const grant = Effect.fnUntraced(function* (id: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(id);
  return yield* nukoDeriveBotTurnTaskGrant(id, {
    callerRun: { id: shell!.activeRunId!, enteredAt: Number.MAX_SAFE_INTEGER },
    threads,
  });
});
const workerStarts = [
  linkedTurnEnds(bot, "WORKER_DONE"),
  Story.turnStarts(bot, /WORKER_DONE/u),
  Story.advance("1 second"),
];

// Regression for #273
describe("a yes typed into a turn a worker started", () => {
  it.effect("#273 is the Bot's next turn and carries the approval", () =>
    story(
      "typed-yes",
      asks("Merge #7?"),
      workerStarts,
      linkedTurnEnds(other, "OTHER_DONE"),
      Story.turnStarts(other, /OTHER_DONE/u),
      messagesBot(other, bot, "LATER", QUEUE),
      Story.when(Thread.steer(bot, "yes, merge")),
      Story.perform(
        "the running turn has no approval",
        Effect.map(grant(bot), (derived) => assert.isUndefined(derived)),
      ),
      answers(bot, "Finishing."),
      Story.turnStarts(bot, /yes, merge/u),
      Story.perform(
        "the next turn has it",
        Effect.map(grant(bot), (derived) =>
          assert.deepInclude(derived?.grant, { mergeWithheld: false, explicitMergeLift: true }),
        ),
      ),
      answers(bot, "Merged."),
      Story.turnStarts(bot, /LATER/u),
    ),
  );

  it.effect("#273 joins the running turn when the Bot asked nothing", () =>
    story(
      "yes-to-nothing",
      asks(undefined),
      workerStarts,
      ownerJoins(bot, "Yes"),
      Story.perform(
        "a yes to nothing approves nothing",
        Effect.map(grant(bot), (derived) => assert.isUndefined(derived)),
      ),
    ),
  );

  it.effect("#273 leaves every other message in the running turn, a no included", () =>
    story(
      "others-join",
      asks("Merge #7?"),
      workerStarts,
      ownerJoins(bot, "yes, but look at the header first"),
      ownerJoins(bot, "don't merge"),
      Story.perform(
        "the no counts at once",
        Effect.map(grant(bot), (derived) => assert.isTrue(derived?.grant.mergeWithheld)),
      ),
    ),
  );
});
