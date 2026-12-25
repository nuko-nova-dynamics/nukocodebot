import { assert, beforeEach, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { HandedJob } from "../../constitution/handedOrder.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import type { OwnerAnswer } from "../../pullRequests/ownerAnswers.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { harbor, makeHoldWorld, pm } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const FIRST = "The menu page still has the old look.";
const SECOND = "The photos page needs new pictures.";
const SECOND_WITH_NO = "The photos page needs new pictures, but don't merge it.";
const first = ThreadId.make("worker-first");
const second = ThreadId.make("worker-second");
const own = ThreadId.make("worker-own");

type How = "quoted" | "direct";
interface Turn {
  readonly orders: readonly [How, How];
  readonly secondOrder: string;
  readonly isLinked: boolean;
  readonly isSecondFirst: boolean;
}

const ownWorkAfter = (
  { orders, secondOrder, isLinked, isSecondFirst }: Turn,
  means: Readonly<Record<string, Omit<OwnerAnswer, "messageId">>>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(
      Effect.gen(function* () {
        const sends = (worker: ThreadId, atMs: number, job: HandedJob) =>
          isLinked
            ? world.messagesLinked(worker, "Work", atMs, "assignment", job)
            : world.messages(worker, "Work", atMs, false, job);
        const jobs = [
          { worker: first, how: orders[0], order: FIRST, hour: 1 },
          { worker: second, how: orders[1], order: secondOrder, hour: 2 },
        ];
        for (const { worker, how, order, hour } of jobs) {
          yield* world.says("owner", harbor, `turn-${hour}`, order, pm(hour));
          if (how === "quoted") {
            yield* world.endTurn;
            yield* world.says("report", harbor, `later-${hour}`, "All green.", pm(hour, 10));
          }
          const text = how === "quoted" ? `The owner wrote: "${order}"` : "Do it.";
          yield* sends(worker, pm(hour, 11), { text });
          yield* world.endTurn;
        }
        const reporting = isSecondFirst ? [second, first] : [first, second];
        for (const [n, senderThreadId] of reporting.entries())
          yield* world.says("bot", harbor, "reports", "Done.", pm(5, n), { senderThreadId });
        yield* sends(own, pm(5, 5), { text: "Tidy the docs." });
        yield* world.endTurn;
        return yield* world.answerAll(
          own,
          (text) => means[text] ?? { means: "nothing" },
          undefined,
          isLinked,
          pm(6),
        );
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const TURNS = (
  [
    ["quoted", "quoted"],
    ["direct", "quoted"],
    ["quoted", "direct"],
  ] as const
).flatMap((orders) =>
  [false, true].flatMap((isLinked) =>
    [false, true].map((isSecondFirst) => ({ orders, isLinked, isSecondFirst })),
  ),
);

describe("a Bot's own work, started in a turn that holds only reports of ordered workers", () => {
  // Regression for #521
  it.effect.each(TURNS)("#521 never merges when one of the orders was only quoted (%j)", (turn) =>
    Effect.gen(function* () {
      const checked = yield* ownWorkAfter({ ...turn, secondOrder: SECOND }, {});
      assert.isFalse(checked.autoMerge);
      assert.strictEqual(checked.grantStatus, "unrequested");
    }),
  );

  // Regression for #521
  it.effect.each(TURNS)("#521 never merges past a no in one of the orders (%j)", (turn) =>
    Effect.gen(function* () {
      const elsewhere = { means: "otherJob", job: second } as const;
      const checked = yield* ownWorkAfter(
        { ...turn, secondOrder: SECOND_WITH_NO },
        { [SECOND_WITH_NO]: elsewhere },
      );
      assert.isFalse(checked.autoMerge);
    }),
  );

  // Regression for #521
  it.effect.each(TURNS.flatMap((turn) => [FIRST, SECOND].map((order) => ({ ...turn, order }))))(
    "#521 merges when the Bot names the order it belongs to (%j)",
    ({ order, ...turn }) =>
      Effect.gen(function* () {
        const checked = yield* ownWorkAfter(
          { ...turn, secondOrder: SECOND },
          { [order]: { means: "orders" } },
        );
        assert.isTrue(checked.autoMerge);
      }),
  );
});
