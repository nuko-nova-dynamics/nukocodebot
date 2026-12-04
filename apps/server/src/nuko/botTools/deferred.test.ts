import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsAfter,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe } from "vite-plus/test";

import {
  makeNukoDeferredBotTools,
  nukoCombineToolChanges,
  type NukoToolsNotice,
  type NukoToolsSaveTarget,
} from "./deferred.ts";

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

  it("keeps the home a change was made for", () => {
    assert.deepStrictEqual(
      nukoCombineToolChanges([{ add: { secrets: ["A"] } }, { whenHome: app }]),
      { add: { secrets: ["A"] }, whenHome: app },
    );
  });
});

describe("a tool change request", () => {
  it.effect("tells the asker what saved when its call is stopped during the save", () =>
    Effect.gen(function* () {
      const queue = makeNukoDeferredBotTools();
      const report = ThreadId.make("bot:report");
      const chief = ThreadId.make("bot:chief");
      const atMachine = { name: "behest", from: { kind: "machine" as const } };
      const placing = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const told: Array<NukoToolsNotice> = [];
      let tools: NukoBotTools | undefined;
      const target: NukoToolsSaveTarget<never> = {
        dispatch: (command) =>
          Effect.sync(() => {
            tools = nukoBotToolsAfter(tools, command.nukoBotChain!.toolsChange!);
          }),
        read: Effect.sync(() => ({ tools, home: undefined })),
        homeSkills: () => Effect.succeed([]),
        tell: (notice) => Effect.sync(() => void told.push(notice)),
        // Its call found behest in Nuko's settings; by the save it is on the machine.
        place: () =>
          Deferred.succeed(placing, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as({ change: { add: { mcpServers: [atMachine] } }, moved: [], nowhere: {} }),
          ),
      };
      const call = yield* queue
        .request(
          report,
          { add: { mcpServers: [server("behest")] } },
          chief,
          { given: { mcpServers: [atMachine] } },
          target,
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(placing);
      // Julio stops the chief while its save holds the lock; the save still finishes, and the
      // call that would have reported it returns nothing.
      const stopping = yield* Fiber.interrupt(call).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(stopping);
      assert.deepStrictEqual(tools, { mcpServers: [atMachine] });
      assert.deepStrictEqual(told, [
        {
          threadId: report,
          requestedBy: chief,
          change: { add: { mcpServers: [server("behest")] } },
          outcome: { saved: { add: { mcpServers: [atMachine] } }, nowhere: {} },
        },
      ]);
    }),
  );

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
            read: Effect.undefined,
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
            read: Effect.succeed({ tools: undefined, home: undefined }),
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
              (reads += 1) === 1 ? undefined : { tools: savedTools, home: undefined },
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
