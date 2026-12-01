import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { nukoBotRunSteps } from "./botSteps.logic";

const runId = RunId.make("run-1");
const timestamp = DateTime.makeUnsafe("2026-12-01T06:00:00.000Z");

const command = (id: string, exitCode: number): OrchestrationV2ProjectedTurnItem => {
  const item = {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("bot"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
    type: "command_execution" as const,
    input: "vp test",
    exitCode,
  } satisfies OrchestrationV2TurnItem;
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
};

describe("nukoBotRunSteps", () => {
  it("marks a command that completed with a nonzero exit as failed, and a clean one as done", () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [command("ok", 0), command("broken", 2)],
      optimisticMessages: [],
    });
    expect(nukoBotRunSteps(entries, runId).map((step) => step.state)).toEqual(["done", "failed"]);
  });
});
