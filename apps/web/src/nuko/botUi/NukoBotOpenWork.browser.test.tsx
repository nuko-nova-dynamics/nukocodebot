import {
  EnvironmentId,
  ThreadId,
  type NukoOpenWorkItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render, type Screen } from "../../../test/render";

const fixture = vi.hoisted(() => ({
  shells: new Map<
    string,
    { botConfig: { openWork: NukoOpenWorkItem[]; openWorkHidden?: number } }
  >(),
}));

vi.mock("../../state/entities", () => ({
  useQuietThreadShell: ({ environmentId, threadId }: ScopedThreadRef) =>
    fixture.shells.get(JSON.stringify([environmentId, threadId])),
}));
vi.mock("../../components/RelativeTime", () => ({
  RelativeTime: () => "5 min ago",
}));

import { NukoBotOpenWork } from "./NukoBotOpenWork";

const ref = {
  environmentId: EnvironmentId.make("home-fixture"),
  threadId: ThreadId.make("bot-fixture"),
};
const workerId = ThreadId.make("fixture-worker");
const linkedId = EnvironmentId.make("linked-fixture");
const item = (title: string, overrides: Partial<NukoOpenWorkItem> = {}): NukoOpenWorkItem => ({
  id: title,
  title,
  threadId: workerId,
  state: "ended",
  startedAt: "2026-12-05T12:00:00Z",
  changedAt: "2026-12-05T12:05:00Z",
  ...overrides,
});
const project = (target: ScopedThreadRef, openWork: NukoOpenWorkItem[], openWorkHidden?: number) =>
  fixture.shells.set(JSON.stringify([target.environmentId, target.threadId]), {
    botConfig: { openWork, ...(openWorkHidden === undefined ? {} : { openWorkHidden }) },
  });

function row(screen: Screen, title: string) {
  return [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.startsWith(title),
  );
}

it("renders distinct terminal results for work whose outcome the Bot has not reported", async () => {
  fixture.shells.clear();
  const expected = [
    ["First task", "completed", "Run completed, not reported"],
    ["Second task", "failed", "Run failed, not reported"],
    ["Third task", "interrupted", "Run interrupted, not reported"],
    ["Fourth task", "cancelled", "Run cancelled, not reported"],
  ] as const;
  project(
    ref,
    expected.map(([title, outcome]) => item(title, { outcome })),
  );
  await using screen = await render(<NukoBotOpenWork threadRef={ref} />);
  const states = expected.map(
    ([title]) => row(screen, title)?.textContent?.slice(title.length).split(" · ")[0],
  );
  for (const [title] of expected) expect(row(screen, title)).toBeDefined();
  expect(new Set(states).size).toBe(expected.length);
  expect(states).toEqual(expected.map(([, , status]) => status));
});

it("keeps unknown, unreadable, active and closed work and opens the same scoped worker", async () => {
  fixture.shells.clear();
  project(
    ref,
    [
      item("Unknown result"),
      item("Unreadable work", {
        outcome: "unreadable",
        environmentId: linkedId,
        machine: "Fixture machine",
        unreported: true,
      }),
      item("Work has started", { state: "running", outcome: "completed" }),
      item("Quiet work", { state: "running", stalled: true }),
      item("Work needs a reply", { state: "needsInput" }),
      item("Dismissed work", { state: "closed", reason: "No longer needed", closedBy: "julio" }),
    ],
    2,
  );
  const unrelated = { ...ref, environmentId: EnvironmentId.make("other-fixture") };
  project(unrelated, [item("Other Bot on another machine", { state: "running" })]);

  await using screen = await render(<NukoBotOpenWork threadRef={ref} />);
  using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  const rowText = (name: string) => row(screen, name)?.textContent;
  expect(rowText("Unknown result")).toContain("Ended, not reported");
  expect(rowText("Unreadable work")).toContain("Can't be read, not reported");
  expect(rowText("Unreadable work")).toContain("On your list");
  expect(rowText("Work has started")).toContain("Running");
  expect(rowText("Work has started")).not.toContain("Run completed");
  expect(rowText("Quiet work")).toContain("No activity");
  expect(rowText("Work needs a reply")).toContain("Needs input");
  expect(rowText("Dismissed work")).toContain("Dismissed by you");
  expect(rowText("Dismissed work")).toContain("No longer needed");
  expect(screen.container.textContent).toContain("2 more not shown");
  expect(row(screen, "Other Bot")).toBeUndefined();
  await act(() => row(screen, "Unreadable work")?.click());
  expect(navigate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      to: "/$environmentId/$threadId",
      params: { environmentId: linkedId, threadId: workerId },
    }),
  );

  await screen.rerender(<NukoBotOpenWork threadRef={unrelated} />);
  expect(row(screen, "Unreadable work")).toBeUndefined();
  expect(rowText("Other Bot")).toContain("Running");
  expect(navigate).toHaveBeenCalledOnce();
});
