import { assert, it } from "@effect/vitest";
import { EnvironmentId, OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { nukoCheckProjectExists } from "./botProjectsTool.ts";

const here = EnvironmentId.make("environment:here");
const server = EnvironmentId.make("environment:server");
const scope = { environmentId: here } as McpInvocationContext.McpInvocationScope;

const forwarding = (known: ReadonlyArray<string>) =>
  Layer.mock(PeerForwarding.PeerForwarding)({
    links: () =>
      Effect.succeed({
        environmentId: here,
        links: [{ environmentId: server }],
        notListed: "",
      } as never),
    call: (_scope, _tool, _environmentId, params) =>
      known.includes((params as { projectId: string }).projectId)
        ? Effect.succeed({} as never)
        : Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The project was not found.",
            }),
          ),
  });

it.effect("adds a project on a linked machine only when that machine can read it", () =>
  Effect.gen(function* () {
    const check = (environmentId: EnvironmentId, projectId: string) =>
      nukoCheckProjectExists(scope, { environmentId, projectId: ProjectId.make(projectId) });
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(check(server, "infra"))));
    const missing = yield* Effect.flip(check(server, "gone"));
    assert.include(missing.message, "Could not find project gone");
    const unlinked = yield* Effect.flip(check(EnvironmentId.make("environment:nowhere"), "infra"));
    assert.include(unlinked.message, "No linked machine");
  }).pipe(Effect.provide(forwarding(["infra"]))),
);

it.effect("refuses a project on another machine when this one cannot reach others", () =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(
      nukoCheckProjectExists(scope, { environmentId: server, projectId: ProjectId.make("infra") }),
    );
    assert.include(refused.message, "cannot reach other machines");
  }),
);
