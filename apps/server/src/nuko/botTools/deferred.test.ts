import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsAfter,
} from "@t3tools/contracts/nuko/botTools";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import * as ReadOutcome from "../readOutcome.ts";
import { makeNukoDeferredBotTools, nukoCombineToolChanges } from "./deferred.ts";

const server = (name: string) => ({ name, from: { kind: "nuko" as const } });
const app = { environmentId: EnvironmentId.make("env:here"), projectId: ProjectId.make("app") };
const skill = (name: string) => ({ name, from: { kind: "project" as const, project: app } });

const inOrder = (saved: NukoBotTools, changes: ReadonlyArray<NukoBotToolsChange>) =>
  changes.reduce((tools, change) => nukoBotToolsAfter(tools, change), saved);
/** Order in the list does not change what a Bot has, so sets are compared by name. */
const names = (tools: NukoBotTools) => ({
  skills: (tools.skills ?? []).map((ref) => ref.name).toSorted(),
  mcpServers: (tools.mcpServers ?? []).map((ref) => ref.name).toSorted(),
  secrets: [...(tools.secrets ?? [])].toSorted(),
});

describe("nukoCombineToolChanges", () => {
  it("leaves every name as applying the changes one by one does", () => {
    const saved: NukoBotTools = {
      skills: [skill("land")],
      mcpServers: [server("linear"), server("sentry")],
      secrets: ["LINEAR_TOKEN"],
    };
    const sequences: ReadonlyArray<ReadonlyArray<NukoBotToolsChange>> = [
      [{ add: { mcpServers: [server("behest")] } }, { remove: { mcpServers: [server("behest")] } }],
      [{ remove: { mcpServers: [server("linear")] } }, { add: { mcpServers: [server("linear")] } }],
      [
        { remove: { skills: [skill("land")] }, add: { skills: [skill("land")] } },
        { add: { secrets: ["SENTRY_TOKEN"] }, remove: { secrets: ["LINEAR_TOKEN"] } },
        { add: { secrets: ["LINEAR_TOKEN"] }, remove: { mcpServers: [server("sentry")] } },
      ],
      [
        { add: { mcpServers: [server("behest")] } },
        { add: { mcpServers: [server("behest")] } },
        { remove: { skills: [skill("land")] } },
      ],
    ];
    for (const changes of sequences) {
      const combined = nukoCombineToolChanges(changes);
      assert.deepStrictEqual(
        names(nukoBotToolsAfter(saved, combined)),
        names(inOrder(saved, changes)),
      );
      // Applying it again changes nothing, so a save that landed and is sent again is harmless.
      assert.deepStrictEqual(
        names(nukoBotToolsAfter(nukoBotToolsAfter(saved, combined), combined)),
        names(inOrder(saved, changes)),
      );
    }
  });
});

describe("a tool change request", () => {
  it.effect(
    "refuses and removes an item on transient read or dispatch errors instead of stranding an idle Bot",
    () =>
      Effect.gen(function* () {
        const queue = makeNukoDeferredBotTools();
        const report = ThreadId.make("bot:idle");
        const chief = ThreadId.make("bot:chief");

        // Persistent unreadable projection: fails and leaves nothing queued.
        const unreadable = yield* queue.request(
          report,
          { add: { mcpServers: [server("behest")] } },
          chief,
          {},
          {
            dispatch: () => Effect.void,
            read: Effect.succeed(ReadOutcome.unreadable()),
            homeSkills: () => Effect.succeed([]),
            tell: () => Effect.void,
          },
        );
        assert.include(unreadable.refused ?? "", "could not save the Bot's tools right now");
        assert.deepStrictEqual(queue.queued(report), []);

        // Transient non-busy dispatch error: fails and leaves nothing queued.
        const failedDispatch = yield* queue.request(
          report,
          { add: { mcpServers: [server("behest")] } },
          chief,
          {},
          {
            dispatch: () => Effect.fail({ cause: "database is locked" }),
            read: Effect.succeed(ReadOutcome.present({ tools: undefined, home: undefined })),
            homeSkills: () => Effect.succeed([]),
            tell: () => Effect.void,
          },
        );
        assert.include(failedDispatch.refused ?? "", "could not save the Bot's tools right now");
        assert.deepStrictEqual(queue.queued(report), []);

        // Single transient read glitch recovers on retry and saves cleanly.
        let reads = 0;
        let savedTools: NukoBotTools | undefined;
        const recovered = yield* queue.request(
          report,
          { add: { mcpServers: [server("behest")] } },
          chief,
          {},
          {
            dispatch: (command) =>
              Effect.sync(() => {
                savedTools = nukoBotToolsAfter(savedTools, command.nukoBotChain!.toolsChange!);
              }),
            read: Effect.sync(() =>
              (reads += 1) === 1
                ? ReadOutcome.unreadable()
                : ReadOutcome.present({ tools: savedTools, home: undefined }),
            ),
            homeSkills: () => Effect.succeed([]),
            tell: () => Effect.void,
          },
        );
        assert.isUndefined(recovered.refused);
        assert.deepStrictEqual(savedTools, { mcpServers: [server("behest")] });
        assert.deepStrictEqual(queue.queued(report), []);
      }),
  );
});
