import { assert, describe, it } from "@effect/vitest";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoLoadRunHumanReplies } from "../../notifications/messagedKind.ts";
import { makeNukoUserDeliveryProcessor } from "../../notifications/userDeliveryOutbox.ts";
import { NUKO_AGENT_FORCE_STOP_REASON, NUKO_FORCE_STOP_REASON } from "../../ownerRunsNext.ts";
import {
  answers,
  createsBots,
  layerBots,
  ownerJoins,
  ownerStarts,
  routineStarts,
  stopsBot,
} from "./ownerChat.testkit.ts";

const guide = Thread.ref("bot-guide");
const studio = Thread.ref("bot-studio");
const ANSWER = "The hall is free.";

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const latestRunOf = Effect.fnUntraced(function* (bot: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { runs } = yield* store.getThreadRecords(bot, ["runs"]);
  return runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1)!;
});

const serverHearsTheEndOf = (bot: ThreadId): Steps =>
  Story.perform(
    `the server hears that the turn of ${bot} ended`,
    Effect.gen(function* () {
      const run = yield* latestRunOf(bot);
      const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadShell(bot);
      const bots = yield* BotService.BotService;
      yield* bots.handleMilestone({
        id: MilestoneId.make(`end:${run.id}`),
        occurredAt: DateTime.formatIso(run.completedAt!),
        projectId: shell!.projectId,
        parentThreadId: null,
        threadId: bot,
        type: "thread.run_settled",
        runId: run.id,
        outcome: run.status,
      } as MilestoneEvent);
    }).pipe(Effect.provide(layerBots), Effect.scoped),
  );

const assertAlert = (bot: ThreadId, expected: string | undefined): Steps =>
  Story.perform(
    `the last alert of ${bot} says ${expected ?? "nothing"}`,
    Effect.gen(function* () {
      const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadShell(bot);
      assert.strictEqual(shell?.botConfig?.messagePreview, expected);
      assert.strictEqual(shell?.botConfig?.messagedAt !== undefined, expected !== undefined);
    }),
  );

const assertStillShows = (bot: ThreadId, text: string): Steps =>
  Story.perform(
    `the chat still shows ${text}`,
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const replies = yield* nukoLoadRunHumanReplies(store, bot, (yield* latestRunOf(bot)).id);
      assert.include(
        replies.map((reply) => reply.text),
        text,
      );
    }),
  );

const writes = (bot: ThreadId, text: string) => Story.emit(Provider.assistantMessage(bot, text));
const sendsToOwner = (bot: ThreadId, text: string) =>
  Story.emit(
    Provider.toolCompleted(bot, {
      toolName: "mcp__t3-code__send_to_user",
      input: { message: text },
      output: { sentMessage: text, message: "Accepted" },
    }),
  );
const stoppedWith = (bot: ThreadId, reason: string): Steps =>
  Story.perform(
    `the turn is stopped: ${reason}`,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(bot);
      yield* threads.interruptThread({
        threadId: bot,
        projectId: shell!.projectId,
        commandId: CommandId.make(`command:stops:${reason}`),
        reason,
      });
    }),
  );
const ownerStops = Story.when(Thread.interrupt(guide));
const interrupted = Story.turnInterrupts(guide);

const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat([createsBots(guide, studio), ...steps]));

describe("#483 the owner's own Stop", () => {
  // Regression for #483
  it.effect.each([
    { by: "the owner", stop: [ownerStops, interrupted], alert: undefined },
    {
      by: "the owner's force stop",
      stop: [stoppedWith(guide, NUKO_FORCE_STOP_REASON), interrupted],
      alert: undefined,
    },
    { by: "another Bot", stop: [stopsBot(studio, guide), interrupted], alert: ANSWER },
    {
      by: "an agent's force stop",
      stop: [stoppedWith(guide, NUKO_AGENT_FORCE_STOP_REASON), interrupted],
      alert: ANSWER,
    },
    {
      by: "a failure",
      stop: [Story.emit(Provider.turnFailed(guide, { message: "Connection lost" }))],
      alert: ANSWER,
    },
  ] satisfies ReadonlyArray<{
    readonly by: string;
    readonly stop: ReadonlyArray<Nested>;
    readonly alert: string | undefined;
  }>)("#483 a turn with an answer that $by ends alerts only without the owner", (ending) =>
    story(
      `ended-by-${ending.by.replaceAll(/[^a-z]+/gu, "-")}`,
      ownerStarts(guide, "Is the hall free?"),
      writes(guide, ANSWER),
      ending.stop,
      serverHearsTheEndOf(guide),
      assertAlert(guide, ending.alert),
      assertStillShows(guide, ANSWER),
    ),
  );

  // Regression for #483
  it.effect("#483 stays quiet when the owner wrote after the answer and then stopped", () =>
    story(
      "wrote-then-stopped",
      routineStarts(guide, "Check the prices"),
      ownerJoins(guide, "Is the hall free?"),
      writes(guide, ANSWER),
      ownerJoins(guide, "And the price?"),
      ownerStops,
      interrupted,
      serverHearsTheEndOf(guide),
      assertAlert(guide, undefined),
      assertStillShows(guide, ANSWER),
    ),
  );

  // Regression for #483
  it.effect("#483 leaves an earlier alert as it was", () =>
    story(
      "earlier-alert",
      ownerStarts(guide, "Is the hall free?"),
      writes(guide, ANSWER),
      stopsBot(studio, guide),
      interrupted,
      serverHearsTheEndOf(guide),
      assertAlert(guide, ANSWER),
      Story.advance("1 minute"),
      ownerStarts(guide, "And the price?"),
      writes(guide, "Eighty euros."),
      ownerStops,
      interrupted,
      serverHearsTheEndOf(guide),
      assertAlert(guide, ANSWER),
    ),
  );

  // Regression for #483
  it.effect("#483 still alerts what the Bot sent the owner itself, not its closing text", () =>
    story(
      "sent-before-stop",
      ownerStarts(guide, "Is the hall free?"),
      sendsToOwner(guide, "The hall called back."),
      writes(guide, ANSWER),
      ownerStops,
      interrupted,
      Story.perform(
        "the server delivers what waits",
        Effect.gen(function* () {
          yield* makeNukoUserDeliveryProcessor({
            sql: yield* SqlClient.SqlClient,
            engine: yield* Orchestrator.OrchestratorV2,
            projections: yield* ProjectionStore.ProjectionStoreV2,
          }).flush();
        }),
      ),
      serverHearsTheEndOf(guide),
      assertAlert(guide, "The hall called back."),
    ),
  );

  // Regression for #483
  it.effect("#483 keeps the news of another Bot's chat", () =>
    story(
      "another-chat",
      ownerStarts(studio, "Ask the guide about the hall"),
      ownerStarts(guide, "Is the hall free?"),
      writes(guide, ANSWER),
      ownerStops,
      interrupted,
      serverHearsTheEndOf(guide),
      answers(studio, "The guide says it is free."),
      serverHearsTheEndOf(studio),
      assertAlert(guide, undefined),
      assertAlert(studio, "The guide says it is free."),
    ),
  );
});
