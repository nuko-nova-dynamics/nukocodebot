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
  ownerStory,
  ownerWorks,
  ownerWrites,
  starts,
} from "./coreOwner.testkit.ts";

const setTries = (tries: number) =>
  Story.perform(
    `the first waiting message was tried ${tries} times`,
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.nukoTries', ${tries})
        WHERE status = 'queued' AND ordinal = 2
      `,
    ),
  );
const MORE_THAN_THE_CORE_CAN_READ = 5_000_000_000;

// Regression for #0
describe("when the core cannot decide", () => {
  it.effect("#0 what the owner writes is stored in line, and goes on once it can", () =>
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
});
