import type { NukoRsiMemoryCleanupEntry } from "@t3tools/contracts/nuko/rsi";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { NukoRemovedMemory } from "./NukoRemovedMemorySection";

const freeze: NukoRsiMemoryCleanupEntry = {
  id: "freeze",
  botThreadId: "bot-ada",
  botName: "Ada",
  engine: "hindsight",
  memory: "own",
  text: "The release freeze is on",
  reason: "until-passed",
  detail: "2026-12-05",
  keptText: null,
  status: "removed",
  error: null,
  removedAt: "2026-12-10T08:00:00.000Z",
  restoredAt: null,
};

it("puts a removed line back, and says when to try again while memory is being cleaned", async () => {
  const answers = ["busy", "restored"] as const;
  const asked: Array<string> = [];
  await using screen = await render(
    <NukoRemovedMemory
      entries={[freeze]}
      canUndo
      undo={async (entryId) => answers[asked.push(entryId) - 1] ?? "unavailable"}
    />,
  );
  await expect.element(screen.getByText("Past its end date", { exact: false })).toBeVisible();
  const undo = screen.getByRole("button", { name: "Undo" });
  await undo.click();
  await expect
    .element(screen.getByText("Try again in a few minutes", { exact: false }))
    .toBeVisible();
  await undo.click();
  await expect.element(screen.getByText("Back in memory")).toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(asked).toEqual(["freeze", "freeze"]);
});
