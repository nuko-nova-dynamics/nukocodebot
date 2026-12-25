import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  clearNukoAnswerChoice,
  getNukoAnswerChoice,
} from "@t3tools/client-runtime/nuko/composer-typing";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type NukoBotQuestion,
  type NukoQuestionAnswerInput,
  type NukoQuestionAnswerResult,
  type NukoQuestionDismissInput,
} from "@t3tools/contracts/nuko/botChat";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { usePromptStashStore, writePromptStashStorageForTest } from "~/promptStashStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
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
    getCurrent: () => current,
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
  const dismissals: Array<NukoQuestionDismissInput> = [];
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
          answer: "options" in input.answer ? null : input.answer,
          answeredAt: "2026-12-04T02:00:00.000Z",
          delivery: "pending",
        },
      } satisfies NukoQuestionAnswerResult);
    },
  );
  const dismissHandler = answerRpc(
    NUKO_BOT_CHAT_WS_METHODS.dismissQuestion,
    (input: NukoQuestionDismissInput) => {
      dismissals.push(input);
      const existing =
        feed.getCurrent().find((q) => q.questionId === input.questionId) ?? initial[0]!;
      const closed: NukoBotQuestion = {
        ...existing,
        questionId: input.questionId,
        status: "answered",
        answer: null,
        answeredAt: "2026-12-04T02:05:00.000Z",
        delivery: "delivered",
        closed: { by: "owner" },
      };
      feed.push(feed.getCurrent().map((q) => (q.questionId === input.questionId ? closed : q)));
      return Effect.succeed(closed);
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
    clearNukoAnswerChoice(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, bot.id)));
    useComposerDraftStore.getState().clearComposerContent(scopeThreadRef(ENVIRONMENT_ID, bot.id));
    await screen[Symbol.asyncDispose]();
    dismissHandler[Symbol.dispose]();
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
    dismissals,
    [Symbol.asyncDispose]: dispose,
  };
}

describe("Bot question card draft targeting on web", () => {
  it("sends a plain message as a plain message while a card is open and leaves the card answerable", async () => {
    const openCard = question("card-292", "Close #292?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-plain-message-open-card", [openCard]);

    await expect.element(page.getByText("Close #292?")).toBeVisible();
    await expect.element(page.getByText("Answering: Close #292?")).not.toBeInTheDocument();

    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "What is it with the catchup - did we catch up or no");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));

    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1),
    );
    expect(ctx.answers).toEqual([]);

    // The card stayed open and its options still work later.
    await userEvent.click(page.getByRole("button", { name: "Yes" }));
    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "card-292",
          answer: { option: 0 },
        }),
      ]),
    );
  });

  it("moves the cursor to the pop-out's own message box for Something else", async () => {
    const card = question("card-popout", "Ship tonight?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using _ctx = await openBotChat("bot-something-else-popout", [card]);
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("bot-something-else-popout"));
    const chat = () => import("~/components/threadPopoutChat");
    expect(await openThreadPopout(threadRef, chat)).toBe(true);
    const popout = threadPopoutWindow(threadRef)!.document;
    const somethingElse = await vi.waitFor(() => {
      const card = popout.querySelector('[data-nuko-question-card="card-popout"]');
      const button = [...(card?.querySelectorAll("button") ?? [])].at(-1);
      expect(button?.textContent).toContain("Something else");
      return button!;
    });
    const inMessageBox = () => popout.activeElement?.getAttribute("contenteditable") === "true";
    await vi.waitFor(() => expect(inMessageBox()).toBe(true));
    somethingElse.focus();
    expect(inMessageBox()).toBe(false);
    somethingElse.click();
    await vi.waitFor(() => expect(inMessageBox()).toBe(true));
  });

  it("answers via Something else and clears the target so a follow-up message stays plain while another card is open", async () => {
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z", {
      unanchored: true,
    });
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-something-else-then-plain", [cardB, cardA]);

    const cardAContainer = page.elementLocator(
      ctx.screen.container.querySelector('[data-nuko-question-card="card-a"]')!,
    );
    await userEvent.click(cardAContainer.getByRole("button", { name: "Something else" }));
    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await expect.element(page.getByText("Type your answer", { exact: true })).toBeVisible();
    await userEvent.type(ctx.editor, "Only after the release.");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));

    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "card-a",
          answer: { text: "Only after the release." },
        }),
      ]),
    );
    ctx.feed.push([
      cardB,
      {
        ...cardA,
        status: "answered",
        answer: { text: "Only after the release." },
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "delivered",
      },
    ]);

    // Answering card A must not auto-target card B; the next message goes out as a plain message.
    await expect.element(page.getByText("Answering: Ship tonight?")).not.toBeInTheDocument();
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "What is the bridge");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));

    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1),
    );
    expect(ctx.answers).toHaveLength(1);
    await expect.element(page.getByText("Use staging?")).toBeVisible();
  });

  it("clears the card choice after an ordinary send so the next plain message does not answer the open card", async () => {
    const openCard = question("card-open", "Close #292?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-ordinary-send-clears-choice", [openCard]);

    await userEvent.click(page.getByRole("button", { name: "Something else" }));
    await expect.element(page.getByText("Answering: Close #292?")).toBeVisible();

    // Sending a slash command sends an ordinary message while leaving the card open.
    await userEvent.type(ctx.editor, "/status");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1),
    );
    expect(ctx.answers).toEqual([]);

    // The earlier card choice must not survive onto the next plain draft.
    await expect.element(page.getByText("Answering: Close #292?")).not.toBeInTheDocument();
    await userEvent.click(ctx.editor);
    await userEvent.type(ctx.editor, "What is the bridge");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(2),
    );
    expect(ctx.answers).toEqual([]);
  });

  it("holds a draft when its card is answered elsewhere instead of switching the bar to card B while sending a message", async () => {
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z", {
      unanchored: true,
    });
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-remote-answer-next", [cardB, cardA]);

    const cardAContainer = page.elementLocator(
      ctx.screen.container.querySelector('[data-nuko-question-card="card-a"]')!,
    );
    await userEvent.click(cardAContainer.getByRole("button", { name: "Something else" }));
    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await expect.element(page.getByText("Type your answer", { exact: true })).toBeVisible();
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

  // Undo keeps the draft's card binding, holding Send with "Already answered: <A>" when A closed
  // while the box was empty and never binding to B on its own.
  it("restores card A's binding on undo after A closed elsewhere, holding Send instead of binding to B", async () => {
    const mod = /mac/i.test(navigator.platform) ? "Meta" : "Control";
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z", {
      unanchored: true,
    });
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-undo-after-close", [cardB, cardA]);

    const cardAContainer = page.elementLocator(
      ctx.screen.container.querySelector('[data-nuko-question-card="card-a"]')!,
    );
    await userEvent.click(cardAContainer.getByRole("button", { name: "Something else" }));
    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await expect.element(page.getByText("Type your answer", { exact: true })).toBeVisible();
    await userEvent.type(ctx.editor, "Only after the release.");
    await userEvent.keyboard(`{${mod}>}a{/${mod}}{Backspace}`);

    // Another device answers card A while the composer is empty; bar clears instead of moving to B.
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
    await expect.element(page.getByText("Answering: Ship tonight?")).not.toBeInTheDocument();
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();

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

  it("preserves a stashed card binding on empty restore and detaches when appended to card B", async () => {
    const mod = /mac/i.test(navigator.platform) ? "Meta" : "Control";
    using _stashCleanup = {
      [Symbol.dispose]: () => {
        usePromptStashStore.setState({ entries: [] });
        writePromptStashStorageForTest("");
      },
    };
    const cardB = question("card-b", "Use staging?", "2026-12-04T01:00:00.000Z", {
      unanchored: true,
    });
    const cardA = question("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-stash-restore", [cardB, cardA]);

    const cardAContainer = page.elementLocator(
      ctx.screen.container.querySelector('[data-nuko-question-card="card-a"]')!,
    );
    await userEvent.click(cardAContainer.getByRole("button", { name: "Something else" }));
    await expect.element(page.getByText("Answering: Ship tonight?")).toBeVisible();
    await expect.element(page.getByText("Type your answer", { exact: true })).toBeVisible();
    await userEvent.type(ctx.editor, "Only after the release.");

    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));
    await expect.element(page.getByText("Answering: Ship tonight?")).not.toBeInTheDocument();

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
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: /Open stash/ }));
    await userEvent.click(
      page.getByRole("button", { name: /Restore stashed prompt: Only after the release\./ }),
    );
    await expect.element(page.getByText("Already answered: Ship tonight?")).toBeVisible();

    await userEvent.click(ctx.editor);
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));
    await expect.element(page.getByText("Answering: Use staging?")).not.toBeInTheDocument();

    const cardBContainer = page.elementLocator(
      ctx.screen.container.querySelector('[data-nuko-question-card="card-b"]')!,
    );
    await userEvent.click(cardBContainer.getByRole("button", { name: "Something else" }));
    await expect.element(page.getByText("Answering: Use staging?")).toBeVisible();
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

  const features = question(
    "card-m",
    "Which features should the film show?",
    "2026-12-04T02:00:00.000Z",
    {
      options: ["Chat", "Cards", "Routines", "Memory", "Workers", "Phone"].map((label) => ({
        label,
      })),
      multiSelect: true,
      unanchored: true,
    },
  );

  it("sends the options ticked on a multiple-choice card, with Send held until one is ticked", async () => {
    await using ctx = await openBotChat("bot-multi-select", [features]);

    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect.element(send).toBeDisabled();
    await userEvent.click(page.getByRole("checkbox", { name: "Phone" }));
    await userEvent.click(page.getByRole("checkbox", { name: "Chat" }));
    await expect.element(page.getByRole("checkbox", { name: "Chat" })).toBeChecked();
    await expect.element(page.getByRole("checkbox", { name: "Cards" })).not.toBeChecked();
    await expect.element(send).toBeEnabled();
    await userEvent.click(send);
    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({ questionId: "card-m", answer: { options: [0, 5] } }),
      ]),
    );
  });

  it("sends typed words with the options ticked on a multiple-choice card", async () => {
    await using ctx = await openBotChat("bot-multi-select-typed", [features]);

    await userEvent.click(page.getByRole("checkbox", { name: "Memory" }));
    await userEvent.click(page.getByRole("button", { name: "Something else" }));
    await expect
      .element(page.getByText("Answering: Which features should the film show?"))
      .toBeVisible();
    await userEvent.type(ctx.editor, "And the Mac app.");
    await userEvent.click(page.getByRole("button", { name: "Submit message" }));
    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "card-m",
          answer: { options: [3], text: "And the Mac app." },
        }),
      ]),
    );
  });

  it("dismisses an open card directly from the card and holds a bound draft when a Bot closes its card", async () => {
    const cardA = question("card-dismiss", "Rotate the staging key?", "2026-12-06T14:00:00.000Z", {
      unanchored: true,
    });
    const cardB = question("card-resolve", "Renew the domain?", "2026-12-06T15:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-card-dismiss", [cardA, cardB]);

    const cardAContainer = page.elementLocator(
      ctx.screen.container.querySelector(`[data-nuko-question-card="card-dismiss"]`)!,
    );
    await userEvent.click(cardAContainer.getByRole("button", { name: "Dismiss question" }));
    await vi.waitFor(() =>
      expect(ctx.dismissals).toEqual([{ threadId: ctx.bot.id, questionId: "card-dismiss" }]),
    );
    await expect.element(page.getByText("Rotate the staging key?")).not.toBeInTheDocument();

    // Target cardB via Something else, start typing, then have the Bot close cardB remotely.
    const cardBContainer = page.elementLocator(
      ctx.screen.container.querySelector(`[data-nuko-question-card="card-resolve"]`)!,
    );
    await userEvent.click(cardBContainer.getByRole("button", { name: "Something else" }));
    await userEvent.type(ctx.editor, "Hold off until Monday");
    ctx.feed.push([
      {
        ...cardB,
        status: "answered",
        delivery: "delivered",
        answeredAt: "2026-12-06T15:05:00.000Z",
        closed: { by: "bot", reason: "Alex answered in chat" },
      },
    ]);

    await expect.element(page.getByText("No longer open: Renew the domain?")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "This question is no longer open" }))
      .toBeDisabled();
    expect(ctx.answers).toEqual([]);
  });

  it("preserves a card choice across dismissal so an in-flight dictation holds instead of posting plain chat", async () => {
    const cardA = question("card-dictate", "Ship hotfix?", "2026-12-06T16:00:00.000Z", {
      unanchored: true,
    });
    await using ctx = await openBotChat("bot-dismiss-dictation", [cardA]);
    const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, ctx.bot.id));

    await userEvent.click(page.getByRole("button", { name: "Something else" }));
    expect(getNukoAnswerChoice(threadKey)).toEqual({ kind: "card", questionId: "card-dictate" });

    // Dismissing the card leaves the choice intact so nukoResolveDictationBinding keeps the captured card binding,
    // while an empty composer immediately stops showing the Answering banner.
    await userEvent.click(page.getByRole("button", { name: "Dismiss question" }));
    await expect.element(page.getByText("Answering: Ship hotfix?")).not.toBeInTheDocument();
    expect(getNukoAnswerChoice(threadKey)).toEqual({ kind: "card", questionId: "card-dictate" });
  });
});
