import { describe, expect, it } from "vite-plus/test";

import { nukoGroupQueue, nukoMovesInGroup } from "./queueGroups.ts";

const entry = (id: string, message: object) =>
  ({ run: { id }, message: { id, role: "user", text: id, ...message } }) as never;
const owner = (id: string) => entry(id, { createdBy: "user", creationSource: "mobile" });
const bot = (id: string) => entry(id, { createdBy: "agent", creationSource: "mcp" });
const nuko = (id: string) => entry(id, { createdBy: "agent", creationSource: "server" });
const ids = (entries: ReadonlyArray<{ readonly run: { readonly id: string } }>) =>
  entries.map(({ run }) => run.id);

describe("nukoGroupQueue", () => {
  it("keeps what people and schedules sent apart from what Bots sent", () => {
    const schedule = entry("nightly", { createdBy: "agent", scheduledTaskId: "task:nightly" });
    const groups = nukoGroupQueue([bot("a"), owner("b"), nuko("c"), schedule, owner("d")]);
    expect(ids(groups.own)).toEqual(["b", "nightly", "d"]);
    expect(ids(groups.fromBots)).toEqual(["a", "c"]);
  });
});

describe("nukoMovesInGroup", () => {
  it("moves the owner's message down past the owner's next one, not behind every Bot", () => {
    const queued = [owner("b"), owner("d"), bot("a")];
    const moves = nukoMovesInGroup(queued, nukoGroupQueue(queued).own, 0);
    expect(moves.map(({ id, beforeRunId }) => [id, beforeRunId])).toEqual([
      ["moveUp", undefined],
      ["moveDown", "a"],
    ]);
  });
});
