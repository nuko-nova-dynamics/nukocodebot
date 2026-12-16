import "../../../test/fakeConnection";

import type { BotWorkerRequest } from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  replaceFakeThread,
  threadWithApproval,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { nukoRecordWorkerApprovalReceipt, readNukoWorkerReceipts } from "./botWorkerReceipts";

const BOT = { enabled: true as const, muteChildren: false };

async function openApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  return { router, screen };
}

function useSettings() {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    [Symbol.dispose]: () => {
      localStorage.clear();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

it("keeps an answered worker approval's receipt across a reload", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-receipts", 1), title: "Acme Ops", botConfig: BOT };
  const pending = {
    ...threadWithApproval("worker-receipts", { requestKind: "command", prompt: "pnpm test" }),
    title: "Fix the build",
    workerOf: bot.id,
  };
  using _env = installFakeEnvironment([bot, pending], { acceptCommands: true });
  await page.viewport(1280, 760);
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };

  {
    const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-receipts`);
    await expect
      .element(page.getByRole("region", { name: "Request from Fix the build" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Approve", exact: true }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
      ).toMatchObject({
        threadId: "worker-receipts",
        requestId: "worker-receipts-request",
        decision: "accept",
      }),
    );
    await vi.waitFor(() => expect(readNukoWorkerReceipts(botRef)).toHaveLength(1));
    const { pendingInShell: _pending, ...settled } = pending;
    replaceFakeThread({ ...settled, runtimeRequests: [] });
    await expect.element(page.getByText("You approved: Fix the build")).toBeVisible();
    await screen[Symbol.asyncDispose]();
  }

  const { screen: reopened } = await openApp(`/${ENVIRONMENT_ID}/bot-receipts`);
  await using _reopened = reopened;
  await expect.element(page.getByText("You approved: Fix the build")).toBeVisible();
});

it("records the decision another client made instead of closing the receipt", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-other-decision", 1), title: "Acme Ops", botConfig: BOT };
  const pending = {
    ...threadWithApproval("worker-other-decision", {
      requestKind: "command",
      prompt: "pnpm test",
    }),
    title: "Fix the build",
    workerOf: bot.id,
  };
  using _env = installFakeEnvironment([bot, pending], { acceptCommands: true });
  await page.viewport(1280, 760);
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };

  const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-other-decision`);
  await using _screen = screen;
  await expect
    .element(page.getByRole("region", { name: "Request from Fix the build" }))
    .toBeVisible();
  const { pendingInShell: _pending, ...settled } = pending;
  replaceFakeThread({
    ...settled,
    runtimeRequests: [
      {
        ...pending.runtimeRequests![0]!,
        status: "resolved",
        resolvedAt: pending.runtimeRequests![0]!.createdAt,
        decision: "acceptForSession",
      },
    ],
  });
  await expect
    .element(page.getByText("You allowed it for this session: Fix the build"))
    .toBeVisible();
  await expect
    .element(page.getByText("Closed without an answer: Fix the build"))
    .not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(readNukoWorkerReceipts(botRef)).toMatchObject([
      { requestId: "worker-other-decision-request", outcome: "allowed-session" },
    ]),
  );
});

it("upgrades an approval to allowed from now on when another client saves the rule", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-other-rule", 1), title: "Acme Ops", botConfig: BOT };
  const pending = {
    ...threadWithApproval("worker-other-rule", { requestKind: "command", prompt: "pnpm test" }),
    title: "Fix the build",
    workerOf: bot.id,
  };
  using _env = installFakeEnvironment([bot, pending], { acceptCommands: true });
  await page.viewport(1280, 760);
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };

  const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-other-rule`);
  await using _screen = screen;
  await expect
    .element(page.getByRole("region", { name: "Request from Fix the build" }))
    .toBeVisible();
  const { pendingInShell: _pending, ...settled } = pending;
  replaceFakeThread({
    ...settled,
    runtimeRequests: [
      {
        ...pending.runtimeRequests![0]!,
        status: "resolved",
        resolvedAt: pending.runtimeRequests![0]!.createdAt,
        decision: "accept",
      },
    ],
  });
  await expect.element(page.getByText("You approved: Fix the build")).toBeVisible();
  replaceFakeThread({
    ...bot,
    botConfig: {
      ...BOT,
      approvalRules: [
        {
          id: "rule-tests",
          kind: "allow",
          text: "Allow running pnpm test commands inside the worker's own workspace.",
          createdAt: "2026-12-01T10:00:00.000Z",
        },
      ],
    },
  });
  await expect.element(page.getByText("You allowed it from now on: Fix the build")).toBeVisible();
  await vi.waitFor(() =>
    expect(readNukoWorkerReceipts(botRef)).toMatchObject([
      { requestId: "worker-other-rule-request", outcome: "allowed-always" },
    ]),
  );
});

it("says a worker approval allowed from now on after a reload", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-allowed", 1), title: "Acme Ops", botConfig: BOT };
  using _env = installFakeEnvironment([bot], { acceptCommands: true });
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };
  const worker = {
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("worker-allowed"),
  };
  const request: BotWorkerRequest = {
    thread: worker,
    title: "Fix the build",
    approval: {
      requestId: RuntimeRequestId.make("approval-allowed"),
      requestKind: "command",
      detail: "pnpm test",
      createdAt: "2026-01-01T00:00:00.000Z",
      responseCapability: "live",
    },
  };
  nukoRecordWorkerApprovalReceipt(botRef, {
    thread: worker,
    requestId: request.approval.requestId,
    title: request.title,
    outcome: "allowed-always",
  });
  await page.viewport(1280, 760);
  const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-allowed`);
  await using _screen = screen;
  await expect.element(page.getByText("You allowed it from now on: Fix the build")).toBeVisible();
});

it("updates a closed receipt when its outcome is recorded afterwards", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-receipt-refresh", 1), title: "Acme Ops", botConfig: BOT };
  const pending = {
    ...threadWithApproval("worker-receipt-refresh", {
      requestKind: "command",
      prompt: "pnpm test",
    }),
    title: "Fix the build",
    workerOf: bot.id,
  };
  using _env = installFakeEnvironment([bot, pending], { acceptCommands: true });
  await page.viewport(1280, 760);
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };
  const workerRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: pending.id };

  const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-receipt-refresh`);
  await using _screen = screen;
  await expect
    .element(page.getByRole("region", { name: "Request from Fix the build" }))
    .toBeVisible();
  const { pendingInShell: _pending, ...settled } = pending;
  replaceFakeThread({ ...settled, runtimeRequests: [] });
  await expect.element(page.getByText("Closed without an answer: Fix the build")).toBeVisible();

  nukoRecordWorkerApprovalReceipt(botRef, {
    thread: workerRef,
    requestId: RuntimeRequestId.make(`${pending.id}-request`),
    title: pending.title,
    outcome: "allowed-always",
  });

  await expect.element(page.getByText("You allowed it from now on: Fix the build")).toBeVisible();
  await expect
    .element(page.getByText("Closed without an answer: Fix the build"))
    .not.toBeInTheDocument();
});

it("records a worker approval answered from the sidebar's Needs you row", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-sidebar-receipt", 1), title: "Acme Ops", botConfig: BOT };
  const pending = {
    ...threadWithApproval("worker-sidebar-receipt", {
      requestKind: "command",
      prompt: "pnpm test",
    }),
    title: "Fix the build",
    workerOf: bot.id,
  };
  const askedBot = {
    ...bot,
    botConfig: {
      ...BOT,
      approvalQuestions: [
        {
          threadId: pending.id,
          requestId: RuntimeRequestId.make("worker-sidebar-receipt-request"),
          question: "Allow Fix the build to run pnpm test?",
          askedAt: "2026-03-17T19:12:28.000Z",
        },
      ],
    },
  };
  using _env = installFakeEnvironment([askedBot, pending], { acceptCommands: true });
  await page.viewport(1280, 760);
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };

  const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-sidebar-receipt`);
  await using _screen = screen;
  const needsYou = page.getByRole("region", { name: "Needs you" });
  await expect.element(needsYou).toBeVisible();
  await userEvent.click(needsYou.getByRole("button", { name: "Yes", exact: true }));
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
    ).toMatchObject({
      threadId: "worker-sidebar-receipt",
      requestId: "worker-sidebar-receipt-request",
      decision: "accept",
    }),
  );
  await vi.waitFor(() =>
    expect(readNukoWorkerReceipts(botRef)).toMatchObject([
      {
        requestId: "worker-sidebar-receipt-request",
        title: "Fix the build",
        outcome: "approved",
      },
    ]),
  );
});

it("keeps a delayed receipt when merged receipts pass five", async () => {
  localStorage.clear();
  using _settings = useSettings();
  const bot = { ...threadWithHistory("bot-receipt-cap", 1), title: "Acme Ops", botConfig: BOT };
  const pending = {
    ...threadWithApproval("worker-receipt-cap", {
      requestKind: "command",
      prompt: "pnpm test",
    }),
    title: "Fix the build",
    workerOf: bot.id,
  };
  using _env = installFakeEnvironment([bot, pending], { acceptCommands: true });
  await page.viewport(1280, 760);
  const botRef: ScopedThreadRef = { environmentId: ENVIRONMENT_ID, threadId: bot.id };
  const workerRef: ScopedThreadRef = {
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("worker-receipt-history"),
  };
  localStorage.setItem(
    `t3code:nuko-worker-approval-receipts:v1:${ENVIRONMENT_ID}:${bot.id}`,
    JSON.stringify(
      ["A", "B", "C", "D", "E"].map((title, index) => ({
        thread: workerRef,
        requestId: RuntimeRequestId.make(`receipt-${title}`),
        title,
        outcome: "approved",
        settledAt: index + 1,
      })),
    ),
  );

  const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-receipt-cap`);
  await using _screen = screen;
  await expect
    .element(page.getByRole("region", { name: "Request from Fix the build" }))
    .toBeVisible();
  nukoRecordWorkerApprovalReceipt(botRef, {
    thread: workerRef,
    requestId: RuntimeRequestId.make("receipt-A"),
    title: "A",
    outcome: "approved",
  });
  const { pendingInShell: _pending, ...settled } = pending;
  replaceFakeThread({ ...settled, runtimeRequests: [] });
  await expect.element(page.getByText("Closed without an answer: Fix the build")).toBeVisible();
  await vi.waitFor(() => {
    const receipts = readNukoWorkerReceipts(botRef);
    expect(receipts).toHaveLength(5);
    expect(receipts.some((receipt) => receipt.requestId === "receipt-A")).toBe(true);
    expect(receipts.some((receipt) => receipt.requestId === "receipt-B")).toBe(false);
  });
});
