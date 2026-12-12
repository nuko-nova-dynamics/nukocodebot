/**
 * Protected regression tests: a maintenance notice wakes the chief Bot once and never blocks the next.
 */
import { expect, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { deliverMaintenanceFailures } from "../../maintenanceStatus.ts";
import {
  chief,
  night,
  writeFailure,
  instanceId,
  layerReplay,
} from "../../maintenanceStatus.testkit.ts";

// Regression for #52: https://github.com/nuko-nova-dynamics/nuko/pull/52
it.effect("#52 marks a newly accepted notice when its send reports a projection error", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const queue = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-wakes-" });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-chief"),
      threadId: chief.id,
      projectId: chief.projectId,
      title: "Chief",
      modelSelection: { instanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      botConfig: { enabled: true, muteChildren: false, chief: true },
      createdBy: "user",
      creationSource: "server",
    });
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const retryAfter = new Map<string, number>();
    const file = yield* writeFailure(queue, 1);
    const marker = `sent-${night}-catch-up`;
    yield* deliverMaintenanceFailures(queue, [file], chief, threads.sendToThread, retryAfter);
    expect(yield* fs.readDirectory(queue)).toEqual([marker]);
    expect(retryAfter.size).toBe(0);

    yield* fs.remove(path.join(queue, marker));
    const replayFile = yield* writeFailure(queue, 2);
    yield* deliverMaintenanceFailures(
      queue,
      [replayFile],
      chief,
      () => Effect.die("A stored notice must not be sent again."),
      retryAfter,
    );
    expect(yield* fs.readDirectory(queue)).toEqual([marker]);
    const { messages } = yield* orchestrator.getThreadRecords(chief.id, ["messages"]);
    expect(messages.map(({ id }) => id)).toEqual([`nuko-maintenance:${night}-catch-up`]);
  }).pipe(Effect.provide(layerReplay)),
);
