import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import {
  bot,
  done,
  later,
  type Nested,
  other,
  othersTurnRuns,
  ownerAnswersACard,
  ownerWorks,
  ownerWrites,
  story,
  theTurnStops,
} from "./coreOwner.testkit.ts";

const CARD = "nuko-chief-question:card-1";
const fromAnAgent = { createdBy: "agent", creationSource: "mcp", senderThreadId: other } as const;
const isAgents = (id: string) => id.startsWith("message:agent:");

const runs = Story.emit(Provider.turnRunning(bot));
const turns: Record<string, { readonly begins: Nested; readonly opens?: Nested }> = {
  "the owner's turn": { begins: ownerWorks },
  "another Bot's turn": { begins: othersTurnRuns },
  "a turn that opens": {
    begins: [ownerWrites("Check the deploy"), Story.call(Provider.startTurn, { threadId: bot })],
    opens: [Story.succeed(Provider.startTurn), runs],
  },
  "a compaction": {
    begins: [
      ownerWorks,
      done,
      ownerWrites("/compact"),
      Story.call(Provider.compactThread, { threadId: bot }),
      Story.succeed(Provider.compactThread),
      runs,
    ],
  },
};
const waiting: Record<string, Nested> = {
  "the owner's message": Story.when(Thread.queue(bot, "And the poster?", { messageId: "first" })),
  "the owner's card answer": ownerAnswersACard,
  "a card for the chief": Story.when(
    Thread.queue(bot, "Merge it?", {
      messageId: CARD,
      createdBy: "agent",
      creationSource: "server",
    }),
  ),
};

type Act = (
  projection: OrchestrationV2ThreadProjection,
  line: ReadonlyArray<OrchestrationV2Run>,
  text: string,
) => ReadonlyArray<Record<string, unknown> & { readonly type: OrchestrationV2Command["type"] }>;
const running = ({ runs: all }: OrchestrationV2ThreadProjection) =>
  all.find(({ status }) => ["starting", "running", "waiting"].includes(status))!.id;
const sends =
  (mode: "queue_after_active" | "steer_active" | "restart_active", deliveryIntent?: string): Act =>
  (projection, _line, text) => [
    {
      type: "message.dispatch",
      messageId: MessageId.make("message:agent:new"),
      text,
      attachments: [],
      ...fromAnAgent,
      ...(deliveryIntent === undefined ? {} : { deliveryIntent }),
      dispatchMode:
        mode === "queue_after_active"
          ? { type: mode }
          : { type: mode, targetRunId: running(projection) },
    },
  ];
const acts: Record<string, Act> = {
  queues: sends("queue_after_active"),
  "sends when it fits": sends("steer_active", "auto"),
  "sends now": sends("steer_active", "steer"),
  "stops and sends": sends("restart_active", "restart"),
  "sends its waiting one now": (projection, line) => [
    {
      type: "queued-message.promote-to-steer",
      queuedRunId: line.at(-1)!.id,
      targetRunId: running(projection),
      nukoBy: "agent",
    },
  ],
  "moves its waiting one first": (_projection, line) => [
    {
      type: "queued-run.reorder",
      runId: line.at(-1)!.id,
      beforeRunId: line[0]!.id,
      nukoBy: "agent",
    },
  ],
};

const lineOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs
    .filter(({ status }) => status === "queued")
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));

const tries = (what: string, act: Act, text: string) =>
  Story.perform(
    `an agent ${what}: ${text}`,
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const before = yield* getThreadProjection(bot);
      for (const command of act(before, lineOf(before), text))
        yield* Effect.exit(
          dispatch({
            ...command,
            threadId: bot,
            commandId: CommandId.make(`command:agent:${what}`),
          } as unknown as OrchestrationV2Command),
        );
    }),
  );
const assertNothingPassed = (when: string) =>
  Story.projection(bot, (projection) => {
    const { runs: all, turnItems, thread } = projection;
    const line = lineOf(projection);
    const first = line.findIndex(({ userMessageId }) => !isAgents(userMessageId));
    const agents = all.filter(({ userMessageId }) => isAgents(userMessageId));
    assert.strictEqual(thread.modelSelection.model, "test-model", `${when}: the model`);
    if (first === -1) return;
    assert.strictEqual(first, 0, `${when}: ${line.map((run) => run.userMessageId).join(", ")}`);
    assert.deepEqual(
      agents.filter(({ status }) => status !== "queued" && status !== "cancelled"),
      [],
      `${when}: an agent's turn started first`,
    );
    assert.isFalse(
      turnItems.some(
        (item) =>
          item.type === "user_message" &&
          isAgents(item.messageId) &&
          item.inputIntent !== "queued_turn",
      ),
      `${when}: an agent's message joined first`,
    );
  });
const assertTheOwnerIsServed = Story.projection(bot, (projection) => {
  assert.isFalse(
    lineOf(projection).some(({ userMessageId }) => !isAgents(userMessageId)),
    "the owner's still waits",
  );
});

const cases = Object.entries(turns).flatMap(([turn, { begins, opens }]) =>
  Object.entries(waiting).flatMap(([first, waits]) =>
    Object.entries(acts).flatMap(([what, act]) =>
      (what.includes("waiting") && first === "the owner's message"
        ? ["TWO", "/compact"]
        : ["TWO"]
      ).map((text) => ({
        turn,
        first,
        what,
        text,
        steps: [
          begins,
          waits,
          what.includes("waiting")
            ? Story.when(
                Thread.queue(bot, text, { ...fromAnAgent, messageId: "message:agent:line" }),
              )
            : [],
          tries(what, act, text),
          assertNothingPassed("at once"),
          Story.advance("5 seconds"),
          assertNothingPassed("after 5 seconds"),
          opens ?? [],
          later,
          assertNothingPassed("once the turn runs"),
          turn === "a compaction" && what === "stops and sends" && first === "a card for the chief"
            ? theTurnStops
            : Story.emit(Provider.turnCompleted(bot)),
          Story.advance("5 seconds"),
          assertTheOwnerIsServed,
        ] satisfies Nested,
      })),
    ),
  ),
);

// Regression for c596b6fa5e3
describe("nothing an agent does goes before what waits for the Bot from the owner", () => {
  it.effect.each(cases)(
    "c596b6fa5e3 during $turn, behind $first, an agent $what: $text",
    ({ turn, first, what, text, steps }) =>
      story(`${turn} ${first} ${what} ${text}`, {}, steps, assertNothingPassed("after the turn")),
  );
});
