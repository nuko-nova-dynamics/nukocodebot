import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadBotConfig } from "../bots.ts";

/** A Bot config as a client or peer from before open work decodes it: the same, without the two fields. */
const {
  openWork: _openWork,
  openWorkHidden: _openWorkHidden,
  ...olderFields
} = ThreadBotConfig.fields;
const decodeOlder = Schema.decodeUnknownSync(Schema.Struct(olderFields));
const decodeCurrent = Schema.decodeUnknownSync(ThreadBotConfig);

const config = {
  enabled: true,
  muteChildren: false,
  messagedAt: "2026-11-29T14:00:00.000Z",
  messagedKind: "failedNight",
  chief: true,
  openWork: [
    {
      id: "item-1",
      title: "Build the release",
      threadId: "thread-worker",
      environmentId: "env-remote",
      machine: "builder",
      state: "ended",
      outcome: "unreadable",
      startedAt: "2026-11-29T13:00:00.000Z",
      changedAt: "2026-11-29T13:30:00.000Z",
      unreported: true,
      listedAt: "2026-11-29T14:30:00.000Z",
    },
    {
      id: "item-2",
      title: "Check disk",
      threadId: "thread-disk",
      state: "closed",
      startedAt: "2026-11-29T13:00:00.000Z",
      changedAt: "2026-11-29T13:10:00.000Z",
      reason: "Not needed.",
      closedBy: "julio",
    },
  ],
  openWorkHidden: 3,
};

describe("open work on a Bot's config", () => {
  it("decodes for an older client or peer, which drops the fields it does not know", () => {
    const older = decodeOlder(config);
    expect(older).not.toHaveProperty("openWork");
    expect(older).not.toHaveProperty("openWorkHidden");
    expect(older.messagedKind).toBe("failedNight");
  });

  it("round-trips for a current one", () => {
    const current = decodeCurrent(config);
    expect(current.openWork?.map((item) => item.state)).toEqual(["ended", "closed"]);
    expect(current.openWorkHidden).toBe(3);
  });
});
