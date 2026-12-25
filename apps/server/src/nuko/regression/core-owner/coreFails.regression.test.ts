import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Story, Thread } from "../../../../testkit/story/Story.ts";
import {
  assertAllRead,
  assertWaits,
  bot,
  done,
  joins,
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
