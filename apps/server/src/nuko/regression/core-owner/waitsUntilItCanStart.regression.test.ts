import { describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { messagesBot, QUEUE } from "../bot-messaging/ownerChat.testkit.ts";
import {
  assertWaits,
  bot,
  done,
  joins,
  later,
  other,
  othersTurnRuns,
  ownerStory,
  ownerWorks,
  ownerWrites,
  starts,
  story,
} from "./coreOwner.testkit.ts";

const workspaceIs = (state: "busy" | "free") =>
  Story.perform(
    `the workspace is ${state}`,
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      state === "busy"
        ? sql`
            UPDATE orchestration_v2_projection_runs
            SET payload_json = json_set(payload_json, '$.queueHeld', json('true'), '$.nukoWorkspaceHeld', json('true'))
            WHERE status = 'queued'
          `
        : sql`
            UPDATE orchestration_v2_projection_runs
            SET payload_json = json_remove(payload_json, '$.queueHeld', '$.nukoWorkspaceHeld')
            WHERE status = 'queued'
          `,
    ),
  );

// Regression for c596b6fa5e3
describe("what the owner writes while nothing can start", () => {
  it.effect(
    "c596b6fa5e3 waits while the workspace is busy, and starts by itself once it is free",
    () =>
      ownerStory(
        "workspace-busy",
        {},
        ownerWorks,
        Story.when(Thread.queue(bot, "And the poster?")),
        workspaceIs("busy"),
        done,
        Story.advance("10 minutes"),
        assertWaits("And the poster?"),
        workspaceIs("free"),
        Story.advance("1 minute"),
        starts(/And the poster/),
        done,
      ),
  );

  it.effect("c596b6fa5e3 at the limit of one model does not hold up a message for another", () =>
    ownerStory(
      "other-model",
      {},
      ownerWorks,
      Story.emit(
        Provider.turnFailed(bot, {
          message: "Usage limit reached",
          class: "usage_limit",
          resetInMs: 60 * 60_000,
        }),
      ),
      ownerWrites("And the poster?"),
      assertWaits("And the poster?"),
      Story.when(
        Thread.send(bot, "And the menu?", {
          deliveryIntent: "auto",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "other" },
        }),
      ),
      Story.turnStarts(bot, /And the menu/, { model: "other" }),
      joins(/And the poster/),
      done,
    ),
  );
});

const savingFilesTakesAMinute = Story.perform(
  "saving a turn's files takes a minute",
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      CREATE TRIGGER saving_takes_a_minute AFTER INSERT ON orchestration_v2_effect_outbox
      WHEN NEW.effect_type = 'checkpoint.capture'
      BEGIN
        UPDATE orchestration_v2_effect_outbox
        SET available_at = strftime('%Y-%m-%dT%H:%M:%fZ', NEW.available_at, '+60 seconds')
        WHERE effect_id = NEW.effect_id;
      END
    `,
  ),
);

// Regression for c596b6fa5e3
describe("a line behind a turn that ended and whose files are still being saved", () => {
  it.effect("c596b6fa5e3 goes on by itself once they are saved, the owner's message first", () =>
    story(
      "files-are-saved",
      {},
      othersTurnRuns,
      messagesBot(other, bot, "TWO", QUEUE, false),
      savingFilesTakesAMinute,
      done,
      later,
      assertWaits("TWO"),
      ownerWrites("And the poster?"),
      assertWaits("TWO", "And the poster?"),
      Story.advance("1 minute"),
      starts(/And the poster/),
    ),
  );
});
