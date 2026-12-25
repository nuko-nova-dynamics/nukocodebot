import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  NUKO_BOT_APPROVAL_GRACE_MS,
  type NukoBotNotifications,
} from "@t3tools/contracts/nuko/notifications";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureRoutineTables,
  insertRoutineOwner,
  updateRoutineOwner,
} from "../routines/routineStore.ts";
import {
  NUKO_LIST_ONLY_MESSAGE_PREFIX,
  nukoMessaged,
  nukoMessagedKind,
  nukoShownText,
  nukoStoredPreview,
} from "./messagedKind.ts";
import { nukoRelaySnapshot } from "./relay.ts";

const botId = ThreadId.make("thread:nico");
const bot = (
  notifications?: NukoBotNotifications,
  asked: ReadonlyArray<string> = [],
  config: Record<string, unknown> = {},
) => ({
  id: botId,
  lineage: { parentThreadId: null },
  botConfig: {
    enabled: true,
    muteChildren: false,
    ...config,
    ...(notifications ? { notifications } : {}),
    approvalQuestions: asked.map((requestId) => ({
      threadId: worker().id,
      requestId: RuntimeRequestId.make(requestId),
      question: "Deploy?",
      askedAt: "2026-11-28T17:00:00.000Z",
    })),
  },
});
const worker = (requestId = "req-1", createdAt = "2026-11-28T17:00:00.000Z") => ({
  id: ThreadId.make("thread:fix-login"),
  lineage: { parentThreadId: null },
  botConfig: null,
  pendingRuntimeRequest: {
    id: requestId,
    kind: "command",
    createdAt: DateTime.makeUnsafe(createdAt),
  },
});
const runStartedAt = DateTime.makeUnsafe("2026-11-28T16:59:00.000Z");
const runCompletedAt = DateTime.makeUnsafe("2026-11-28T17:00:00.000Z");
const threadsWith = (
  notifications?: NukoBotNotifications,
  asked: ReadonlyArray<string> = [],
  archivedAt: string | null = null,
  config: Record<string, unknown> = {},
) =>
  ({
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === worker().id
          ? { ...worker(), groupedUnderThreadId: botId, archivedAt: null }
          : {
              ...bot(notifications, asked, config),
              groupedUnderThreadId: null,
              archivedAt,
              title: "Nico",
              modelSelection: { model: "showcase" },
              latestRunStartedAt: runStartedAt,
              latestRunRequestedAt: runStartedAt,
              latestRunCompletedAt: runCompletedAt,
            },
      ),
    getThreadRecords: () => Effect.succeed({ turnItems: [] }),
  }) as never;
const snapshot = (phase: string) => ({ state: { phase }, subagentWait: null, reason: "snapshot" });
const noRepublish = () => Effect.void;
const noon = Date.parse("2026-11-28T17:00:00.000Z");

it.effect("publishes no card for what a Bot's settings or quiet hours keep from notifying", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon);
    const plain = yield* nukoRelaySnapshot(
      threadsWith(),
      Option.some(bot()),
      snapshot("completed"),
      noRepublish,
    );
    assert.isNull(plain.state);

    const listOnly = { message: "list" } as const;
    const sent = { messagedAt: "2026-11-28T16:59:30.000Z" };
    assert.isNull(
      (yield* nukoRelaySnapshot(
        threadsWith(listOnly, [], null, sent),
        Option.some(bot(listOnly)),
        snapshot("completed"),
        noRepublish,
      )).state,
    );
    // Classifies a Bot by its shell's current settings even when the awareness snapshot lacks botConfig.
    assert.isNull(
      (yield* nukoRelaySnapshot(
        threadsWith(listOnly, [], null, sent),
        Option.some({ id: botId, lineage: { parentThreadId: null }, botConfig: null }),
        snapshot("completed"),
        noRepublish,
      )).state,
    );
    const workerPhase = (phase: string, archivedAt: string | null = null) =>
      nukoRelaySnapshot(
        threadsWith(undefined, [], archivedAt),
        Option.some(worker()),
        snapshot(phase),
        noRepublish,
      ).pipe(Effect.map((result) => result.state));
    assert.isNull(yield* workerPhase("completed"));
    assert.deepEqual(yield* workerPhase("failed"), { phase: "failed" });
    assert.deepEqual(yield* workerPhase("completed", "2026-11-28T16:00:00.000Z"), {
      phase: "completed",
    });

    const quiet = {
      quietHours: { start: "22:00", end: "07:00", timeZone: "America/New_York" },
    } as const;
    yield* TestClock.setTime(Date.parse("2026-11-29T04:30:00.000Z"));
    assert.isNull(
      (yield* nukoRelaySnapshot(
        threadsWith(quiet),
        Option.some(bot(quiet)),
        snapshot("waiting_for_input"),
        noRepublish,
      )).state,
    );
  }),
);

it.effect("publishes a Bot completion only when its run stamped a message", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon);
    const completed = (config: Record<string, unknown>) =>
      nukoRelaySnapshot(
        threadsWith(undefined, [], null, config),
        Option.some(bot(undefined, [], config)),
        snapshot("completed"),
        noRepublish,
      );

    assert.isNull(
      (yield* completed({
        messagedAt: "2026-11-28T16:50:00.000Z",
        messagedKind: "failedNight",
        messagedListOnly: true,
      })).state,
    );
    assert.deepEqual(
      (yield* completed({
        messagedAt: "2026-11-28T16:59:30.000Z",
        messagedPriority: "reply",
      })).state,
      { phase: "completed" },
    );
    const heartbeatMessage = {
      messagedAt: "2026-11-28T16:59:30.000Z",
      messagedListOnly: true,
    };
    assert.isNull((yield* completed(heartbeatMessage)).state);
    assert.isNull(
      (yield* completed({
        messagedAt: "2026-11-28T16:50:00.000Z",
        messagedListOnly: true,
      })).state,
    );
  }),
);

it.effect(
  "holds a worker's approval during grace, publishes when asked or Bot archived, and respects list-only",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(noon + 60_000);
      const republished: Array<string> = [];
      const republish = (threadId: ThreadId) => Effect.sync(() => void republished.push(threadId));

      const early = yield* nukoRelaySnapshot(
        threadsWith(),
        Option.some(worker()),
        snapshot("waiting_for_approval"),
        republish,
      );
      assert.isNull(early.state);
      yield* SlowClock.adjust(NUKO_BOT_APPROVAL_GRACE_MS);
      assert.deepEqual(republished, [worker().id]);
      assert.deepEqual(
        (yield* nukoRelaySnapshot(
          threadsWith(),
          Option.some(worker()),
          snapshot("waiting_for_approval"),
          republish,
        )).state,
        { phase: "waiting_for_approval" },
      );

      yield* nukoRelaySnapshot(
        threadsWith({}, ["req-2"]),
        Option.some(bot({}, ["req-2"])),
        snapshot("running"),
        republish,
      );
      assert.deepEqual(republished, [worker().id, worker().id]);
      assert.deepEqual(
        (yield* nukoRelaySnapshot(
          threadsWith({}, ["req-2"]),
          Option.some(worker("req-2", "2026-11-28T17:03:00.000Z")),
          snapshot("waiting_for_approval"),
          republish,
        )).state,
        { phase: "waiting_for_approval" },
      );
      assert.isNull(
        (yield* nukoRelaySnapshot(
          threadsWith({ approval: "list" }, ["req-2"]),
          Option.some(worker("req-2", "2026-11-28T17:03:00.000Z")),
          snapshot("waiting_for_approval"),
          republish,
        )).state,
      );
      // An archived Bot is treated as gone, so its worker's approval publishes immediately.
      assert.deepEqual(
        (yield* nukoRelaySnapshot(
          threadsWith({}, [], "2026-11-28T16:00:00.000Z"),
          Option.some(worker("req-9")),
          snapshot("waiting_for_approval"),
          noRepublish,
        )).state,
        { phase: "waiting_for_approval" },
      );
    }),
);

it.effect("shows a routine change waiting for Alex on the Bot's card at notify only", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon);
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRoutineTables(sql);
    const taskId = ScheduledTaskId.make("scheduled-task:fast");
    yield* insertRoutineOwner(sql, taskId, botId);
    yield* updateRoutineOwner(sql, taskId, {
      pending: {
        title: "Check CI every minute",
        prompt: "Check CI.",
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: null,
        enabled: true,
        requestedAt: "2026-11-28T16:59:00.000Z",
      },
    });
    const card = (notifications: NukoBotNotifications) =>
      nukoRelaySnapshot(
        threadsWith(notifications),
        Option.some(bot(notifications)),
        {
          state: null as { readonly phase: string; readonly threadTitle?: string } | null,
          subagentWait: null,
        },
        noRepublish,
      ).pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
        } as never),
      );
    assert.deepInclude((yield* card({ routine: "notify" })).state, {
      phase: "waiting_for_approval",
      threadTitle: "Check CI every minute",
    });
    assert.isNull((yield* card({})).state);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("classifies message priority/list-only, shown text, and secret-safe stored previews", () => {
  const owner = { id: "m1", createdBy: "user" } as never;
  const wake = { id: "routine-wake:2", createdBy: "system" } as never;
  expect(
    nukoMessagedKind({ id: `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:1` } as never).nukoBotChain
      .messagedListOnly,
  ).toBe(true);
  expect(nukoMessagedKind(wake).nukoBotChain.messagedListOnly).toBeNull();
  expect(nukoMessagedKind(wake, null, true).nukoBotChain.messagedPriority).toBe("urgent");
  expect(nukoMessagedKind(owner).nukoBotChain.messagedPriority).toBe("reply");
  const steered = nukoMessagedKind(
    { id: `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:3` } as never,
    null,
    false,
    true,
  ).nukoBotChain;
  expect([steered.messagedPriority, steered.messagedListOnly]).toEqual(["reply", null]);
  const dream = nukoMessagedKind(
    { id: `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:dream:1` } as never,
    null,
    true,
    false,
  ).nukoBotChain;
  expect([dream.messagedListOnly, dream.messagedPriority]).toEqual([true, null]);

  expect(
    nukoShownText({
      chatTurn: false,
      replies: [{ text: "Private wrap-up.", at: 30 }],
      sent: [{ text: "The nightly merge failed.", at: 20 }],
    }),
  ).toBe("The nightly merge failed.");
  expect(
    nukoShownText({
      chatTurn: true,
      replies: [
        { text: "Looking.", at: 10 },
        { text: "Done.", at: 40 },
      ],
      sent: [{ text: "One more thing.", at: 60 }],
    }),
  ).toBe("One more thing.");
  expect(nukoShownText({ chatTurn: false, replies: [], sent: [] })).toBeUndefined();

  expect(nukoStoredPreview("The build is **green**.")).toBe("The build is green.");
  expect(nukoStoredPreview(`${"word ".repeat(26)}api_key=abcdef123456 is set.`)).toBeNull();
  expect(nukoStoredPreview("Added the key to ~/.ssh/authorized_keys and updated .env.")).toBe(
    "Added the key to ~/.ssh/authorized_keys and updated .env.",
  );
});

it.effect("previews the last reply when Alex joins a peer-started run", () =>
  Effect.gen(function* () {
    const runId = RunId.make("run:peer-steered");
    const peerStarter = {
      id: MessageId.make("m:peer"),
      role: "user" as const,
      text: "Check Joel's email.",
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      senderThreadId: ThreadId.make("thread:church"),
      runId,
      createdAt: DateTime.makeUnsafe("2026-12-08T15:00:00.000Z"),
    };
    const ownerSteer = {
      id: MessageId.make("m:owner"),
      role: "user" as const,
      text: "Also check staging for me",
      createdBy: "user" as const,
      creationSource: "web" as const,
      runId,
      createdAt: DateTime.makeUnsafe("2026-12-08T15:02:00.000Z"),
    };
    const peerReply = {
      id: MessageId.make("a:peer"),
      role: "assistant" as const,
      text: "Sent the findings to Example Church.",
      runId,
      createdAt: DateTime.makeUnsafe("2026-12-08T15:01:00.000Z"),
    };
    const ownerReply = {
      id: MessageId.make("a:owner"),
      role: "assistant" as const,
      text: "Staging is green too.",
      runId,
      createdAt: DateTime.makeUnsafe("2026-12-08T15:03:00.000Z"),
    };
    const latePeerSteer = {
      id: MessageId.make("m:peer-2"),
      role: "user" as const,
      text: "Also ping Example Studio.",
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      senderThreadId: ThreadId.make("thread:church"),
      runId,
      createdAt: DateTime.makeUnsafe("2026-12-08T15:04:00.000Z"),
    };
    const latePeerReply = {
      id: MessageId.make("a:peer-2"),
      role: "assistant" as const,
      text: "Pinged Example Studio for you.",
      runId,
      createdAt: DateTime.makeUnsafe("2026-12-08T15:05:00.000Z"),
    };
    const store = {
      getThreadRecords: (
        _threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter?: {
          readonly messageRoles?: ReadonlyArray<string>;
        },
      ) => {
        if (fields.includes("runs")) return Effect.succeed({ runs: [] });
        if (fields.includes("turnItems")) return Effect.succeed({ turnItems: [] });
        if (filter?.messageRoles?.includes("user")) {
          return Effect.succeed({ messages: [peerStarter, ownerSteer, latePeerSteer] });
        }
        return Effect.succeed({ messages: [peerReply, ownerReply, latePeerReply] });
      },
    } as never;

    const result = yield* nukoMessaged(store, botId, runId, peerStarter as never);
    assert.strictEqual(result.nukoBotChain.messagedPriority, "reply");
    assert.strictEqual(result.nukoBotChain.messagePreview, "Pinged Example Studio for you.");
  }),
);

it.effect(
  "uses ordinal-ordered turn items in nukoMessaged so a skewed clock never picks an earlier reply",
  () =>
    Effect.gen(function* () {
      const runId = RunId.make("run:mixed-turn-items");
      const miamiId = ThreadId.make("thread:miami");
      const turnItems = [
        {
          id: "item-owner",
          type: "user_message",
          messageId: MessageId.make("m:owner"),
          threadId: botId,
          runId,
          ordinal: 1,
          status: "completed",
          createdBy: "user",
          creationSource: "web",
          text: "Status?",
          startedAt: DateTime.makeUnsafe("2026-12-08T22:41:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-08T22:41:00.000Z"),
        },
        {
          id: "item-human-reply",
          type: "assistant_message",
          messageId: MessageId.make("a:human"),
          threadId: botId,
          runId,
          ordinal: 2,
          status: "completed",
          streaming: false,
          phase: "final_answer",
          text: "All green on staging.",
          completedAt: DateTime.makeUnsafe("2026-12-08T22:42:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-08T22:42:00.000Z"),
        },
        {
          id: "item-peer-steer",
          type: "user_message",
          messageId: MessageId.make("m:peer"),
          threadId: botId,
          runId,
          ordinal: 3,
          status: "completed",
          createdBy: "agent",
          creationSource: "server",
          senderThreadId: miamiId,
          text: "Example Studio's answer to your message:\n\nAll good.",
          startedAt: DateTime.makeUnsafe("2026-12-08T22:43:33.887Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-08T22:43:33.887Z"),
        },
        {
          id: "item-peer-reply",
          type: "assistant_message",
          messageId: MessageId.make("a:peer"),
          threadId: botId,
          runId,
          ordinal: 4,
          status: "completed",
          streaming: false,
          phase: "final_answer",
          text: "Nothing needs doing on my side either.",
          completedAt: DateTime.makeUnsafe("2026-12-08T22:43:36.825Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-08T22:43:36.825Z"),
        },
      ];
      const store = {
        getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) => {
          if (fields.includes("runs")) return Effect.succeed({ runs: [] });
          if (fields.includes("turnItems")) return Effect.succeed({ turnItems });
          return Effect.succeed({ messages: [] });
        },
      } as never;

      const result = yield* nukoMessaged(store, botId, runId, undefined);
      assert.strictEqual(
        result.nukoBotChain.messagePreview,
        "Nothing needs doing on my side either.",
      );
    }),
);
