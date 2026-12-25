import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import {
  assertAllRead,
  assertWaits,
  bot,
  done,
  joins,
  joinsUnread,
  MORE_THAN_THE_CORE_CAN_READ,
  ownerStory,
  ownerWorks,
  ownerWrites,
  setTries,
  starts,
} from "./coreOwner.testkit.ts";

const moveOrdinals = (by: number) =>
  Story.perform(
    `the numbers of the turns move by ${by}`,
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE orchestration_v2_projection_runs
        SET ordinal = ordinal + ${by},
            payload_json = json_set(payload_json, '$.ordinal', ordinal + ${by})
      `,
    ),
  );

// Regression for c596b6fa5e3
describe("when the core cannot decide", () => {
  it.effect("c596b6fa5e3 what the owner writes is stored in line, and goes on once it can", () =>
    ownerStory(
      "core-fails",
      {},
      ownerWorks,
      Story.when(Thread.queue(bot, "Later the menu")),
      setTries(MORE_THAN_THE_CORE_CAN_READ),
      ownerWrites("And the poster?"),
      assertWaits("Later the menu", "And the poster?"),
      done,
      Story.advance("5 seconds"),
      assertWaits("Later the menu", "And the poster?"),
      setTries(0),
      Story.advance("1 minute"),
      starts(/Later the menu/),
      joins(/And the poster/),
      done,
      assertAllRead("Check the deploy", "Later the menu", "And the poster?"),
      Story.projection(bot, ({ runs }) =>
        assert.isFalse(runs.some(({ status }) => status === "failed")),
      ),
    ),
  );

  it.effect("c596b6fa5e3 a message to an idle Bot waits too, and starts once it can", () =>
    ownerStory(
      "core-fails-idle",
      {},
      ownerWorks,
      done,
      moveOrdinals(MORE_THAN_THE_CORE_CAN_READ),
      ownerWrites("And the poster?"),
      assertWaits("And the poster?"),
      moveOrdinals(-MORE_THAN_THE_CORE_CAN_READ),
      Story.advance("1 minute"),
      starts(/And the poster/),
      done,
      assertAllRead("Check the deploy", "And the poster?"),
    ),
  );
});

const waitingRowsCanBeSaved = (can: boolean) =>
  Story.perform(
    can ? "waiting messages can be saved again" : "no waiting message can be saved",
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      can
        ? sql`DROP TRIGGER no_waiting_rows`
        : sql`
            CREATE TRIGGER no_waiting_rows BEFORE INSERT ON orchestration_v2_projection_runs
            WHEN NEW.status = 'queued'
            BEGIN SELECT RAISE(ABORT, 'disk full'); END
          `,
    ),
  );

// Regression for c596b6fa5e3
describe("when an unread message cannot be put back in line", () => {
  it.effect("c596b6fa5e3 it is tried again until it can, without the owner's help", () =>
    ownerStory(
      "put-back-fails",
      {},
      ownerWorks,
      ownerWrites("And the poster?"),
      joinsUnread(/And the poster/),
      waitingRowsCanBeSaved(false),
      done,
      Story.advance("1 minute"),
      assertWaits(),
      waitingRowsCanBeSaved(true),
      Story.advance("1 minute"),
      starts(/And the poster/),
      done,
      assertAllRead("Check the deploy", "And the poster?"),
    ),
  );
});

const firstOneCanJoin = (can: boolean) =>
  Story.perform(
    can ? "the first message can join again" : "that the first message joined cannot be saved",
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      can
        ? sql`DROP TRIGGER first_cannot_join`
        : sql`
            CREATE TRIGGER first_cannot_join BEFORE INSERT ON orchestration_v2_projection_runs
            WHEN NEW.ordinal = 2 AND NEW.status = 'cancelled'
            BEGIN SELECT RAISE(ABORT, 'disk full'); END
          `,
    ),
  );

// Regression for c596b6fa5e3
describe("when the owner's first of two messages cannot join the turn", () => {
  it.effect("c596b6fa5e3 the second waits with it, and both join in order once it can", () =>
    ownerStory(
      "first-cannot-join",
      {},
      ownerWrites("Check the deploy"),
      Story.call(Provider.startTurn, { threadId: bot }),
      ownerWrites("And the poster?"),
      ownerWrites("And the menu?"),
      firstOneCanJoin(false),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(bot)),
      Story.advance("5 seconds"),
      assertWaits("And the poster?", "And the menu?"),
      firstOneCanJoin(true),
      Story.advance("1 minute"),
      joins(/And the poster/),
      joins(/And the menu/),
      done,
      assertAllRead("Check the deploy", "And the poster?", "And the menu?"),
    ),
  );
});
