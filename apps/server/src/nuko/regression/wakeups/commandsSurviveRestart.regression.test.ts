import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { leadId, type OwnScopes, withWorkServer } from "../../lostWork.testkit.ts";

const COMMAND = "run evals";
const OTHER = "count votes";
type Server = Parameters<Parameters<typeof withWorkServer>[1]>[0];

const restarts = <A, E>(
  body: (world: {
    readonly ownScopes: OwnScopes;
    readonly prints: (text: string) => Effect.Effect<void>;
    readonly first: <B, F>(run: (server: Server) => Effect.Effect<B, F>) => Effect.Effect<B>;
    readonly again: <B, F>(run: (server: Server) => Effect.Effect<B, F>) => Effect.Effect<B>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-kept-commands-" });
    const ownScopes: OwnScopes = { output: `${dir}/out`, running: new Set(), stopped: [] };
    const server =
      (restarted: boolean) =>
      <B, F>(run: (server: Server) => Effect.Effect<B, F>) =>
        withWorkServer({ dbPath: `${dir}/state.sqlite`, restarted, ownScopes }, run);
    return yield* body({
      ownScopes,
      prints: (text) => fs.writeFileString(ownScopes.output, text).pipe(Effect.orDie),
      first: server(false),
      again: server(true),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const workerRunsCommand = (server: Server, commands: ReadonlyArray<string> = [COMMAND]) =>
  Effect.gen(function* () {
    yield* server.startLead;
    const { workerId } = yield* server.delegate;
    yield* server.leaveRunning(workerId, commands);
    yield* server.finishTurn(workerId);
    return workerId;
  });

// Regression for 56cec76402
it.effect(
  "56cec76402 a command outlives a planned restart and its thread gets the result once",
  () =>
    restarts(({ ownScopes, prints, first, again }) =>
      Effect.gen(function* () {
        const workerId = yield* first((server) =>
          workerRunsCommand(server).pipe(Effect.tap(() => server.plannedStop)),
        );
        yield* again((server) =>
          Effect.gen(function* () {
            yield* server.checkKeptCommands;
            assert.deepStrictEqual(yield* server.listed(workerId), [COMMAND]);
            assert.strictEqual(yield* server.autoSettle(workerId), "kept open");
            for (const threadId of [workerId, leadId])
              assert.deepStrictEqual(yield* server.told(threadId), []);
            yield* server.plannedStop;
          }),
        );
        const results = (texts: ReadonlyArray<string>) =>
          texts.filter((text) => text.includes("41 passed, 1 failed"));
        yield* prints("41 passed, 1 failed");
        ownScopes.running.clear();
        for (const _start of ["second", "third"])
          yield* again((server) =>
            Effect.gen(function* () {
              yield* server.checkKeptCommands;
              yield* server.checkKeptCommands;
              assert.lengthOf(results(yield* server.messagesTo(workerId)), 1);
              assert.deepStrictEqual(yield* server.listed(workerId), []);
            }),
          );
        assert.deepStrictEqual(ownScopes.stopped, []);
      }),
    ),
);

// Regression for 56cec76402
it.effect.each(["stops", "stops and goes on in", "settles"] as const)(
  "56cec76402 a command that outlived a restart ends for good when a person %s its thread",
  (action) =>
    restarts(({ ownScopes, first, again }) =>
      Effect.gen(function* () {
        ownScopes.refusesStops = 1;
        const workerId = yield* first((server) =>
          workerRunsCommand(server).pipe(Effect.tap(() => server.plannedStop)),
        );
        yield* again((server) =>
          Effect.gen(function* () {
            yield* action === "settles"
              ? server.dispatch({
                  type: "thread.settle",
                  commandId: server.commandId(),
                  threadId: workerId,
                })
              : server.stop(workerId);
            if (action === "stops and goes on in") yield* server.goOn(workerId);
            const before = yield* server.messagesTo(workerId);
            yield* server.checkKeptCommands;
            yield* server.checkKeptCommands;
            yield* server.checkKeptCommands;
            assert.lengthOf(ownScopes.stopped, 2);
            assert.strictEqual(ownScopes.running.size, 0);
            assert.deepStrictEqual(yield* server.messagesTo(workerId), before);
          }),
        );
      }),
    ),
);

// Regression for 56cec76402
it.effect(
  "56cec76402 a worker is told once which command a restart cut off, and to run it again",
  () =>
    restarts(({ first, again }) =>
      Effect.gen(function* () {
        const workerId = yield* first((server) => workerRunsCommand(server));
        for (const _start of ["first", "second"])
          yield* again((server) =>
            Effect.gen(function* () {
              yield* server.drain;
              const told = (yield* server.messagesTo(workerId)).filter((text) =>
                text.includes("Run each one whose result you still need again"),
              );
              assert.lengthOf(told, 1);
              assert.include(told[0], COMMAND);
            }),
          );
      }),
    ),
);

// Regression for 56cec76402
it.effect("56cec76402 two commands that end together each report, and neither stays listed", () =>
  restarts(({ ownScopes, prints, first, again }) =>
    Effect.gen(function* () {
      const workerId = yield* first((server) =>
        workerRunsCommand(server, [COMMAND, OTHER]).pipe(Effect.tap(() => server.plannedStop)),
      );
      yield* prints("done");
      ownScopes.running.clear();
      yield* again((server) =>
        Effect.gen(function* () {
          yield* server.checkKeptCommands;
          const texts = yield* server.messagesTo(workerId);
          for (const command of [COMMAND, OTHER])
            assert.lengthOf(
              texts.filter((text) => text.startsWith(`Background command ended: ${command}`)),
              1,
            );
          assert.deepStrictEqual(yield* server.listed(workerId), []);
        }),
      );
    }),
  ),
);

// Regression for 56cec76402
it.effect(
  "56cec76402 a command whose move a crash cut short is still found, and not reported lost",
  () =>
    restarts(({ ownScopes, first, again }) =>
      Effect.gen(function* () {
        ownScopes.crashesWhileMoving = true;
        const workerId = yield* first((server) =>
          workerRunsCommand(server).pipe(Effect.tap(() => server.plannedStop)),
        );
        yield* again((server) =>
          Effect.gen(function* () {
            yield* server.checkKeptCommands;
            assert.deepStrictEqual(yield* server.listed(workerId), [COMMAND]);
            assert.deepStrictEqual(yield* server.told(workerId), []);
          }),
        );
      }),
    ),
);
