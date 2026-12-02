import { createMemoryHistory } from "@tanstack/react-router";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
  type FakeThread,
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

const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

/** A Bot with a secret, whose saved provider thread lets the picker offer another provider. */
const asBot = (thread: FakeThread): FakeThread => {
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make(`provider-thread-${thread.id}`),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: `native-${thread.id}`,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return {
    ...thread,
    providerThreads: [providerThread],
    botConfig: { enabled: true, muteChildren: false, tools: { secrets: ["LINEAR_TOKEN"] } },
  };
};

const answerSecretMissing = () =>
  answerRpc(
    NUKO_BOT_CHAT_WS_METHODS.inspectTools,
    (input: { readonly providerInstanceId?: string }) =>
      Effect.succeed({
        environmentId: ENVIRONMENT_ID,
        checkedAt: "2026-03-17T19:12:28.000Z",
        driver: input.providerInstanceId ?? "codex",
        providerInstanceId: input.providerInstanceId ?? "codex",
        checks: [
          {
            kind: "secret",
            name: "LINEAR_TOKEN",
            status: "missing",
            state: "needsSecret",
            detail: "Not saved here.",
          },
        ],
        refusal: "LINEAR_TOKEN needs a secret.",
        choices: { skills: [], mcpServers: [] },
      }),
  );

const openThread = async (thread: FakeThread) => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  return render(<AppRoot router={router} />, { router: false });
};

const pickClaude = async () => {
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "Claude Opus");
  await page.getByRole("option", { name: /Claude Opus 4\.6/ }).click();
  await userEvent.keyboard("{Escape}");
};

const SWITCH_LINE = "0 work, LINEAR_TOKEN needs a secret on claudeAgent";

it("a Bot's provider switch keeps Switch and Cancel while a question is open", async () => {
  const thread = asBot(threadWithQuestion("bot-switch", "Which branch?"));
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
  });
  using _inspect = answerSecretMissing();
  await using _app = await openThread(thread);
  await expect.element(page.getByText("Which branch?")).toBeVisible();

  await pickClaude();
  await expect.element(page.getByText(SWITCH_LINE)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Switch", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
});

it("a model pick for a queued message drops the Bot's held switch, so Switch can't change the main draft", async () => {
  const history = threadWithHistory("bot-switch-queued", 2);
  const queued = { ...history.runs[1]!, status: "queued" as const, completedAt: null };
  const thread = asBot({ ...history, runs: [history.runs[0]!, queued] });
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
  });
  using _inspect = answerSecretMissing();
  await using _app = await openThread(thread);

  await pickClaude();
  await expect.element(page.getByText(SWITCH_LINE)).toBeVisible();

  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByRole("button", { name: "Update queued message" })).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText(SWITCH_LINE)).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Switch", exact: true }))
    .not.toBeInTheDocument();
});
