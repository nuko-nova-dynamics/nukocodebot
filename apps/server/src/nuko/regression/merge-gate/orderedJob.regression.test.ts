import { assert, beforeEach, describe, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ensureBotWakeBatch } from "../../botWakeBatch.ts";
import { workersBehindMessages } from "../../constitution/carriedOrder.ts";
import {
  activeConstitutionStore,
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import type { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;
const own = ThreadId.make("worker-own");

const orderedAudit = <A, E>(
  use: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-1", "Audit the panel and fix it.", pm(3));
        yield* world.messages(checkout, "Panel audit", pm(3, 1));
        return yield* use(world);
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const wakeOf = Effect.fnUntraced(function* (batch: string, ...workers: ReadonlyArray<ThreadId>) {
  const sql = yield* SqlClient.SqlClient;
  for (const worker of workers)
    yield* sql`
      INSERT INTO nuko_bot_wakes (wake_key, bot_thread_id, text, notification_json, queued_at,
        batch_id, subject_key)
      VALUES (${`${batch}:${worker}`}, ${harbor}, '', '{}', 1, ${batch}, ${`["env-home","${worker}"]`})
    `;
  return { id: MessageId.make(`bot-wake:${batch}`) };
});
const reports = (world: World, worker: ThreadId, turn: string, minute: number) =>
  world.says("bot", harbor, turn, "Found one.", pm(4, minute), { senderThreadId: worker });
const grantOf = (world: World, worker: ThreadId) =>
  world.endTurn.pipe(
    Effect.andThen(world.check(worker)),
    Effect.map(({ grantStatus }) => grantStatus),
  );

// Regression for #338
describe("a worker launched from a job's own updates", () => {
  it.effect("#338 belongs to the job the owner ordered", () =>
    Effect.forEach(["message", "wake"], (how) =>
      orderedAudit((world) =>
        Effect.gen(function* () {
          if (how === "message") yield* reports(world, checkout, "turn-2", 0);
          else
            yield* world.says(
              "report",
              harbor,
              "turn-2",
              "Found one.",
              pm(4),
              yield* wakeOf("one", checkout),
            );
          yield* world.messages(menu, "Fix the finding", pm(4, 1));
          assert.strictEqual(yield* grantOf(world, menu), "owner_task", how);
        }),
      ),
    ),
  );

  it.effect("#338 does not when anything else had a part in the turn", () =>
    Effect.forEach(
      [
        ["a routine", (world: World) => world.says("report", harbor, "turn-3", "Look.", pm(4, 2))],
        ["its own worker", (world: World) => reports(world, own, "turn-3", 2)],
        [
          "both workers' messages",
          (world: World) =>
            reports(world, checkout, "turn-3", 2).pipe(
              Effect.andThen(reports(world, own, "turn-3", 3)),
            ),
        ],
        [
          "both workers' updates in one wake",
          (world: World) =>
            wakeOf("two", checkout, own).pipe(
              Effect.flatMap((wake) =>
                world.says("report", harbor, "turn-3", "Two updates.", pm(4, 2), wake),
              ),
            ),
        ],
      ] as const,
      ([why, starts]) =>
        orderedAudit((world) =>
          Effect.gen(function* () {
            yield* world.says("report", harbor, "turn-2", "Time for the daily look.", pm(4));
            yield* world.messages(own, "Own idea", pm(4, 1));
            yield* starts(world);
            yield* world.messages(menu, "Another", pm(4, 4));
            assert.strictEqual(yield* grantOf(world, menu), "unrequested", why);
          }),
        ),
    ),
  );

  // Regression for #413
  it.effect("#413 names no worker behind updates when one of them has no known worker", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const behind = (wake: { readonly id: MessageId }) =>
        workersBehindMessages(sql, harbor, [
          { ...wake, createdBy: "agent", creationSource: "server" } as never,
        ]);
      assert.deepStrictEqual(yield* behind(yield* wakeOf("known", checkout, own)), [checkout, own]);
      const mixed = yield* wakeOf("mixed", checkout, own);
      yield* sql`UPDATE nuko_bot_wakes SET subject_key = NULL WHERE wake_key = ${`mixed:${own}`}`;
      assert.deepStrictEqual(yield* behind(mixed), []);
    }).pipe(provideSql),
  );

  it.effect("#338 never makes the Bot's own running worker the owner's", () =>
    orderedAudit((world) =>
      Effect.gen(function* () {
        yield* world.says("report", harbor, "turn-2", "Time for the daily look.", pm(4));
        yield* world.messages(own, "Own idea", pm(4, 1));
        yield* reports(world, checkout, "turn-3", 2);
        yield* world.messages(own, "And this", pm(4, 3));
        assert.strictEqual(yield* grantOf(world, own), "unrequested");
      }),
    ),
  );

  it.effect("#338 is held when the owner held one of the jobs behind the turn", () =>
    Effect.forEach([[checkout], [checkout, own], [own, checkout]], (workers) =>
      orderedAudit((world) =>
        Effect.gen(function* () {
          yield* world.says("owner", harbor, "turn-2", "Don't merge the panel work.", pm(3, 30));
          yield* world.messages(checkout, "Panel audit", pm(3, 31));
          yield* world.says("owner", harbor, "turn-3", "Yes, merge the menu when done.", pm(3, 40));
          yield* world.messages(own, "Menu", pm(3, 41));
          const wake = yield* wakeOf("jobs", ...workers);
          yield* world.says("report", harbor, "turn-4", "Updates.", pm(4), wake);
          yield* world.messages(menu, "Fix the finding", pm(4, 1));
          yield* world.endTurn;
          const { grantStatus } = yield* world.check(menu, undefined, (text) =>
            text.startsWith("Don't merge") ? { means: "holds" } : { means: "otherJob", job: own },
          );
          assert.strictEqual(grantStatus, "withheld", workers.join());
        }),
      ),
    ),
  );

  it.effect("#338 is held by the message that started a turn a worker then wrote in", () =>
    orderedAudit((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-2", "Don't merge anything yet.", pm(4));
        yield* reports(world, checkout, "turn-2", 1);
        yield* world.messages(menu, "Fix the finding", pm(4, 2));
        assert.strictEqual(yield* grantOf(world, menu), "withheld");
      }),
    ),
  );

  it.effect("#338 keeps the release branch the owner named for its one job", () =>
    orderedAudit((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-2", "Port this into release/2.0.", pm(3, 30));
        yield* world.messages(checkout, "Panel audit", pm(3, 31));
        yield* reports(world, checkout, "turn-3", 0);
        yield* world.messages(menu, "Fix the finding", pm(4, 1));
        yield* world.endTurn;
        const bundle = activeConstitutionStore().getVerifiedThreadBundle(menu);
        assert.deepStrictEqual(bundle?.payload.taskGrant?.allowedBaseBranches, ["release/2.0"]);
      }),
    ),
  );
});
