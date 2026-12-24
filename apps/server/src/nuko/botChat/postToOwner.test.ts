import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { makeMcpTestBaseLayer } from "../../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { makePostToOwner } from "./postToOwner.ts";

const bot = ThreadId.make("thread:chief");
const shown = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.flatMap((item) => (item.type === "dynamic_tool" ? [sentMessageFromToolItem(item)] : []));

it.effect("puts one message in a Bot's chat and on Alex's phone queue, without a turn", () =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-chief"),
      threadId: bot,
      projectId: ProjectId.make("project:chief"),
      title: "Scout",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      botConfig: { enabled: true, muteChildren: false, chief: true },
      createdBy: "user",
      creationSource: "web",
    });

    const post = yield* makePostToOwner;
    yield* post(bot, "brief-1", "Needs you: pick a domain.");
    yield* post(bot, "brief-1", "Needs you: pick a domain.");

    const chat = yield* projections.getThreadSnapshotWindow(bot, {
      rowLimit: 50,
      userTurnLimit: 5,
    });
    assert.deepStrictEqual(shown(chat.projection.turnItems), ["Needs you: pick a domain."]);
    assert.lengthOf(chat.projection.runs, 0);
    const alerts = yield* sql<{ kind: string }>`SELECT kind FROM nuko_user_delivery_outbox`;
    assert.deepStrictEqual(
      alerts.map(({ kind }) => kind),
      ["send_to_user"],
    );
  }).pipe(Effect.provide(makeMcpTestBaseLayer({ name: "post-to-owner" }))),
);
