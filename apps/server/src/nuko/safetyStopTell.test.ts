import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { instanceId, layerReplay } from "./maintenanceStatus.testkit.ts";
import { NUKO_SAFETY_NOTICE_PREFIX } from "./safetyStop.ts";
import { makeNukoSafetyStopTeller } from "./safetyStopTell.ts";

const nico = ThreadId.make("thread:nico");
const remi = ThreadId.make("thread:remi");
const line = "Opus 5.6's safety filter stopped part of this turn. The model did not change.";

it.effect("tells a Bot's chief once a day about a stop in a turn nobody watched", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const teller = makeNukoSafetyStopTeller({ projections, threads, sql: Option.none() });
    for (const [threadId, title, chief] of [
      [nico, "Nico", true],
      [remi, "Remi", false],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:scratch"),
        title,
        modelSelection: { instanceId, model: "gpt-6.2-sol" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
        botConfig: { enabled: true, muteChildren: false, ...(chief ? { chief: true } : {}) },
      });
    }
    const stoppedTurn = (key: string, createdBy: "user" | "agent") =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`message:${key}`),
          threadId: remi,
          messageId: MessageId.make(`message:${key}`),
          text: "Sort the inbox.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy,
          creationSource: createdBy === "user" ? "web" : "server",
        });
        const run = (yield* orchestrator.getThreadProjection(remi)).runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* teller.onDomainEvent({
          id: EventId.make(`stop:${key}`),
          type: "turn-item.updated",
          threadId: remi,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`stop:${key}`),
            type: "system_notice",
            threadId: remi,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: {
              driver: "claudeAgent",
              nativeId: `${NUKO_SAFETY_NOTICE_PREFIX}${key}`,
              strength: "weak",
            },
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: line,
            message: line,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        } as unknown as OrchestrationV2DomainEvent);
      });
    const told = Effect.map(orchestrator.getThreadProjection(nico), ({ messages }) =>
      messages.map((message) => message.text),
    );

    yield* stoppedTurn("owner", "user");
    assert.lengthOf(yield* told, 0);
    yield* stoppedTurn("routine-1", "agent");
    yield* stoppedTurn("routine-2", "agent");
    const texts = yield* told;
    assert.lengthOf(texts, 1);
    assert.include(texts[0], "Remi");
    assert.include(texts[0], line);
  }).pipe(Effect.provide(layerReplay)),
);
