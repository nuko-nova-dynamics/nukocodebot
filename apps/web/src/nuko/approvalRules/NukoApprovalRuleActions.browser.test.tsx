import {
  EnvironmentId,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const rule = {
  id: "rule-tests",
  kind: "allow" as const,
  text: "Allow running pnpm test commands inside the worker's own workspace.",
  createdAt: "2026-12-01T10:00:00.000Z",
};

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  change: vi.fn(),
  remove: vi.fn(),
  respond: vi.fn(),
  rules: [] as Array<unknown>,
}));

vi.mock(import("./useApprovalRules"), () => ({
  useNukoApprovalRules: () =>
    ({
      isBot: true,
      botName: "Ada",
      rules: mocks.rules,
      lapses: [],
      canEdit: true,
      add: mocks.add,
      change: mocks.change,
      remove: mocks.remove,
      dismissLapse: vi.fn(),
    }) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: () => mocks.respond as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

import { readNukoWorkerReceipts } from "~/components/bot/botWorkerReceipts";
import { NukoAlwaysAllowButton, NukoAutoApprovedLine } from "./NukoApprovalRuleActions";

const botRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-rules"),
  threadId: ThreadId.make("bot-ada"),
};
const worker: ScopedThreadRef = { ...botRef, threadId: ThreadId.make("worker-tests") };

it("shows the auto-approved line, and Edit rule opens that rule", async () => {
  mocks.rules = [rule];
  const openWorker = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <NukoAutoApprovedLine
        botRef={botRef}
        title="Fix flaky tests"
        ruleId={rule.id}
        onOpenWorker={openWorker}
      />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByText(/Auto-approved by your saved rule/)).toBeVisible();
  await screen.getByRole("button", { name: "Fix flaky tests" }).click();
  expect(openWorker).toHaveBeenCalledOnce();
  await screen.getByRole("button", { name: "Edit rule" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Rule" })).toHaveValue(rule.text);
});

it("Always allow next time approves the request, then saves the rule it shows", async () => {
  localStorage.clear();
  mocks.rules = [];
  mocks.respond.mockResolvedValue({ _tag: "Success" });
  mocks.add.mockResolvedValue(rule);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <NukoAlwaysAllowButton
        botRef={botRef}
        worker={worker}
        title="Run the tests"
        approval={{
          requestId: RuntimeRequestId.make("req-tests"),
          requestKind: "command",
          detail: "pnpm test --filter web",
          live: true,
        }}
      />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByText(/Adds the rule: Allow running pnpm test commands/))
    .toBeVisible();
  await screen.getByRole("button", { name: "Always allow next time" }).click();
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledWith("allow", rule.text));
  expect(mocks.respond).toHaveBeenCalledWith({
    environmentId: worker.environmentId,
    input: { threadId: worker.threadId, requestId: "req-tests", decision: "accept" },
  });
  expect(mocks.respond.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.add.mock.invocationCallOrder[0]!,
  );
  await vi.waitFor(() =>
    expect(readNukoWorkerReceipts(botRef)).toMatchObject([
      { requestId: "req-tests", title: "Run the tests", outcome: "allowed-always" },
    ]),
  );
});

it("records approved before the rule save finishes, then upgrades to allowed-always", async () => {
  localStorage.clear();
  mocks.rules = [];
  mocks.respond.mockResolvedValue({ _tag: "Success" });
  let resolveRule: (value: typeof rule) => void = () => {};
  mocks.add.mockReturnValue(
    new Promise((resolve) => {
      resolveRule = resolve;
    }),
  );
  const props = {
    botRef,
    worker,
    title: "Run the tests",
    approval: {
      requestId: RuntimeRequestId.make("req-slow-rule"),
      requestKind: "command",
      detail: "pnpm test --filter web",
      live: true,
    },
  };
  const first = await render(
    <AppAtomRegistryProvider>
      <NukoAlwaysAllowButton {...props} />
    </AppAtomRegistryProvider>,
  );
  await first.getByRole("button", { name: "Always allow next time" }).click();
  await vi.waitFor(() =>
    expect(readNukoWorkerReceipts(botRef)).toMatchObject([
      { requestId: "req-slow-rule", title: "Run the tests", outcome: "approved" },
    ]),
  );
  await first.unmount();
  await first[Symbol.asyncDispose]();

  const reopened = await render(
    <AppAtomRegistryProvider>
      <NukoAlwaysAllowButton {...props} />
    </AppAtomRegistryProvider>,
  );
  try {
    expect(readNukoWorkerReceipts(botRef)).toMatchObject([
      { requestId: "req-slow-rule", title: "Run the tests", outcome: "approved" },
    ]);
    resolveRule(rule);
    await vi.waitFor(() =>
      expect(readNukoWorkerReceipts(botRef)).toMatchObject([
        { requestId: "req-slow-rule", title: "Run the tests", outcome: "allowed-always" },
      ]),
    );
  } finally {
    await reopened[Symbol.asyncDispose]();
  }
});
