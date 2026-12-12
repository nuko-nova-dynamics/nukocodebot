import { EnvironmentId, type NukoOpenWorkItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotHeaderCounts } from "./botHeaderStatus.logic";

const home = EnvironmentId.make("home");
const buypower = EnvironmentId.make("buypower");
const open = (
  threadId: string,
  state: NukoOpenWorkItem["state"],
  environmentId?: EnvironmentId,
): NukoOpenWorkItem =>
  ({
    id: threadId,
    title: threadId,
    threadId,
    state,
    startedAt: "2026-12-10T00:00:00.000Z",
    changedAt: "2026-12-10T00:00:00.000Z",
    ...(environmentId === undefined ? {} : { environmentId }),
  }) as NukoOpenWorkItem;

describe("nukoBotHeaderCounts", () => {
  it("counts the board and open work on other machines, each thread once", () => {
    expect(
      nukoBotHeaderCounts({
        board: { working: [{ id: "local-1", environmentId: home }], needsYou: [] },
        openWork: [
          // The same thread as the board's worker: counted once.
          open("local-1", "running"),
          // A handoff to another Bot on this machine: not this Bot's worker.
          open("other-bot", "running"),
          open("other-bot-explicit", "needsInput", home),
          open("remote-1", "running", buypower),
          open("remote-2", "running", buypower),
          open("remote-3", "needsInput", buypower),
          open("done-1", "ended", buypower),
          open("closed-1", "closed"),
        ],
        botEnvironmentId: home,
      }),
    ).toEqual({ working: 3, needsYou: 1 });
  });

  it("counts nothing for a Bot with no workers", () => {
    expect(
      nukoBotHeaderCounts({
        board: { working: [], needsYou: [] },
        openWork: undefined,
        botEnvironmentId: home,
      }),
    ).toEqual({ working: 0, needsYou: 0 });
  });
});
