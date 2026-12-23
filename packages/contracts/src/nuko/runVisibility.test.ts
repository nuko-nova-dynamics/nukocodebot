import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "../orchestrationV2.ts";
import { nukoRunVisibilityFields } from "./botTurnNote.ts";

const at = "2026-12-23T17:00:00.000Z";
const askingRuns = [{ botThreadId: "thread:guide", originRunId: "run:1" }];

it("an app or linked machine from before the update still reads turns and messages", () => {
  const run = {
    id: "run:2",
    threadId: "thread:studio",
    ordinal: 2,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "test-model" },
    providerThreadId: null,
    userMessageId: "message:1",
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  };
  const OldRun = OrchestrationV2Run.mapFields(
    Struct.omit(
      Object.keys(nukoRunVisibilityFields) as Array<keyof typeof nukoRunVisibilityFields>,
    ),
  );
  const read = Schema.decodeUnknownSync(Schema.toCodecJson(OldRun));
  expect(
    read({
      ...run,
      nukoVisibility: "private",
      nukoOwnerJoinedItemId: "item:1",
      nukoOwnerWaits: true,
      nukoAskingRuns: askingRuns,
    }),
  ).toEqual(read(run));

  const message = {
    id: "message:1",
    threadId: "thread:studio",
    runId: "run:2",
    nodeId: null,
    role: "user",
    text: "Which day works?",
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: at,
    updatedAt: at,
  };
  const OldMessage = OrchestrationV2ConversationMessage.mapFields(Struct.omit(["nukoAskingRuns"]));
  const readMessage = Schema.decodeUnknownSync(Schema.toCodecJson(OldMessage));
  expect(readMessage({ ...message, nukoAskingRuns: askingRuns })).toEqual(readMessage(message));
});
