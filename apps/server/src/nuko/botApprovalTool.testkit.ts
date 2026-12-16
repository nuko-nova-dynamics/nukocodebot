import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Project from "../project/ProjectService.ts";

const realServices = makeMcpTestBaseLayer({ prefix: "t3-nuko-bot-approval-" });

/** The services t3_bot_approval needs beyond the Bot toolkit's, for tests that build the toolkit. */
export const nukoBotApprovalTestLayer = Layer.mergeAll(
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    ProjectionStore.ProjectionStoreV2.use(Effect.succeed),
  ),
  Layer.effect(Project.ProjectService, Project.ProjectService.use(Effect.succeed)),
  Layer.effect(ServerConfig.ServerConfig, ServerConfig.ServerConfig.use(Effect.succeed)),
).pipe(
  Layer.provide(realServices),
  Layer.merge(NodeCrypto.layer),
  Layer.merge(Sqlite.layer({ filename: ":memory:" })),
);
