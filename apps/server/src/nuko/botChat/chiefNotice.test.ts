import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { queuedRunsInDeliveryOrder } from "../../orchestration-v2/QueuedRunOrder.ts";

const CARD = "nuko-chief-question:card-1";
const waiting = (...messages: ReadonlyArray<{ readonly id: string; readonly by: string }>) =>
  queuedRunsInDeliveryOrder({
    messages: messages.map(({ id, by }) => ({ id, createdBy: by, creationSource: "web" })),
    runs: messages.map(({ id }, index) => ({
      id: `run:${id}`,
      ordinal: index + 1,
      queuePosition: index + 1,
      requestedAt: DateTime.makeUnsafe(index),
      status: "queued",
      userMessageId: id,
    })),
  } as never).map(({ userMessageId }) => userMessageId);

describe("a card for the chief of staff among ordinary messages", () => {
  it("comes after what the owner wrote and before what others wrote", () => {
    expect(
      waiting(
        { id: "others", by: "agent" },
        { id: "owners", by: "user" },
        { id: CARD, by: "agent" },
      ),
    ).toEqual(["owners", CARD, "others"]);
  });

  it("changes nothing when no card waits", () => {
    expect(waiting({ id: "others", by: "agent" }, { id: "owners", by: "user" })).toEqual([
      "others",
      "owners",
    ]);
  });
});
