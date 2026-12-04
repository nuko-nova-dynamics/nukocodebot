import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type NukoBotQuestion,
  type NukoQuestionAnswerInput,
  type NukoQuestionAnswerResult,
  type ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "~/composerDraftStore";
import { usePromptStashStore, writePromptStashStorageForTest } from "~/promptStashStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const question = (
  questionId: string,
  text: string,
  createdAt: string,
  fields: Partial<NukoBotQuestion> = {},
): NukoBotQuestion => ({
  questionId,
  createdAt,
  question: text,
  options: [{ label: "Yes" }, { label: "No" }],
  status: "open",
  answer: null,
  answeredAt: null,
  delivery: null,
  unanchored: false,
  ...fields,
});

function createBotChatFeed(threadId: ThreadId, initial: ReadonlyArray<NukoBotQuestion>) {
  let current: ReadonlyArray<NukoBotQuestion> = initial;
  const queues = new Set<Queue.Queue<NukoBotChatState>>();
  const state = (): NukoBotChatState => ({
    threadId,
    proposals: [],
    saves: [],
    questions: [...current],
  });
  const subscribe = answerRpc(NUKO_BOT_CHAT_WS_METHODS.subscribe, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<NukoBotChatState>();
        queues.add(queue);
        Queue.offerUnsafe(queue, state());
        return Stream.fromQueue(queue).pipe(
          Stream.ensuring(Effect.sync(() => void queues.delete(queue))),
        );
      }),
    ),
  );
  const push = (next: ReadonlyArray<NukoBotQuestion>) => {
    current = next;
    const snapshot = state();
    for (const queue of queues) Queue.offerUnsafe(queue, snapshot);
  };
  return {
    push,
    [Symbol.dispose]: () => subscribe[Symbol.dispose](),
  };
}

async function openBotChat(name: string, initial: ReadonlyArray<NukoBotQuestion>) {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  const base = threadWithHistory(name, 1);
  const bot = {
    ...base,
    title: "Nico",
    botConfig: { enabled: true as const, muteChildren: false },
  };
  const env = installFakeEnvironment([bot], { acceptCommands: true });
  const feed = createBotChatFeed(bot.id, initial);
  const answers: Array<NukoQuestionAnswerInput> = [];
  const answerHandler = answerRpc(
    NUKO_BOT_CHAT_WS_METHODS.answerQuestion,
    (input: NukoQuestionAnswerInput) => {
      answers.push(input);
      const existing = initial.find((q) => q.questionId === input.questionId) ?? initial[0]!;
      return Effect.succeed({
        accepted: true,
        question: {
          ...existing,
          questionId: input.questionId,
          status: "answered",
          answer: input.answer,
          answeredAt: "2026-12-04T02:00:00.000Z",
          delivery: "pending",
        },
      } satisfies NukoQuestionAnswerResult);
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1280, 860);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${bot.id}`] }),
  );
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  const dispose = async () => {
    useComposerDraftStore.getState().clearComposerContent(scopeThreadRef(ENVIRONMENT_ID, bot.id));
    await screen[Symbol.asyncDispose]();
    answerHandler[Symbol.dispose]();
    feed[Symbol.dispose]();
    env[Symbol.dispose]();
    style.remove();
  };
  let editor: HTMLElement;
  try {
    editor = await vi.waitFor(
      () => {
        const node = screen.container.querySelector<HTMLElement>(
          "[data-chat-composer-stack] [contenteditable=true]",
        );
        if (node === null) throw new Error("Composer editor did not mount");
        return node;
      },
      { timeout: 10_000 },
    );
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    bot,
    screen,
    editor,
    feed,
    answers,
    [Symbol.asyncDispose]: dispose,
  };
}

describe("Bot question card draft targeting on web", () => {
  it("holds a draft when its card is answered elsewhere instead of switching the bar to card B while sending a message", async () => {
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    await using ctx = await openBotChat("bot-remote-answer-next", [cardB, cardA]);

    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "Only after the release.");

    // Another device answers card A while card B still waits.
    ctx.feed.push([
      cardB,
      {
        ...cardA,
        status: "answered",
        answer: { option: 0 },
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "delivered",
      },
    ]);

    // The bar must stay honest: never show "Answering: Use staging?" while Send won't answer B.
    await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();

    // Send is blocked while the draft is still tied to answered card A.
    const sendButton = page.getByRole("button", { name: "This question was already answered" });
    await expect.element(sendButton).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(ctx.answers).toEqual([]);
    expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);

    // Fixing a typo keeps the draft tied to card A rather than retargeting to card B.
    await userEvent.type(ctx.editor, "!");
    await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();

    // Explicitly switching to card B updates the bar and makes Send answer card B.
    await userEvent.click(page.getByRole("button", { name: "Answer next" }));
    await expect.element(page.getByText("Answering: Use staging?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "card-b",
          answer: { text: "Only after the release.!" },
        }),
      ]),
    );
    expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);
  });

  it("lets the user explicitly send an answered card's draft as an ordinary message", async () => {
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    await using ctx = await openBotChat("bot-remote-answer-msg", [cardB, cardA]);

    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "Only after the release.");

    ctx.feed.push([
      cardB,
      {
        ...cardA,
        status: "answered",
        answer: { option: 1 },
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "delivered",
      },
    ]);

    await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Send a message instead" }));
    await expect.element(page.getByText("Already answered: Ship tonight?")).not.toBeInTheDocument();
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1),
    );
    expect(ctx.answers).toEqual([]);
  });

  it("keeps a draft bound to card A across a page reload, whether A stays open or is answered while away", async () => {
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    let persistedDraft: unknown = null;
    {
      await using ctx = await openBotChat("bot-reload-source", [cardB, cardA]);
      await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
      await userEvent.click(ctx.editor);
      await userEvent.type(ctx.editor, "Only after the release.");
      window.dispatchEvent(new Event("beforeunload"));
      const stored = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}") as {
        state?: { draftsByThreadKey?: Record<string, unknown> };
      };
      persistedDraft = stored.state?.draftsByThreadKey?.[`${ENVIRONMENT_ID}:${ctx.bot.id}`] ?? null;
      expect(persistedDraft).not.toBeNull();
    }

    const rehydrateInto = async (threadName: string) => {
      const key = `${ENVIRONMENT_ID}:${threadName}`;
      const raw = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}") as {
        version?: number;
        state?: {
          draftsByThreadKey?: Record<string, unknown>;
          draftThreadsByThreadKey?: Record<string, unknown>;
          logicalProjectDraftThreadKeyByLogicalProjectKey?: Record<string, string>;
        };
      };
      localStorage.setItem(
        COMPOSER_DRAFT_STORAGE_KEY,
        JSON.stringify({
          version: raw.version ?? 9,
          state: {
            draftThreadsByThreadKey: {},
            logicalProjectDraftThreadKeyByLogicalProjectKey: {},
            ...raw.state,
            draftsByThreadKey: {
              ...raw.state?.draftsByThreadKey,
              [key]: persistedDraft,
            },
          },
        }),
      );
      await useComposerDraftStore.persist.rehydrate();
    };

    // Case 1: reload while card A is still open — Send without editing must still answer card A.
    await rehydrateInto("bot-reload-still-open");
    {
      await using ctx = await openBotChat("bot-reload-still-open", [cardB, cardA]);
      await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Submit message" }));
      await vi.waitFor(() =>
        expect(ctx.answers).toEqual([
          expect.objectContaining({
            questionId: "card-a",
            answer: { text: "Only after the release." },
          }),
        ]),
      );
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);
    }

    // Case 2: reload after card A was answered on another device while card B still waits.
    await rehydrateInto("bot-reload-answered-away");
    {
      await using ctx = await openBotChat("bot-reload-answered-away", [
        cardB,
        {
          ...cardA,
          status: "answered",
          answer: { option: 0 },
          answeredAt: "2026-12-04T02:01:00.000Z",
          delivery: "delivered",
        },
      ]);
      await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();
      await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();
      // Editing a typo after reload must never silently rebind card A's words to card B.
      await userEvent.click(ctx.editor);
      await userEvent.type(ctx.editor, "!");
      await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "This question was already answered" }))
        .toBeDisabled();
    }
  });

  // Undo keeps the draft's card binding, holding Send with "Already answered: <A>" when A closed
  // while the box was empty and never binding to B on its own.
  it("restores card A's binding on undo after A closed elsewhere, holding Send instead of binding to B", async () => {
    const mod = /mac/i.test(navigator.platform) ? "Meta" : "Control";
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    await using ctx = await openBotChat("bot-undo-after-close", [cardB, cardA]);

    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "Only after the release.");
    await userEvent.keyboard(`{${mod}>}a{/${mod}}{Backspace}`);

    // Another device answers card A while the composer is empty; bar moves to card B.
    ctx.feed.push([
      cardB,
      {
        ...cardA,
        status: "answered",
        answer: { option: 0 },
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "delivered",
      },
    ]);
    await expect.element(page.getByText("Answering: Use staging?")).toBeVisible();

    // Undo restores A's deleted words with A's binding -> "Already answered: Ship tonight?" and
    // Send held, never binding to card B or sending an ordinary message unasked.
    await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
    await expect.element(ctx.editor).toHaveTextContent("Only after the release.");
    await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Answer next" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Send a message instead" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "This question was already answered" }))
      .toBeDisabled();
    expect(ctx.answers).toEqual([]);
    expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(0);

    // Explicit choice still works: "Send a message instead" unlocks ordinary Send.
    await userEvent.click(page.getByRole("button", { name: "Send a message instead" }));
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1),
    );
    expect(ctx.answers).toEqual([]);
  });

  // Undo while A is still open restores A's binding so Send answers A.
  it("restores card A's binding on undo while card A is still open so Send answers A", async () => {
    const mod = /mac/i.test(navigator.platform) ? "Meta" : "Control";
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    await using ctx = await openBotChat("bot-undo-while-open", [cardB, cardA]);

    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "Only after the release.");
    await userEvent.keyboard(`{${mod}>}a{/${mod}}{Backspace}`);

    await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
    await expect.element(ctx.editor).toHaveTextContent("Only after the release.");
    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "card-a",
          answer: { text: "Only after the release." },
        }),
      ]),
    );
    expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(0);
  });

  // Codex round 1 Blocker 5: stashing A's draft preserves A's binding on empty restore and never
  // appends A's text onto B's answer.
  it("preserves a stashed card binding on empty restore and detaches when appended to card B", async () => {
    const mod = /mac/i.test(navigator.platform) ? "Meta" : "Control";
    using _stashCleanup = {
      [Symbol.dispose]: () => {
        usePromptStashStore.setState({ entries: [] });
        writePromptStashStorageForTest("");
      },
    };
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    await using ctx = await openBotChat("bot-stash-restore", [cardB, cardA]);

    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "Only after the release.");

    // Stash card A's draft with Mod+S.
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

    // Another device answers card A while B still waits.
    ctx.feed.push([
      cardB,
      {
        ...cardA,
        status: "answered",
        answer: { option: 0 },
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "delivered",
      },
    ]);
    await expect.element(page.getByText("Answering: Use staging?")).toBeVisible();

    // Restoring A's stash into an empty composer restores A's binding -> "Already answered".
    await userEvent.click(page.getByRole("button", { name: /Open stash/ }));
    await userEvent.click(
      page.getByRole("button", { name: /Restore stashed prompt: Only after the release\./ }),
    );
    await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();

    // Stash A's draft again, start typing for B, then restore A's stash onto B's draft:
    // merged draft must detach to an ordinary message instead of sending A's words to B.
    await userEvent.click(ctx.editor);
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));
    await expect.element(page.getByText("Answering: Use staging?")).toBeVisible();

    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "Yes use staging.");
    await userEvent.click(page.getByRole("button", { name: /Open stash/ }));
    await userEvent.click(
      page.getByRole("button", { name: /Restore stashed prompt: Only after the release\./ }),
    );
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1),
    );
    expect(ctx.answers).toEqual([]);
  });
});
