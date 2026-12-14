import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Project from "../project/ProjectService.ts";

/** The services t3_bot_approval needs beyond the Bot toolkit's, for tests that build the toolkit. */
export const nukoBotApprovalTestLayer = Layer.mergeAll(
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(Project.ProjectService)({}),
  Layer.mock(ServerConfig.ServerConfig)({ secretsDir: "/nonexistent/secrets" } as never),
  NodeCrypto.layer,
  Sqlite.layer({ filename: ":memory:" }),
);
