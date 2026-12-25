import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { SidebarProvider } from "~/components/ui/sidebar";
import { botChatEnvironment } from "~/nuko/botUi/state";
import { NeedsYouContext, type SharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { render } from "../../../test/render";
import { recordDeskConfirmation, resetDeskDecisionsForTests } from "./deskDecisions";
import { NukoChatDesk, useNukoChatDesk } from "./NukoChatDesk";

const envId = EnvironmentId.make("env-desk");
const makeShell = (id: string, title: string): EnvironmentThreadShell =>
  ({
    environmentId: envId,
    id: ThreadId.make(id),
    title,
    botConfig: {},
    lineage: { parentThreadId: null },
    hasPendingUserInput: false,
    source: {},
  }) as unknown as EnvironmentThreadShell;

const botA = makeShell("bot-a", "Ada");
const botB = makeShell("bot-b", "Bram");
const botC = makeShell("bot-c", "Cora");
const workerA = makeShell("worker-a", "Worker A");
const workerB = makeShell("worker-b", "Worker B");

const chatA: ScopedThreadRef = { environmentId: envId, threadId: botA.id };

function makeNeedsYou(items: ReadonlyArray<DeskItem<EnvironmentThreadShell>>): SharedNeedsYou {
  return {
    items,
    total: items.length,
    countByBot: new Map(),
  };
}

function CountAndDesk(props: {
  readonly chat: ScopedThreadRef | null;
  readonly onRender?: () => void;
}) {
  props.onRender?.();
  const desk = useNukoChatDesk(props.chat);
  return (
    <div>
      <span data-testid="desk-count">{desk.count}</span>
      <NukoChatDesk desk={desk} />
    </div>
  );
}

function createTestRouter(renderBody: () => ReturnType<typeof CountAndDesk>) {
  const rootRoute = createRootRoute({
    component: renderBody,
  });
  return createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

it("skips subscriptions, waiting scans, timeline scans, and re-renders on ordinary threads when Bots update", async () => {
  resetDeskDecisionsForTests();
  using turnItemsSpy = vi.spyOn(environmentThreadDetails, "quietVisibleTurnItemsValueAtom");
  using botLiveSpy = vi.spyOn(botChatEnvironment, "live");

  const proposalB: DeskItem<EnvironmentThreadShell> = {
    key: "proposal:bot-b:p1",
    bot: botB,
    worker: null,
    kind: "proposal",
    since: "2026-12-01T10:00:00.000Z",
    proposalId: "p1",
  };
  const questionC: DeskItem<EnvironmentThreadShell> = {
    key: "question:bot-c:w1",
    bot: botC,
    worker: workerB,
    kind: "question",
    since: "2026-12-01T10:00:00.000Z",
  };
  let waitingVisits = 0;
  const trackItems = (items: ReadonlyArray<DeskItem<EnvironmentThreadShell>>) =>
    new Proxy(items, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator || prop === "0" || prop === "1") {
          waitingVisits += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

  let hostRenders = 0;
  const router = createTestRouter(() => (
    <CountAndDesk
      chat={null}
      onRender={() => {
        hostRenders += 1;
      }}
    />
  ));
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <NeedsYouContext value={makeNeedsYou(trackItems([proposalB, questionC]))}>
          <RouterProvider router={router} />
        </NeedsYouContext>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByTestId("desk-count")).toHaveTextContent("0");
  expect(screen.container.querySelector("[data-nuko-chat-desk]")).toBeNull();
  expect(waitingVisits).toBe(0);
  expect(turnItemsSpy).not.toHaveBeenCalled();
  expect(botLiveSpy).not.toHaveBeenCalled();

  const rendersBeforeBotUpdate = hostRenders;
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <NeedsYouContext value={makeNeedsYou(trackItems([proposalB]))}>
          <RouterProvider router={router} />
        </NeedsYouContext>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  recordDeskConfirmation(proposalB, "Updated", [proposalB]);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect(hostRenders).toBe(rendersBeforeBotUpdate);
  expect(waitingVisits).toBe(0);
});

it("computes scoped desk candidates once and limits bot-chat subscriptions to the viewed Bot", async () => {
  resetDeskDecisionsForTests();
  using turnItemsSpy = vi.spyOn(environmentThreadDetails, "quietVisibleTurnItemsValueAtom");
  using botLiveSpy = vi.spyOn(botChatEnvironment, "live");

  const workerQuestionForA: DeskItem<EnvironmentThreadShell> = {
    key: "question:bot-a:worker-a",
    bot: botA,
    worker: workerA,
    kind: "question",
    since: "2026-12-01T10:00:00.000Z",
  };
  const proposalForB: DeskItem<EnvironmentThreadShell> = {
    key: "proposal:bot-b:p2",
    bot: botB,
    worker: null,
    kind: "proposal",
    since: "2026-12-01T10:00:00.000Z",
    proposalId: "p2",
  };
  const proposalForC: DeskItem<EnvironmentThreadShell> = {
    key: "proposal:bot-c:p3",
    bot: botC,
    worker: null,
    kind: "proposal",
    since: "2026-12-01T10:00:00.000Z",
    proposalId: "p3",
  };

  let waitingIterations = 0;
  const trackIterations = (items: ReadonlyArray<DeskItem<EnvironmentThreadShell>>) =>
    new Proxy(items, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) waitingIterations += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

  const routerA = createTestRouter(() => <CountAndDesk chat={chatA} />);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <NeedsYouContext
          value={makeNeedsYou(trackIterations([workerQuestionForA, proposalForB, proposalForC]))}
        >
          <RouterProvider router={routerA} />
        </NeedsYouContext>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByTestId("desk-count")).toHaveTextContent("1");
  expect(screen.container.querySelector("[data-nuko-chat-desk]")).not.toBeNull();
  expect(waitingIterations).toBe(1);
  expect(turnItemsSpy).not.toHaveBeenCalled();
  expect(botLiveSpy).not.toHaveBeenCalled();

  const proposalForA: DeskItem<EnvironmentThreadShell> = {
    key: "proposal:bot-a:p1",
    bot: botA,
    worker: null,
    kind: "proposal",
    since: "2026-12-01T10:00:00.000Z",
    proposalId: "p1",
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <NeedsYouContext value={makeNeedsYou([proposalForA, proposalForB, proposalForC])}>
          <RouterProvider router={routerA} />
        </NeedsYouContext>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByTestId("desk-count")).toHaveTextContent("1");
  const liveThreadIds = new Set(botLiveSpy.mock.calls.map(([arg]) => arg.input.threadId));
  expect([...liveThreadIds]).toEqual([botA.id]);
});
