import { createMemoryHistory } from "@tanstack/react-router";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type NukoBotDraft,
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
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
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

// The fake server takes no uploads: a file Julio adds is held as this upload id.
vi.mock(import("./draftFileUpload"), () => ({
  uploadDraftFile: async () => "pending-11111111-2222-4333-8444-555555555555-png",
}));

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const draft: NukoBotDraft = {
  kind: "email",
  to: "dana@acme.example",
  subject: "Sunday livestream",
  body: "Hi Dana,\n\nYes, the new booth works for Sunday.\n\nJulio",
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
async function openDraftChat(name: string, card: NukoBotQuestion) {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  const bot = {
    ...threadWithHistory(name, 1),
    title: "Nico",
    botConfig: { enabled: true as const, muteChildren: false },
  };
  const env = installFakeEnvironment([bot], { acceptCommands: true });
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
        { mailboxId: "mb_outlook", address: "judiazm@outlook.com" },
        { mailboxId: "mb_gmail", address: "julio@gmail.example" },
      ],
    }),
  );
  const contacts = answerRpc(NUKO_BOT_CHAT_WS_METHODS.draftContacts, () =>
    Effect.succeed({ contacts: [{ name: "Ana Ruiz", address: "ana.ruiz@example.com" }] }),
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
  return {
    answers,
    push,
    card: () =>
      page.elementLocator(
        screen.container.querySelector(`[data-nuko-question-card="${card.questionId}"]`)!,
      ),
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      answerHandler[Symbol.dispose]();
      mailboxes[Symbol.dispose]();
      contacts[Symbol.dispose]();
      subscribe[Symbol.dispose]();
      env[Symbol.dispose]();
      style.remove();
    },
  };
}

describe("Bot draft card", () => {
  it("sends the draft with Julio's edits, then shows what was sent", async () => {
    await using ctx = await openDraftChat("bot-draft-send", draftCard("draft-send"));
    await expect.element(page.getByText("To dana@acme.example")).toBeVisible();
    // The card shows the draft as it reads; Edit opens it to change before sending.
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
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
    // A decided draft collapses to one line; what was sent is one click away.
    await userEvent.click(page.getByText("Show the draft"));
    await expect.element(page.getByText("Hi Dana, yes. See you Sunday.")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Email body" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Send", exact: true }))
      .not.toBeInTheDocument();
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

  it("updates when Julio sends it from another device", async () => {
    await using ctx = await openDraftChat("bot-draft-elsewhere", draftCard("draft-elsewhere"));
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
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
    await userEvent.click(ctx.card().getByText("Show the draft"));
    await expect.element(page.getByText("Sent from my phone.")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Email body" })).not.toBeInTheDocument();
    expect(ctx.answers).toEqual([]);
  });

  it("sends an email with the mailbox, recipients and files Julio left on the card", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "management@elev8tionfitness.com",
      body: "Hi,\n\nPlease freeze my membership for December.\n\nJulio",
      subject: "Membership freeze",
      mail: {
        from: { mailboxId: "mb_outlook", address: "judiazm@outlook.com" },
        to: ["management@elev8tionfitness.com"],
        attachments: [
          { name: "form.pdf", file: { type: "behest-upload", uploadId: "uploads/a/b/form.pdf" } },
        ],
      },
    };
    await using ctx = await openDraftChat("bot-draft-mail", {
      ...draftCard("draft-mail"),
      question: "Send this email to Elev8tion?",
      draft: mailDraft,
    });
    const card = ctx.card();
    // The card shows the email as it reads; Edit opens its fields.
    await expect.element(card.getByText("To management@elev8tionfitness.com")).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Edit" }));
    await userEvent.click(card.getByRole("combobox", { name: "From" }));
    await userEvent.click(page.getByRole("option", { name: "julio@gmail.example" }));
    await userEvent.click(card.getByRole("button", { name: "Cc and Bcc" }));
    await userEvent.type(card.getByRole("combobox", { name: "Cc" }), "ana");
    await userEvent.click(page.getByRole("option", { name: /Ana Ruiz/ }));
    await userEvent.type(card.getByRole("combobox", { name: "Bcc" }), "me@example.com,");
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
    await userEvent.click(card.getByRole("button", { name: "Send", exact: true }));

    await vi.waitFor(() =>
      expect(ctx.answers).toEqual([
        expect.objectContaining({
          questionId: "draft-mail",
          answer: {
            option: 0,
            draft: {
              ...mailDraft,
              to: "management@elev8tionfitness.com",
              mail: {
                from: { mailboxId: "mb_gmail", address: "julio@gmail.example" },
                to: ["management@elev8tionfitness.com"],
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
      question: "Send this email to Elev8tion?",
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
      .element(card.getByText(/^Sent with your edits from\s*julio@gmail\.example$/))
      .toBeVisible();
  });

  it("previews exactly who gets the email: edited To, and Cc or Bcc when set", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "old@example.com",
      body: "Hi,\n\nSee you Sunday.",
      subject: "Sunday",
      mail: {
        from: { mailboxId: "mb_outlook", address: "judiazm@outlook.com" },
        to: ["old@example.com"],
      },
    };
    await using ctx = await openDraftChat("bot-draft-preview-to", {
      ...draftCard("draft-preview-to"),
      draft: mailDraft,
    });
    const card = ctx.card();
    await expect.element(card.getByText("To old@example.com")).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Edit" }));
    await userEvent.click(card.getByRole("button", { name: "Remove old@example.com" }));
    await userEvent.type(card.getByRole("combobox", { name: "To" }), "new@example.com,");
    await userEvent.click(card.getByRole("button", { name: "Edit" }));
    await expect.element(card.getByText("To new@example.com")).toBeVisible();
    await expect.element(card.getByText("To old@example.com")).not.toBeInTheDocument();
  });

  it("previews a Cc-only email by its Cc line", async () => {
    await using ctx = await openDraftChat("bot-draft-preview-cc", {
      ...draftCard("draft-preview-cc"),
      draft: {
        kind: "email",
        to: "team@example.com",
        body: "Notes attached.",
        subject: "Notes",
        mail: {
          from: { mailboxId: "mb_outlook", address: "judiazm@outlook.com" },
          to: [],
          cc: ["team@example.com"],
        },
      },
    });
    const card = ctx.card();
    await expect.element(card.getByText("Cc team@example.com")).toBeVisible();
    await expect.element(card.getByText(/^To /)).not.toBeInTheDocument();
  });
});
