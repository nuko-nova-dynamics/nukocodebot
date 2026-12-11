import { useAtomValue } from "@effect/atom-react";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type NukoBotQuestion,
  type NukoQuestionDismissInput,
  type NukoQuestionsWaiting,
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
import { I18nProvider } from "~/i18n/I18nProvider";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { NukoNeedsYou } from "./NukoSidebar";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

function waitingOf(
  threadId: ThreadId,
  questions: ReadonlyArray<NukoBotQuestion>,
): ReadonlyArray<NukoQuestionsWaiting> {
  const open = questions
    .filter((q) => q.status === "open" && q.closed === undefined)
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  const failed = questions.filter((q) => q.status === "answered" && q.delivery === "failed");
  const count = open.length + failed.length;
  if (count === 0) return [];
  const newest = open[0] ?? null;
  const since = [
    ...open.map((q) => q.createdAt),
    ...failed.map((q) => q.answeredAt ?? q.createdAt),
  ].toSorted()[0]!;
  return [
    {
      threadId,
      count,
      failed: failed.length,
      since,
      newest:
        newest === null
          ? null
          : {
              questionId: newest.questionId,
              question: newest.question,
              createdAt: newest.createdAt,
            },
      ...(newest === null && failed[0] !== undefined
        ? { failedCard: { questionId: failed[0].questionId, question: failed[0].question } }
        : {}),
    },
  ];
}

/** The Needs you list over the app's live Bots; the Desk shows it now, not the sidebar. */
function NeedsYouProbe() {
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  return <NukoNeedsYou botGroups={groupBots(shells)} onNavigate={() => {}} />;
}

describe("Nuko Needs you question dismissal", () => {
  it("clears an open question card and a failed-delivery card from Needs you without sending a chat message", async () => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    const base = threadWithHistory("bot-needs-you-dismiss", 1);
    const bot = {
      ...base,
      title: "Acme Ops",
      botConfig: { enabled: true as const, muteChildren: false },
    };
    let current: ReadonlyArray<NukoBotQuestion> = [
      {
        questionId: "card-invite",
        createdAt: "2026-12-06T13:00:00.000Z",
        question: "Accept the viewer invite to the media channel before Jan 5?",
        options: [{ label: "Accept invite" }, { label: "Skip it" }],
        status: "open",
        answer: null,
        answeredAt: null,
        delivery: null,
        unanchored: true,
      },
      {
        questionId: "card-failed",
        createdAt: "2026-12-06T12:00:00.000Z",
        question: "Retry webhook setup?",
        options: [{ label: "Yes" }, { label: "No" }],
        status: "answered",
        answer: { option: 0 },
        answeredAt: "2026-12-06T12:05:00.000Z",
        delivery: "failed",
        unanchored: true,
      },
    ];
    const chatQueues = new Set<Queue.Queue<NukoBotChatState>>();
    const waitingQueues = new Set<Queue.Queue<ReadonlyArray<NukoQuestionsWaiting>>>();
    const push = (next: ReadonlyArray<NukoBotQuestion>) => {
      current = next;
      const chatState: NukoBotChatState = {
        threadId: bot.id,
        proposals: [],
        saves: [],
        questions: [...current],
      };
      const waitingState = waitingOf(bot.id, current);
      for (const q of chatQueues) Queue.offerUnsafe(q, chatState);
      for (const q of waitingQueues) Queue.offerUnsafe(q, waitingState);
    };

    const env = installFakeEnvironment([bot], { acceptCommands: true });
    const sub = answerRpc(NUKO_BOT_CHAT_WS_METHODS.subscribe, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<NukoBotChatState>();
          chatQueues.add(queue);
          Queue.offerUnsafe(queue, {
            threadId: bot.id,
            proposals: [],
            saves: [],
            questions: [...current],
          });
          return Stream.fromQueue(queue).pipe(
            Stream.ensuring(Effect.sync(() => void chatQueues.delete(queue))),
          );
        }),
      ),
    );
    const waiting = answerRpc(NUKO_BOT_CHAT_WS_METHODS.questionsWaiting, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ReadonlyArray<NukoQuestionsWaiting>>();
          waitingQueues.add(queue);
          Queue.offerUnsafe(queue, waitingOf(bot.id, current));
          return Stream.fromQueue(queue).pipe(
            Stream.ensuring(Effect.sync(() => void waitingQueues.delete(queue))),
          );
        }),
      ),
    );
    const dismissals: Array<NukoQuestionDismissInput> = [];
    const dismissHandler = answerRpc(
      NUKO_BOT_CHAT_WS_METHODS.dismissQuestion,
      (input: NukoQuestionDismissInput) => {
        dismissals.push(input);
        const existing = current.find((q) => q.questionId === input.questionId)!;
        const closed: NukoBotQuestion = {
          ...existing,
          status: "answered",
          answer: null,
          answeredAt: "2026-12-06T21:30:00.000Z",
          delivery: "delivered",
          closed: { by: "julio" },
        };
        push(current.map((q) => (q.questionId === input.questionId ? closed : q)));
        return Effect.succeed(closed);
      },
    );

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1280, 760);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${bot.id}`] }),
    );
    await router.load();
    // The app connects to the fake environment; the probe reads the same atom registry.
    const screen = await render(
      <>
        <AppRoot router={router} />
        <I18nProvider>
          <AppAtomRegistryProvider>
            <NeedsYouProbe />
          </AppAtomRegistryProvider>
        </I18nProvider>
      </>,
      { router: false },
    );
    try {
      const needsYou = page.getByRole("region", { name: "Needs you" });
      await expect.element(needsYou).toBeVisible();
      await expect
        .element(needsYou.getByText("Accept the viewer invite to the media channel before Jan 5?"))
        .toBeVisible();

      // Dismiss the open card right from its Needs you row.
      await userEvent.click(
        needsYou.getByRole("button", { name: "Dismiss question from Acme Ops" }),
      );
      await vi.waitFor(() =>
        expect(dismissals).toEqual([{ threadId: bot.id, questionId: "card-invite" }]),
      );

      // Next, the remaining failed-delivery card surfaces under Needs you naming its question and can be dismissed.
      await expect
        .element(needsYou.getByText("Answer did not reach it: Retry webhook setup?"))
        .toBeVisible();
      await userEvent.click(
        needsYou.getByRole("button", { name: "Dismiss question from Acme Ops" }),
      );
      await vi.waitFor(() =>
        expect(dismissals).toEqual([
          { threadId: bot.id, questionId: "card-invite" },
          { threadId: bot.id, questionId: "card-failed" },
        ]),
      );

      await expect.element(needsYou).not.toBeInTheDocument();
      expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(0);
    } finally {
      await screen[Symbol.asyncDispose]();
      dismissHandler[Symbol.dispose]();
      waiting[Symbol.dispose]();
      sub[Symbol.dispose]();
      env[Symbol.dispose]();
      style.remove();
    }
  });
});
