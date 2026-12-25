import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  commandCalls: 0,
  botQuestions: [] as unknown[],
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentLabel: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? "Linked" : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: {
      tasks: [{ id: "task:webhook", title: "PR dispatcher" }],
      questions: state.botQuestions,
    },
  })) as never,
}));

// Model mention chips read the environment's provider models from its server config.
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { platform: { os: "linux" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
    },
  };
});

// The thread detail atoms are real, fed by one state atom the test writes.
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
    return state.commandResult;
  }) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.commandResult = undefined;
  state.commandCalls = 0;
  state.botQuestions = [];
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.commandCalls).toBe(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
});

it("strips the quoted question from queued question-card answers while keeping option and free-text answers visible", async () => {
  setup();
  state.botQuestions = [
    {
      questionId: "q-1",
      createdAt: "2026-12-06T00:00:00.000Z",
      question: "Instabox: laptop and box-2 cannot reach your Pro workspace.",
      options: [
        { label: "API token on each" },
        { label: "Full sign-in on each", detail: "Run instabox login on both" },
      ],
      status: "answered",
      answer: { option: 1 },
      picked: [1],
      answeredAt: "2026-12-06T00:01:00.000Z",
      delivery: "sent",
      unanchored: false,
    },
  ];
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued-opt", userMessageId: "nuko-question-answer:q-1" },
        text: "> Instabox: laptop and box-2 cannot reach your Pro workspace.\n>\n> B. Full sign-in on each\n> Run instabox login on both\n\nB",
        attachments: [],
      },
      {
        run: { id: "run:queued-free", userMessageId: "nuko-question-answer:q-2" },
        text: "> Enable nightly checks?\n\nOnly on weekdays, skip weekends.",
        attachments: [],
      },
      {
        run: { id: "run:queued-typed-letter", userMessageId: "nuko-question-answer:q-3" },
        text: "> Context.\n>\n> B. Apply to prod\n\nB",
        attachments: [],
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect.element(page.getByText("B. Full sign-in on each", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("Only on weekdays, skip weekends.", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("B", { exact: true })).toBeVisible();
  expect(page.getByText(/Instabox: laptop and box-2/).query()).toBeNull();
  expect(page.getByText(/Enable nightly checks\?/).query()).toBeNull();
  expect(page.getByText(/Apply to prod/).query()).toBeNull();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});

it("shows model mentions in a queued message as chips", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:mention"), userMessageId: "message:mention" },
        text: "Compare with model:codex/gpt-6.1 next",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect
    .element(page.getByRole("button", { name: "Model GPT-6.1. Show details" }))
    .toBeVisible();
  await expect
    .element(page.getByText("model:codex/gpt-6.1", { exact: false }))
    .not.toBeInTheDocument();
});

// nuko:
it("shows the owner's messages first and folds what Bots sent into one line", async () => {
  setup();
  const queuedRun = (id: string, text: string, sent: object) => ({
    run: { id: RunId.make(`run:${id}`), userMessageId: `message:${id}` },
    text,
    attachments: [],
    stopBlocksPromotion: false,
    message: {
      id: `message:${id}`,
      role: "user",
      text,
      createdAt: DateTime.makeUnsafe(0),
      ...sent,
    },
  });
  const fromBot = { createdBy: "agent", creationSource: "mcp", senderThreadId: "thread:lead" };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      queuedRun("one", "The checks are green.", fromBot),
      queuedRun("own", "And the poster?", { createdBy: "user", creationSource: "mobile" }),
      queuedRun("two", "The build is ready.", fromBot),
    ],
  };
  const steerShortcut = {
    key: "enter",
    metaKey: false,
    ctrlKey: false,
    shiftKey: true,
    altKey: false,
    modKey: true,
  };
  await using _screen = await renderQueue({ steerShortcut });

  await expect.element(page.getByText("And the poster?")).toBeVisible();
  await expect.element(page.getByText("The checks are green.")).not.toBeInTheDocument();
  expect(page.getByRole("button", { name: "Send now" }).elements()).toHaveLength(1);

  await page.getByRole("button", { name: "2 updates from Bots" }).click();
  await expect.element(page.getByText("The checks are green.")).toBeVisible();
  expect(page.getByRole("button", { name: "Send now" }).elements()).toHaveLength(1);

  await page.getByRole("button", { name: "The checks are green." }).click();
  expect(page.getByRole("button", { name: "Send now" }).elements()).toHaveLength(2);
  expect(document.querySelectorAll('[data-slot="kbd-group"]')).toHaveLength(1);
  await expect.element(page.getByRole("region", { name: "3 queued messages" })).toBeVisible();
});

// nuko:
it("keeps the send shortcut without sending when only a Bot's message waits", async () => {
  setup();
  state.workflow = {
    activeRun: null,
    canPromoteToSteer: false,
    canSendNow: true,
    queuedRuns: [
      {
        run: { id: RunId.make("run:bot"), userMessageId: "message:bot" },
        text: "The checks are green.",
        attachments: [],
        stopBlocksPromotion: false,
        message: {
          id: "message:bot",
          role: "user",
          text: "The checks are green.",
          createdAt: DateTime.makeUnsafe(0),
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: "thread:lead",
        },
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using _screen = await renderQueue({ ref });

  await expect.element(page.getByRole("button", { name: "1 update from Bots" })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);
});
