import { nukoIsBot, nukoReportsTo } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoBotRoster } from "./botRoster.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { routineRunOwner } from "./routines/routineStore.ts";
import { nukoSafetyLine } from "./safetyStop.ts";
import { deliverNukoBotWake } from "./wakeDelivery.ts";

export const makeNukoSafetyStopTeller = (deps: {
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly sql: Option.Option<SqlClient.SqlClient>;
}) => {
  const { projections, threads } = deps;
  const tell = Effect.fn("Nuko.tellSafetyStop")(function* (
    item: OrchestrationV2TurnItem,
    line: string,
  ) {
    const { threadId, runId } = item;
    if (runId === null) return;
    const thread = yield* projections.findThread(threadId);
    const botId = nukoIsBot(thread)
      ? threadId
      : Option.isSome(deps.sql)
        ? (yield* routineRunOwner(deps.sql.value, threadId))?.botThreadId
        : undefined;
    if (botId === undefined) return;
    const run = yield* projections.getRun(threadId, runId);
    if (run === undefined) return;
    const message = (yield* projections.getMessagesById(threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    if (message === undefined || nukoIsOwnerMessage(message)) return;
    const roster = yield* nukoBotRoster(projections);
    const bot = roster.find((candidate) => candidate.id === botId);
    const chief = bot === undefined ? undefined : nukoReportsTo(bot, roster);
    if (bot === undefined || chief === undefined) return;
    const day = DateTime.formatIso(yield* DateTime.now).slice(0, 10);
    yield* deliverNukoBotWake({
      projections,
      threads,
      botThreadId: chief.id,
      wakeId: `nuko-safety-stop:${botId}:${day}`,
      text: `A safety filter stopped part of ${bot.title}'s work in a turn nobody was watching (threadId ${threadId}). ${line} You hear this at most once a day for each Bot.`,
      summary: `A safety filter stopped part of ${bot.title}'s work`,
      outcome: "completed",
      checkExistingFirst: true,
    });
  });
  return {
    onDomainEvent: (event: OrchestrationV2DomainEvent): Effect.Effect<void> => {
      if (event.type !== "turn-item.updated") return Effect.void;
      const line = nukoSafetyLine(event.payload);
      return line === undefined
        ? Effect.void
        : tell(event.payload, line).pipe(Effect.ignoreCause({ log: true }));
    },
  };
};
