import { assert, beforeEach, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;

const play = <A, E>(
  story: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(story(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const verdict = ({
  autoMerge,
  grantStatus,
}: {
  readonly autoMerge: boolean;
  readonly grantStatus: string;
}) => `${autoMerge ? "merges" : "waits"}: ${grantStatus}`;

const startsOnItsOwn = Effect.fnUntraced(function* (world: World, worker: ThreadId) {
  yield* world.says("report", harbor, "turn-3", "Time for the daily look.", pm(3));
  yield* world.messages(worker, "Tidy the docs", pm(3, 1));
  yield* world.endTurn;
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly id: string }>`
    SELECT id FROM nuko_open_work WHERE bot_thread_id = ${harbor} AND thread_id = ${worker}
  `;
  const service = yield* OpenWork;
  assert.isTrue(
    yield* service.close({ botThreadId: harbor, id: row!.id, reason: "Done.", by: "bot" }),
  );
});

describe("an order that goes to a worker the Bot already has", () => {
  it.effect("counts when the owner's message joined a turn a report had opened", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* startsOnItsOwn(world, checkout);
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        yield* world.says("owner", harbor, "turn-4", "Redesign the till page.", pm(4, 1));
        yield* world.messages(checkout, "Redesign the till page", pm(4, 2));
        yield* world.endTurn;
        assert.strictEqual(verdict(yield* world.check(checkout)), "merges: owner_task");
      }),
    ),
  );

  it.effect("counts when the Bot hands it on in a later turn a worker opened", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* startsOnItsOwn(world, checkout);
        yield* world.says("owner", harbor, "turn-4", "Redesign every page.", pm(4));
        yield* world.messages(menu, "List every page", pm(4, 1));
        yield* world.endTurn;
        yield* world.says("bot", harbor, "turn-5", "Here is the list.", pm(5), {
          senderThreadId: menu,
        });
        yield* world.messages(checkout, "Redesign the till page", pm(5, 1));
        yield* world.endTurn;
        assert.strictEqual(verdict(yield* world.check(checkout)), "merges: owner_task");
      }),
    ),
  );
});
