import { createMemoryHistory } from "@tanstack/react-router";
import {
  MessageId,
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type NukoBotDraft,
  type NukoBotQuestion,
  type NukoQuestionAnswerInput,
  type NukoQuestionAnswerResult,
  type NukoQuestionReplyInput,
  type OrchestrationV2TurnItem,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { nukoQuestionAnswerMessageId } from "@t3tools/shared/nuko/chatCards";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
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

// The fake server takes no uploads: a file Alex adds is held as this upload id.
vi.mock(import("./draftFileUpload"), () => ({
  uploadDraftFile: async () => "pending-11111111-2222-4333-8444-555555555555-png",
}));

const draft: NukoBotDraft = {
  kind: "email",
  to: "dana@acme.example",
  from: "support@acme.example",
  subject: "Sunday livestream",
  body: "Hi Dana,\n\nYes, the new booth works for Sunday.\n\nAlex",
};

const draftCard = (questionId: string): NukoBotQuestion => ({
  questionId,
  createdAt: "2026-12-09T15:00:00.000Z",
  question: "Send this reply to Dana?",
  options: [{ label: "Send" }, { label: "Discard" }],
  status: "open",
  answer: null,
  answeredAt: null,
  delivery: null,
  // Drawn above the composer: the fake chat holds no tool result for it.
  unanchored: true,
  aboveComposer: true,
  draft,
});

/** The Bot's chat with one draft card, whose answers the fake server records and settles. */
async function openDraftChat(
  name: string,
  card: NukoBotQuestion,
  options?: {
    readonly timeline?: boolean;
    readonly answeredInBotsFirst?: boolean;
    readonly botsFirst?: boolean;
    readonly nextBotWaits?: boolean;
    readonly contacts?: ReadonlyArray<{ readonly name: string; readonly address: string }>;
  },
) {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  const base =
    options?.nextBotWaits === true
      ? { ...threadWithQuestion(name, "Which day?"), pendingInShell: true as const }
      : threadWithHistory(name, 1);
  const anchor = base.items[0]!;
  const timelineItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make(`${name}-ask`),
    threadId: base.id,
    runId: anchor.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: base.items.length,
    status: "completed",
    title: null,
    startedAt: anchor.startedAt,
    completedAt: anchor.completedAt,
    updatedAt: anchor.updatedAt,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__t3_bot_ask",
    input: null,
    output: {
      nukoChat: {
        kind: "question",
        questionId: card.questionId,
        question: card.question,
        options: card.options,
        ...(card.draft === undefined ? {} : { draft: card.draft }),
      },
    },
  };
  const bot = {
    ...base,
    ...(options?.timeline === true ? { items: [...base.items, timelineItem] } : {}),
    ...(options?.answeredInBotsFirst === true
      ? {
          items: [...(options.timeline === true ? [timelineItem] : []), ...base.items].map((item) =>
            item.type === "user_message"
              ? {
                  ...item,
                  messageId: MessageId.make(nukoQuestionAnswerMessageId(card.questionId, 0)),
                  text: "Nuko: The user pressed Send on this email.",
                }
              : item,
          ),
        }
      : {}),
    title: "Nico",
    botConfig: { enabled: true as const, muteChildren: false },
  };
  const next = {
    ...threadWithQuestion(`${name}-next`, "Which room?"),
    pendingInShell: true as const,
    title: "Remi",
    botConfig: bot.botConfig,
  };
  const env = installFakeEnvironment(options?.nextBotWaits === true ? [bot, next] : [bot], {
    acceptCommands: true,
  });
  let current: NukoBotQuestion = card;
  const queues = new Set<Queue.Queue<NukoBotChatState>>();
  const push = (next: NukoBotQuestion) => {
    current = next;
    const state = { threadId: bot.id, proposals: [], saves: [], questions: [current] };
    for (const queue of queues) Queue.offerUnsafe(queue, state);
  };
  const subscribe = answerRpc(NUKO_BOT_CHAT_WS_METHODS.subscribe, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<NukoBotChatState>();
        queues.add(queue);
        Queue.offerUnsafe(queue, {
          threadId: bot.id as ThreadId,
          proposals: [],
          saves: [],
          questions: [current],
        });
        return Stream.fromQueue(queue).pipe(
          Stream.ensuring(Effect.sync(() => void queues.delete(queue))),
        );
      }),
    ),
  );
  const mailboxes = answerRpc(NUKO_BOT_CHAT_WS_METHODS.draftMailboxes, () =>
    Effect.succeed({
      mailboxes: [
        { mailboxId: "mb_outlook", address: "alex@acme.test" },
        { mailboxId: "mb_gmail", address: "alex@gmail.example" },
      ],
    }),
  );
  const contacts = answerRpc(NUKO_BOT_CHAT_WS_METHODS.draftContacts, () =>
    Effect.succeed({
      contacts: options?.contacts ?? [{ name: "Ana Ruiz", address: "ana.ruiz@example.com" }],
    }),
  );
  const answers: Array<NukoQuestionAnswerInput> = [];
  const answerHandler = answerRpc(
    NUKO_BOT_CHAT_WS_METHODS.answerQuestion,
    (input: NukoQuestionAnswerInput) => {
      answers.push(input);
      const picked = "option" in input.answer ? [input.answer.option] : [];
      const answered: NukoBotQuestion = {
        ...current,
        status: "answered",
        answer: "option" in input.answer ? { option: input.answer.option } : null,
        picked,
        ...("option" in input.answer && input.answer.draft !== undefined
          ? { sentDraft: input.answer.draft }
          : {}),
        answeredAt: "2026-12-09T15:01:00.000Z",
        delivery: "pending",
      };
      push(answered);
      return Effect.succeed({
        accepted: true,
        question: answered,
      } satisfies NukoQuestionAnswerResult);
    },
  );
  const replies: Array<NukoQuestionReplyInput> = [];
  const replyHandler = answerRpc(
    NUKO_BOT_CHAT_WS_METHODS.replyToQuestion,
    (input: NukoQuestionReplyInput) => {
      replies.push(input);
      if (input.draft !== undefined)
        push({ ...current, change: { id: "change-1", at: "2026-12-09T15:02:00.000Z" } });
      return Effect.succeed(current);
    },
  );
  const keepHandler = answerRpc(NUKO_BOT_CHAT_WS_METHODS.keepDraft, () => {
    const { change: _change, ...kept } = current;
    push(kept);
    return Effect.succeed(current);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...(options?.answeredInBotsFirst === true ||
    options?.nextBotWaits === true ||
    options?.botsFirst === true
      ? { nukoLayout: "conversations" as const }
      : {}),
  });
  await page.viewport(1280, 860);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${bot.id}`] }),
  );
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  return {
    router,
    answers,
    replies,
    push,
    card: () =>
      page.elementLocator(
        screen.container.querySelector(`[data-nuko-question-card="${card.questionId}"]`)!,
      ),
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      answerHandler[Symbol.dispose]();
      replyHandler[Symbol.dispose]();
      keepHandler[Symbol.dispose]();
      mailboxes[Symbol.dispose]();
      contacts[Symbol.dispose]();
      subscribe[Symbol.dispose]();
      env[Symbol.dispose]();
      style.remove();
    },
  };
}

describe("Bot draft card", () => {
  it("sends the draft with Alex's edits, then shows what was sent", async () => {
    await using ctx = await openDraftChat("bot-draft-send", draftCard("draft-send"));
    await expect.element(page.getByText("dana@acme.example")).toBeVisible();
    await expect.element(page.getByText("support@acme.example")).toBeVisible();
    const body = page.getByRole("textbox", { name: "Email body" });
    await expect.element(body).toHaveValue(draft.body);

    await userEvent.clear(body);
    await userEvent.type(body, "Hi Dana, yes. See you Sunday.");
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));

    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "draft-send",
          answer: { option: 0, draft: { ...draft, body: "Hi Dana, yes. See you Sunday." } },
        }),
      ]),
    );
    await expect
      .element(page.getByText("Approved with your edits. Waiting for the Bot."))
      .toBeVisible();
    await expect.element(page.getByText("Hi Dana, yes. See you Sunday.")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Email body" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Send", exact: true }))
      .not.toBeInTheDocument();
  });

  it("tells the chat in plain words that the email went out, and still shows exactly what went", async () => {
    const sentDraft = { ...draft, body: "Hi Dana, yes. See you Sunday." };
    const told: NukoBotQuestion = {
      ...draftCard("draft-told"),
      status: "answered",
      answer: { option: 0 },
      picked: [0],
      sentDraft,
      mail: { state: "sent" },
      answeredAt: "2026-12-09T15:01:00.000Z",
      delivery: "delivered",
    };
    await using ctx = await openDraftChat("bot-draft-told", told, {
      answeredInBotsFirst: true,
      timeline: true,
    });
    await expect.element(page.getByText("Send it", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("pressed Send");
    expect(document.querySelector("[data-nuko-draft-card]")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Show what was sent" }));
    await expect.element(page.getByText(sentDraft.body)).toBeVisible();
    await expect.element(page.getByText(draft.to)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Hide it" }));
    ctx.push({ ...told, mail: { state: "failed", reason: "the mailbox refused it" } });
    await expect.element(page.getByText("Not sent: the mailbox refused it")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Show the draft" })).toBeVisible();
  });

  it("changes the email on Alex's words, with his edits, and rests Send until he keeps it", async () => {
    await using ctx = await openDraftChat("bot-draft-change", draftCard("draft-change"), {
      botsFirst: true,
    });
    const send = page.getByRole("button", { name: "Send", exact: true });
    await userEvent.fill(page.getByRole("textbox", { name: "Email body" }), "Hi Dana, yes.");
    await userEvent.click(page.getByRole("button", { name: "Change it" }));
    await expect.element(page.getByText(/^Changing: /)).toBeVisible();
    await userEvent.keyboard("Offer Monday{Enter}");
    await vi.waitFor(() =>
      expect(ctx.replies).toMatchObject([
        {
          questionId: "draft-change",
          text: "Offer Monday",
          draft: { ...draft, body: "Hi Dana, yes." },
        },
      ]),
    );
    await expect.element(page.getByText(/^You asked for a change\./)).toBeVisible();
    await expect.element(send).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Discard" })).toBeEnabled();
    await expect.element(page.getByRole("textbox", { name: "Email body" })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Keep it as it was" }));
    await expect.element(send).toBeEnabled();
    await expect
      .element(page.getByRole("textbox", { name: "Email body" }))
      .toHaveValue("Hi Dana, yes.");
  });

  it("discards an email while a change is asked for", async () => {
    await using ctx = await openDraftChat("bot-draft-asked", {
      ...draftCard("draft-asked"),
      change: { id: "change-1", at: "2026-12-09T15:02:00.000Z" },
    });
    await userEvent.click(page.getByRole("button", { name: "Discard" }));
    await vi.waitFor(() =>
      expect(ctx.answers).toMatchObject([{ questionId: "draft-asked", answer: { option: 1 } }]),
    );
  });

  it("says what holds a change back, and keeps Alex's words", async () => {
    await using ctx = await openDraftChat("bot-draft-held", draftCard("draft-held"), {
      botsFirst: true,
    });
    await userEvent.fill(page.getByRole("textbox", { name: "Email body" }), "");
    await userEvent.click(page.getByRole("button", { name: "Change it" }));
    await userEvent.keyboard("Offer Monday{Enter}");
    await expect.element(page.getByText(/^The draft has no text\./)).toBeVisible();
    expect(ctx.replies).toHaveLength(0);
    await expect.element(page.getByText("Offer Monday")).toBeVisible();
  });

  it("names a changed subject without offering words to mark", async () => {
    await using _ctx = await openDraftChat("bot-draft-subject", {
      ...draftCard("draft-subject"),
      replaces: { questionId: "draft-old", draft: { ...draft, subject: "Livestream" } },
    });
    await expect.element(page.getByText("Also changed: Subject")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /changes$/ })).not.toBeInTheDocument();
  });

  it("marks what a new version changed, and rests Send while it arrives", async () => {
    const mail = {
      from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
      to: ["dana@acme.example"],
    };
    const before: NukoBotDraft = { ...draft, body: "Hi Dana, Friday works.", mail };
    await using ctx = await openDraftChat("bot-draft-version", {
      ...draftCard("draft-version"),
      replaces: { questionId: "draft-old", draft: before },
      draft: {
        ...before,
        body: "Hi Dana, Monday works.",
        mail: { ...mail, cc: ["lee@acme.example"] },
      },
    });
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect.element(page.getByText("Also changed: Cc")).toBeVisible();
    const marks = [...document.querySelectorAll("[data-nuko-draft-changes] mark")];
    expect(marks.map((mark) => mark.textContent)).toEqual(["Monday"]);
    await expect.element(send).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Hide changes" }));
    await expect
      .element(page.getByRole("textbox", { name: "Email body" }))
      .toHaveValue("Hi Dana, Monday works.");
    await expect.element(page.getByText("Also changed: Cc")).toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Email body" }), "Hi Dana, Tuesday.");
    await userEvent.click(page.getByRole("button", { name: "Show changes" }));
    expect(document.querySelector("[data-nuko-draft-changes]")?.textContent).toBe(
      "Hi Dana, Tuesday.",
    );
    await userEvent.click(send);
    await vi.waitFor(() =>
      expect(ctx.answers).toMatchObject([
        {
          questionId: "draft-version",
          answer: { draft: { body: "Hi Dana, Tuesday.", mail: { cc: ["lee@acme.example"] } } },
        },
      ]),
    );
  });

  it("rests Send for a moment when a new version takes the card's place", async () => {
    await using ctx = await openDraftChat("bot-draft-arrives", draftCard("draft-first"));
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect.element(send).toBeEnabled();
    ctx.push({
      ...draftCard("draft-second"),
      replaces: { questionId: "draft-first", draft },
      draft: { ...draft, body: "Hi Dana, Monday." },
    });
    await expect.element(send).toBeDisabled();
    await expect.element(send).toBeEnabled();
    expect(ctx.answers).toHaveLength(0);
  });

  it("discards the draft without sending it", async () => {
    await using ctx = await openDraftChat("bot-draft-discard", draftCard("draft-discard"));
    await userEvent.click(page.getByRole("button", { name: "Discard" }));
    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({ questionId: "draft-discard", answer: { option: 1 } }),
      ]),
    );
    await expect.element(page.getByText("Discarded. Waiting for the Bot.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Discard" })).not.toBeInTheDocument();
  });

  it("sends Alex's reply to the Bot and keeps the draft open", async () => {
    await using ctx = await openDraftChat("bot-draft-reply", draftCard("draft-reply"));
    const card = ctx.card();
    await userEvent.click(card.getByRole("button", { name: "Reply", exact: true }));
    await userEvent.type(
      card.getByRole("textbox", { name: "Reply to the Bot" }),
      "Too long. Say only that the booth works.",
    );
    await userEvent.click(card.getByRole("button", { name: "Send to Bot" }));

    await vi.waitFor(() =>
      expect(ctx.replies).toEqual([
        expect.objectContaining({
          questionId: "draft-reply",
          text: "Too long. Say only that the booth works.",
        }),
      ]),
    );
    expect(ctx.answers).toEqual([]);
    await expect.element(card.getByText("Your reply went to the Bot.")).toBeVisible();
    await expect.element(card.getByRole("textbox", { name: "Email body" })).toHaveValue(draft.body);
    await expect.element(card.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Discard" })).toBeVisible();
  });

  it("keeps Alex's edits and words while Alex looks at the next Bot, and sends the words by key", async () => {
    await using ctx = await openDraftChat("bot-draft-later", draftCard("draft-later"), {
      nextBotWaits: true,
    });
    const body = page.getByRole("textbox", { name: "Email body" });
    const words = page.getByRole("textbox", { name: "Reply to the Bot" });
    await userEvent.fill(body, "Hi Dana, Sunday works.");
    await userEvent.click(ctx.card().getByRole("button", { name: "Change it" }));
    await userEvent.fill(words, "Add the address.");
    const arrived = () => expect(ctx.router.state.location.pathname).toContain("-next");
    await vi.waitFor(
      async () => {
        if (ctx.router.state.location.pathname.includes("-next")) return;
        await userEvent.click(page.getByRole("button", { name: /^Later, open Remi/ }), {
          timeout: 1_000,
        });
        await vi.waitFor(arrived, { timeout: 500 });
      },
      { timeout: 10_000 },
    );
    await ctx.router.navigate({ to: `/${ENVIRONMENT_ID}/bot-draft-later` });
    await expect.element(body).toHaveValue("Hi Dana, Sunday works.");
    await expect.element(words).toHaveValue("Add the address.");

    await expect.element(page.getByRole("button", { name: /^Later, open Remi/ })).toBeVisible();
    await userEvent.click(words);
    await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
    await vi.waitFor(() =>
      expect(ctx.replies).toMatchObject([
        { text: "Add the address.", draft: { body: "Hi Dana, Sunday works." } },
      ]),
    );
    expect(ctx.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/bot-draft-later`);
  });

  it("updates when Alex sends it from another device", async () => {
    await using ctx = await openDraftChat("bot-draft-elsewhere", draftCard("draft-elsewhere"));
    await expect.element(page.getByRole("textbox", { name: "Email body" })).toBeVisible();
    ctx.push({
      ...draftCard("draft-elsewhere"),
      status: "answered",
      answer: { option: 0 },
      picked: [0],
      sentDraft: { ...draft, body: "Sent from my phone." },
      answeredAt: "2026-12-09T15:02:00.000Z",
      // A card above the composer leaves once the Bot has the answer; it shows until then.
      delivery: "pending",
    });
    await expect
      .element(ctx.card().getByText("Approved with your edits. Waiting for the Bot."))
      .toBeVisible();
    await expect.element(page.getByText("Sent from my phone.")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Email body" })).not.toBeInTheDocument();
    expect(ctx.answers).toEqual([]);
  });

  it("keeps every contact suggestion clickable on a draft card inside the chat timeline", async () => {
    const contacts = [
      { name: "Ana Alvarez", address: "ana.alvarez@example.com" },
      { name: "Ana Brown", address: "ana.brown@example.com" },
      { name: "Ana Chen", address: "ana.chen@example.com" },
      { name: "Ana Diaz", address: "ana.diaz@example.com" },
      { name: "Ana Evans", address: "ana.evans@example.com" },
      { name: "Ana Zhang", address: "ana.zhang@example.com" },
    ];
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "(no recipient)",
      body: "Hi",
      subject: "Hi",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: [],
      },
    };
    const timelineCard: NukoBotQuestion = {
      ...draftCard("draft-timeline-suggestions"),
      question: "Send this email to Acme Fitness?",
      unanchored: false,
      aboveComposer: undefined,
      draft: mailDraft,
    };
    await using ctx = await openDraftChat("bot-draft-timeline", timelineCard, {
      timeline: true,
      contacts,
    });
    await expect
      .element(page.getByRole("group", { name: "Email draft: Send this email to Acme Fitness?" }))
      .toBeVisible();
    const card = ctx.card();
    await expect.element(card.getByRole("textbox", { name: "Email body" })).toBeVisible();
    const field = card.getByRole("combobox", { name: "To" });
    for (const contact of [...contacts].reverse()) {
      await userEvent.type(field, "ana");
      await expect
        .element(page.getByRole("option", { name: new RegExp(contact.name) }))
        .toBeVisible();
      await userEvent.click(page.getByRole("option", { name: new RegExp(contact.name) }));
    }
    for (const contact of contacts) {
      await expect.element(card.getByText(contact.address)).toBeVisible();
    }
  });

  it("keeps contact suggestions open when Alex clicks the focused recipient field", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "(no recipient)",
      body: "Hi",
      subject: "Hi",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: [],
      },
    };
    await using ctx = await openDraftChat(
      "bot-draft-field-click",
      {
        ...draftCard("draft-field-click"),
        question: "Send this email?",
        draft: mailDraft,
      },
      { contacts: [{ name: "Ana Ruiz", address: "ana.ruiz@example.com" }] },
    );
    await expect.element(page.getByRole("combobox", { name: "To" })).toBeVisible();
    const card = ctx.card();
    const field = card.getByRole("combobox", { name: "To" });
    await userEvent.type(field, "ana");
    await expect.element(page.getByRole("option", { name: /Ana Ruiz/ })).toBeVisible();
    await userEvent.click(field);
    await userEvent.type(field, "a");
    await expect.element(page.getByRole("option", { name: /Ana Ruiz/ })).toBeVisible();
  });

  it("sends an email with the mailbox, recipients and files Alex left on the card", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "management@acme-fitness.example",
      body: "Hi,\n\nPlease freeze my membership for December.\n\nAlex",
      subject: "Membership freeze",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: ["management@acme-fitness.example"],
        attachments: [
          { name: "form.pdf", file: { type: "behest-upload", uploadId: "uploads/a/b/form.pdf" } },
        ],
      },
    };
    await using ctx = await openDraftChat("bot-draft-mail", {
      ...draftCard("draft-mail"),
      question: "Send this email to Acme Fitness?",
      draft: mailDraft,
    });
    const card = ctx.card();
    await userEvent.click(card.getByRole("combobox", { name: "From" }));
    await userEvent.click(page.getByRole("option", { name: "alex@gmail.example" }));
    await userEvent.click(card.getByRole("button", { name: "Cc and Bcc" }));
    await userEvent.type(card.getByRole("combobox", { name: "Cc" }), "ana");
    await userEvent.click(page.getByRole("option", { name: /Ana Ruiz/ }));
    const send = card.getByRole("button", { name: "Send", exact: true });
    await userEvent.type(card.getByRole("combobox", { name: "Bcc" }), "me@");
    await expect.element(send).toBeDisabled();
    await userEvent.type(card.getByRole("combobox", { name: "Bcc" }), "example.com");
    await expect.element(send).toBeEnabled();
    await userEvent.click(card.getByRole("button", { name: "Remove form.pdf" }));
    const body = card.getByRole("textbox", { name: "Email body" });
    await userEvent.click(body);
    const image = new File([new Uint8Array([137, 80, 78, 71])], "receipt.png", {
      type: "image/png",
    });
    const paste = new DataTransfer();
    paste.items.add(image);
    body
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: paste, bubbles: true, cancelable: true }),
      );
    await expect.element(card.getByText("receipt.png")).toBeVisible();
    await userEvent.click(send);

    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "draft-mail",
          answer: {
            option: 0,
            draft: {
              ...mailDraft,
              to: "management@acme-fitness.example",
              mail: {
                from: { mailboxId: "mb_gmail", address: "alex@gmail.example" },
                to: ["management@acme-fitness.example"],
                cc: ["Ana Ruiz <ana.ruiz@example.com>"],
                bcc: ["me@example.com"],
                attachments: [
                  {
                    name: "receipt.png",
                    mimeType: "image/png",
                    sizeBytes: 4,
                    file: {
                      type: "nuko",
                      attachmentId: "pending-11111111-2222-4333-8444-555555555555-png",
                    },
                  },
                ],
              },
            },
          },
        }),
      ]),
    );
    ctx.push({
      ...draftCard("draft-mail"),
      question: "Send this email to Acme Fitness?",
      draft: mailDraft,
      status: "answered",
      answer: { option: 0 },
      picked: [0],
      sentDraft: ("option" in ctx.answers[0]!.answer ? ctx.answers[0]!.answer.draft : undefined)!,
      mail: { state: "sent" },
      answeredAt: "2026-12-09T15:02:00.000Z",
      delivery: "pending",
    });
    await expect
      .element(card.getByText(/^Sent with your edits from\s*alex@gmail.example$/))
      .toBeVisible();
  });
});
