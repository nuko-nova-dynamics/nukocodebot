/** Shared fixtures for preAction.test.ts and its moved regression tests. */
import { RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export const cmdItem = (id: string, input: string): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(id),
    runId: RunId.make("run-1"),
    ordinal: 1,
    type: "command_execution",
    status: "completed",
    title: null,
    input,
    createdAt: DateTime.makeUnsafe(1_000),
    updatedAt: DateTime.makeUnsafe(2_000),
    completedAt: DateTime.makeUnsafe(2_000),
  }) as unknown as OrchestrationV2TurnItem;

export const assistantItem = (id: string, text: string): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(id),
    runId: RunId.make("run-1"),
    ordinal: 2,
    type: "assistant_message",
    status: "completed",
    text,
    streaming: false,
    createdAt: DateTime.makeUnsafe(2_000),
    updatedAt: DateTime.makeUnsafe(3_000),
    completedAt: DateTime.makeUnsafe(3_000),
  }) as unknown as OrchestrationV2TurnItem;
