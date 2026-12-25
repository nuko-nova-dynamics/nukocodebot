import { assert, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_PUSH_WS_METHODS } from "@t3tools/contracts/nuko/push";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { BotService } from "../../bots/BotService.ts";
import {
  createDesktopPresenceTracker,
  NUKO_DESKTOP_PRESENCE_TTL_MS,
  shouldSuppressForDesktopActive,
} from "./desktopPresence.ts";
import { nukoPushRpcHandlers } from "./rpc.ts";
import { NukoPush } from "./service.ts";

const operatorSession: AuthenticatedSession = {
  sessionId: AuthSessionId.make("session-desktop"),
  subject: "desktop-bootstrap",
  method: "browser-session-cookie",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const readOnlySession: AuthenticatedSession = {
  sessionId: AuthSessionId.make("session-readonly"),
  subject: "one-time-token",
  method: "bearer-access-token",
  scopes: [AuthOrchestrationReadScope],
};

const makePushLayer = (tracker: ReturnType<typeof createDesktopPresenceTracker>) =>
  Layer.succeed(
    NukoPush,
    NukoPush.of({
      register: () => Effect.die("unused"),
      unregister: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      decorateSessions: (sessions) => Effect.succeed(sessions),
      setDesktopPresence: (viewerId, input) =>
        Effect.sync(() => tracker.set(viewerId, input, 1_000)),
      clearDesktopPresence: (viewerId) => Effect.sync(() => tracker.clear(viewerId)),
      sendUrgent: () => Effect.die("unused"),
      pagingBroken: () => Effect.void,
      changes: Stream.empty,
    }),
  );

it.effect(
  "requires operate scope, validates Bot threads, and clears presence on WS scope close",
  () =>
    Effect.gen(function* () {
      const tracker = createDesktopPresenceTracker(60_000);
      const botId = ThreadId.make("bot-1");
      const nonBotId = ThreadId.make("thread-plain");
      const botsLayer = Layer.mock(BotService)({
        isBot: (threadId) => Effect.succeed(threadId === botId),
      });
      const services = Layer.merge(makePushLayer(tracker), botsLayer);

      const roHandlers = yield* nukoPushRpcHandlers(readOnlySession).pipe(Effect.provide(services));
      const err = yield* Effect.flip(
        roHandlers[NUKO_PUSH_WS_METHODS.setDesktopPresence]({ threadId: botId, client: "web" }),
      );
      assert.strictEqual(err._tag, "EnvironmentAuthorizationError");
      assert.isFalse(tracker.isActive(botId, 1_000));

      const scope1 = yield* Scope.make();
      const scope2 = yield* Scope.make();
      const handlers1 = yield* nukoPushRpcHandlers(operatorSession).pipe(
        Effect.provideService(Scope.Scope, scope1),
        Effect.provide(services),
      );
      const handlers2 = yield* nukoPushRpcHandlers(operatorSession).pipe(
        Effect.provideService(Scope.Scope, scope2),
        Effect.provide(services),
      );

      yield* handlers1[NUKO_PUSH_WS_METHODS.setDesktopPresence]({
        threadId: botId,
        client: "desktop",
      });
      yield* handlers2[NUKO_PUSH_WS_METHODS.setDesktopPresence]({
        threadId: botId,
        client: "web",
      });
      assert.isTrue(tracker.isActive(botId, 1_000));

      yield* handlers2[NUKO_PUSH_WS_METHODS.setDesktopPresence]({
        threadId: nonBotId,
        client: "web",
      });
      assert.isTrue(tracker.isActive(botId, 1_000));

      yield* Scope.close(scope1, Exit.void);
      assert.isFalse(tracker.isActive(botId, 1_000));
      yield* Scope.close(scope2, Exit.void);
    }),
);

it.effect("ignores a stale in-flight isBot check after a newer clear or disconnect", () =>
  Effect.gen(function* () {
    const tracker = createDesktopPresenceTracker(60_000);
    const botId = ThreadId.make("bot-race");
    const gate = yield* Deferred.make<boolean>();
    const botsLayer = Layer.mock(BotService)({
      isBot: () => Deferred.await(gate),
    });
    const services = Layer.merge(makePushLayer(tracker), botsLayer);
    const scope = yield* Scope.make();
    const handlers = yield* nukoPushRpcHandlers(operatorSession).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(services),
    );

    const fiber = yield* Effect.forkChild(
      handlers[NUKO_PUSH_WS_METHODS.setDesktopPresence]({ threadId: botId, client: "desktop" }),
    );
    yield* Effect.yieldNow;
    yield* handlers[NUKO_PUSH_WS_METHODS.setDesktopPresence]({ threadId: null, client: "desktop" });
    yield* Deferred.succeed(gate, true);
    yield* Fiber.join(fiber);

    assert.isFalse(tracker.isActive(botId, 1_000));
    yield* Scope.close(scope, Exit.void);
  }),
);

it("tracks viewer presence TTL, isolates tabs, bounds capacity, and suppresses only ordinary messages", () => {
  const botA = ThreadId.make("bot-a");
  const botB = ThreadId.make("bot-b");
  const tracker = createDesktopPresenceTracker(10_000);
  expect(NUKO_DESKTOP_PRESENCE_TTL_MS).toBe(90_000);
  tracker.set("s:1", { threadId: botA, client: "desktop" }, 1_000);
  tracker.set("s:2", { threadId: botB, client: "web" }, 1_000);
  expect(tracker.isActive(botA, 10_999)).toBe(true);
  tracker.set("s:1", { threadId: botA, client: "desktop" }, 9_000);
  expect(tracker.isActive(botA, 19_000)).toBe(false);
  tracker.clear("s:2");
  expect(tracker.isActive(botB, 1_500)).toBe(false);
  for (let i = 0; i < 300; i += 1) {
    tracker.set(`v-${i}`, { threadId: ThreadId.make(`bot-${i}`), client: "web" }, 2_000 + i);
  }
  expect(tracker.isActive(ThreadId.make("bot-0"), 2_500)).toBe(false);
  expect(tracker.isActive(ThreadId.make("bot-299"), 2_500)).toBe(true);

  expect(shouldSuppressForDesktopActive({ kind: "message" })).toBe(true);
  expect(shouldSuppressForDesktopActive({ kind: "message", priority: "reply" })).toBe(true);
  expect(shouldSuppressForDesktopActive({ kind: "message", priority: "urgent" })).toBe(false);
  expect(shouldSuppressForDesktopActive({ kind: "failedNight" })).toBe(false);
  expect(shouldSuppressForDesktopActive({ kind: "approval" })).toBe(false);
  expect(shouldSuppressForDesktopActive({ kind: "question" })).toBe(false);
});
