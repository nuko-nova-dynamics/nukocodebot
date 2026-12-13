/**
 * Protected regression tests: Bots watch Behest mail with the agent token saved for Behest's MCP
 * server, without the behest CLI, and several Bots can watch it at once. See docs/nuko/regression-suite/approvals-behest-merge-gate.md.
 */
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { botId } from "../../routines/RoutineTestkit.ts";
import { behestAccess } from "../../watchers/sources.ts";
import {
  behestEvent,
  services,
  settleLastRun,
  setup,
} from "../../watchers/WatcherService.testkit.ts";

// Regression for #154: https://github.com/nuko-nova-dynamics/nuko/pull/154
it("#154 a Bot finds Behest's agent token on its MCP server, by name or by host", () => {
  const server = (url: string, value: string) => ({
    enabled: true,
    transport: {
      type: "http" as const,
      url,
      headers: [{ name: "authorization", value, sensitive: true }],
    },
  });
  assert.deepStrictEqual(behestAccess({ mail: server("https://atmybehest.com/mcp", "pm_1") }), {
    apiBase: "https://atmybehest.com/api",
    authorization: "Bearer pm_1",
  });
  assert.deepStrictEqual(
    behestAccess({ behest: server("https://mail.example.com/mcp", "") }),
    null,
  );
  // A named server with no usable token does not hide one saved on another Behest entry.
  assert.deepStrictEqual(
    behestAccess({
      behest: server("https://atmybehest.com/mcp", "Bearer ${BEHEST}"),
      mail: server("https://atmybehest.com/mcp", "Bearer pm_2"),
    }),
    { apiBase: "https://atmybehest.com/api", authorization: "Bearer pm_2" },
  );
});

// Regression for #264: https://github.com/nuko-nova-dynamics/nuko/pull/264
it.effect("#264 two Bots watch Behest, each with its own routine and mailbox", () => {
  const { world, state, run } = setup();
  const otherBot = ThreadId.make("thread:bot-two");
  world.addThread(otherBot, {
    title: "SH Example Health",
    botConfig: { enabled: true, muteChildren: false },
  });
  return run(
    Effect.gen(function* () {
      const { routines, watchers } = yield* services;
      state.answer = () => Effect.succeed(JSON.stringify({ events: [], cursor: 1 }));
      for (const [bot, mailbox] of [
        [botId, "mbx_a"],
        [otherBot, "mbx_b"],
      ] as const) {
        const routine = yield* routines.save(
          { botThreadId: bot, title: "Mail", prompt: "{{body}}", schedule: { type: "webhook" } },
          { kind: "user" },
        );
        yield* watchers.save({
          taskId: routine.task.id,
          botThreadId: bot,
          source: { type: "behest" },
          filters: [{ path: "body.mailboxId", op: "equals", value: mailbox }],
        });
      }
      assert.deepStrictEqual(
        (yield* watchers.list()).map((watcher) => watcher.botThreadId).toSorted(),
        [botId, otherBot].toSorted(),
      );

      state.answer = () =>
        Effect.succeed(
          JSON.stringify({
            events: [
              { ...behestEvent(2, "mail.arrived", "For A"), mailboxId: "mbx_a" },
              { ...behestEvent(3, "mail.arrived", "For B"), mailboxId: "mbx_b" },
            ],
            cursor: 3,
          }),
        );
      const launches = (count: number) =>
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          world.onLaunch.push(() => {
            if (world.launched.length >= count) Deferred.doneUnsafe(done, Effect.void);
          });
          return done;
        });
      const first = yield* launches(1);
      yield* TestClock.adjust("1 minute");
      yield* watchers.pollDue();
      yield* Deferred.await(first);
      const second = yield* launches(2);
      yield* settleLastRun(world);
      yield* Deferred.await(second);
      const texts = world.launched.map((launch) => launch.initialMessage!.text);
      assert.isTrue(texts.some((text) => text.includes("evt_2") && !text.includes("evt_3")));
      assert.isTrue(texts.some((text) => text.includes("evt_3") && !text.includes("evt_2")));
    }),
  );
});
