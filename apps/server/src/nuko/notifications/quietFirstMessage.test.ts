import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
  EventId,
  MessageId,
  type NukoBotChainUpdate,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { buildNukoPushDelivery } from "../push/events.ts";
import {
  at,
  baseMs,
  botId,
  envId,
  makeAssistantItem,
  makeMemoryProjectionStore,
  makeMessage,
  makeRun,
  makeSendToUserItem,
  makeUserItem,
  providerInstanceId,
  seedProjectionTables,
} from "./durableBotReplies.testkit.ts";
import {
  makeNukoPushOutboxDeliverer,
  makeNukoUserDeliveryProcessor,
  nukoStageUserDeliveries,
} from "./userDeliveryOutbox.ts";

const FIRST = "Checking the booking form first.";
const runId = RunId.make("run:quiet-first");

const play = Effect.fnUntraced(function* (input: {
  readonly sends: ReadonlyArray<{ readonly text: string; readonly urgent?: boolean }>;
  readonly closing?: string;
  readonly wake?: true;
}) {
  yield* TestClock.setTime(baseMs + 120_000);
  const sql = yield* SqlClient.SqlClient;
  const opener = makeMessage(
    MessageId.make("msg:open"),
    runId,
    "user",
    "Did the booking form fix work?",
    0,
    input.wake === true ? { createdBy: "system", creationSource: "server" } : {},
  );
  const closing =
    input.closing === undefined
      ? undefined
      : makeMessage(MessageId.make("msg:close"), runId, "assistant", input.closing, 59_000);
  const running = makeRun(runId, 1, opener.id, { status: "running", completedAt: null });
  const completed = makeRun(runId, 1, opener.id, { completedAt: at(60_000) });
  const sends = input.sends.map(({ text, urgent }, index) =>
    makeSendToUserItem(
      TurnItemId.make(`item:send-${index}`),
      runId,
      text,
      10_000 * (index + 1),
      urgent,
    ),
  );
  const store = makeMemoryProjectionStore({
    runs: [completed],
    messages: closing === undefined ? [opener] : [opener, closing],
    turnItems: [
      makeUserItem(opener, 0),
      ...sends,
      ...(closing === undefined ? [] : [makeAssistantItem(closing, 9)]),
    ],
    botConfig: { enabled: true, muteChildren: false },
  });
  const processor = makeNukoUserDeliveryProcessor({
    sql,
    engine: {
      dispatch: (command: {
        readonly botMessagedAt?: string;
        readonly nukoBotChain?: NukoBotChainUpdate;
      }) =>
        Effect.sync(() => {
          if (command.botMessagedAt !== undefined)
            store.botConfig = { ...store.botConfig, messagedAt: command.botMessagedAt };
          if (command.nukoBotChain !== undefined)
            store.botConfig = applyNukoBotChainUpdate(
              store.botConfig as never,
              command.nukoBotChain,
            ) as unknown as Record<string, unknown>;
        }),
    } as never,
    projections: store as never,
  });
  const alerts: Array<string> = [];
  const deliverer = makeNukoPushOutboxDeliverer({
    sql,
    environmentId: envId,
    projections: store as never,
    buildDelivery: buildNukoPushDelivery,
    listTargets: () => Effect.succeed([{ token: "iphone-1", registeredAt: baseMs }]),
    sendToTarget: (_target, delivery) =>
      Effect.sync(() => {
        if (delivery.kind === "alert") alerts.push(delivery.payload.aps.alert.body);
        return { status: "sent" as const };
      }),
  });
  const deliver = Effect.fnUntraced(function* (event: Record<string, unknown>) {
    yield* nukoStageUserDeliveries(sql, [
      {
        sequence: 1,
        event: { threadId: botId, runId, providerInstanceId, ...event },
      } as unknown as OrchestrationV2StoredEvent,
    ]);
    yield* processor.flush();
    yield* deliverer.flush();
  });

  yield* seedProjectionTables(sql, {
    runs: [running],
    messages: closing === undefined ? [opener] : [opener, closing],
  });
  const listOnly: Array<unknown> = [];
  for (const item of sends) {
    yield* deliver({
      id: EventId.make(`ev:${item.id}`),
      type: "turn-item.updated",
      occurredAt: item.updatedAt,
      payload: item satisfies OrchestrationV2TurnItem,
    });
    listOnly.push(store.botConfig.messagedListOnly);
  }
  const beforeEnd = [...alerts];
  yield* deliver({
    id: EventId.make("ev:done"),
    type: "run.updated",
    occurredAt: at(60_000),
    payload: completed,
  });
  return { alerts, beforeEnd, listOnly, endListOnly: store.botConfig.messagedListOnly };
});

it.layer(Layer.fresh(SqlitePersistence.layerMemory))(
  "the first message of an owner's turn",
  (it) => {
    it.effect("makes no sound, and the closing text alerts", () =>
      Effect.gen(function* () {
        const told = yield* play({ sends: [{ text: FIRST }], closing: "Yes, the form works." });
        assert.deepStrictEqual(told.beforeEnd, []);
        assert.deepStrictEqual(told.listOnly, [true]);
        assert.deepStrictEqual(told.alerts, ["Yes, the form works."]);
        assert.isUndefined(told.endListOnly);
      }),
    );

    it.effect("alerts at the end of the turn when it was the whole answer", () =>
      Effect.gen(function* () {
        for (const closing of [undefined, "Yes, the form works."]) {
          const told = yield* play({
            sends: [{ text: "Yes, the form works." }],
            ...(closing === undefined ? {} : { closing }),
          });
          assert.deepStrictEqual(told.beforeEnd, []);
          assert.deepStrictEqual(told.alerts, ["Yes, the form works."]);
          assert.isUndefined(told.endListOnly);
        }
      }),
    );

    it.effect("quiets only the first one, and never an urgent one", () =>
      Effect.gen(function* () {
        const blocked = yield* play({ sends: [{ text: FIRST }, { text: "The site is down." }] });
        assert.deepStrictEqual(blocked.alerts, ["The site is down."]);
        const urgent = yield* play({ sends: [{ text: "The site is down.", urgent: true }] });
        assert.deepStrictEqual(urgent.beforeEnd, ["The site is down."]);
        assert.deepStrictEqual(urgent.alerts, ["The site is down."]);
      }),
    );

    it.effect("leaves a private turn's message as it was", () =>
      Effect.gen(function* () {
        const told = yield* play({ sends: [{ text: "The export failed." }], wake: true });
        assert.deepStrictEqual(told.beforeEnd, ["The export failed."]);
        assert.deepStrictEqual(told.alerts, ["The export failed."]);
      }),
    );
  },
);
