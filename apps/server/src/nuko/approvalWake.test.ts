import { assert, it } from "@effect/vitest";
import {
  type MilestoneEvent,
  MilestoneId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotService from "../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { NUKO_WAKE_MILESTONES } from "./approvalWake.ts";

const resolved = (id: string, requestId: string): MilestoneEvent =>
  ({
    id: MilestoneId.make(id),
    occurredAt: "2026-11-28T10:01:00.000Z",
    projectId: ProjectId.make("project:a"),
    parentThreadId: null,
    actor: { type: "user" },
    isSubagentChild: false,
    workflowRunId: null,
    type: "thread.input_resolved",
    threadId: ThreadId.make("thread:worker"),
    requestId: RuntimeRequestId.make(requestId),
    kind: "approval",
    resolution: "resolved",
  }) as unknown as MilestoneEvent;

it.effect("4. wakes a Bot when an approval it asked Julio about is answered, and only then", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:bot", {
    botConfig: {
      enabled: true,
      muteChildren: false,
      approvalQuestions: [
        {
          threadId: ThreadId.make("thread:worker"),
          requestId: RuntimeRequestId.make("request-asked"),
          question: "Force-push main? Yes / No",
          askedAt: "2026-11-28T10:00:00.000Z",
        },
      ],
    },
  });
  orchestration.addThread("thread:worker", { groupedUnderThreadId: leader.id });
  return Effect.gen(function* () {
    // The reactor subscribes to these beyond upstream's waking milestones.
    assert.include([...NUKO_WAKE_MILESTONES], "thread.input_resolved");
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(resolved("answered-other", "request-not-asked"));
    assert.lengthOf(orchestration.sent, 0);
    yield* bots.handleMilestone(resolved("answered", "request-asked"));
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "the approval you asked Julio about was answered");
    assert.deepInclude(orchestration.dispatched, {
      type: "thread.metadata.update",
      commandId: "nuko-approval-answered:answered",
      threadId: leader.id,
      nukoApprovalQuestions: [],
    } as never);
  }).pipe(provideBots(orchestration));
});
