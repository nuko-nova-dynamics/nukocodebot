import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoBotMessagePreview } from "@t3tools/contracts/nuko";
import { describe, expect, it } from "vite-plus/test";

import type { BotStatus } from "~/components/bot/botStatus";
import { render } from "../../../test/render";
import { NukoSidebarBotRowBody } from "./NukoSidebarBotRow";

const ENV_ID = EnvironmentId.make("env-home");
const IDLE_STATUS: BotStatus = { state: "idle", mood: "neutral", needsYou: 0 };

function makeBot(input: {
  readonly id: string;
  readonly title: string;
  readonly chatLine?: { readonly at: string; readonly text?: string; readonly byUser?: true };
  readonly messagePreview?: string;
  readonly messagedAt?: string;
  readonly progress?: { readonly runId: RunId; readonly text: string };
}): EnvironmentThreadShell {
  return {
    id: ThreadId.make(input.id),
    environmentId: ENV_ID,
    title: input.title,
    pinnedAt: null,
    pinOrderKey: null,
    activeRunId: null,
    latestRun: null,
    botConfig: {
      enabled: true,
      muteChildren: false,
      ...(input.chatLine === undefined ? {} : { chatLine: input.chatLine }),
      ...(input.messagePreview === undefined ? {} : { messagePreview: input.messagePreview }),
      ...(input.messagedAt === undefined ? {} : { messagedAt: input.messagedAt }),
      ...(input.progress === undefined ? {} : { progress: input.progress }),
    },
  } as unknown as EnvironmentThreadShell;
}

describe("NukoSidebarBotRowBody", () => {
  it("renders expanded citation comments instead of 'You: Assistant quote Assistant quote'", async () => {
    const rawUserMessage =
      "[Assistant quote](t3-citation://v1/env-home/bot-studio/msg-1?text=Stripe+requires+onboarding&start=0&end=24&prefix=&suffix=&comment=they+need+bank+account+odnt+them%3F) " +
      "[Assistant quote](t3-citation://v1/env-home/bot-studio/msg-1?text=Domain+registered+in+JJ%27s+name&start=25&end=55&prefix=&suffix=)";
    const preview = nukoBotMessagePreview(rawUserMessage);
    expect(preview).toBe("they need bank account odnt them? Domain registered in JJ's name");

    const bot = makeBot({
      id: "bot-studio",
      title: "Acme",
      chatLine: {
        at: "2026-12-08T22:44:07.447Z",
        ...(preview === null ? {} : { text: preview }),
        byUser: true,
      },
    });
    const threadRef = scopeThreadRef(ENV_ID, bot.id);

    await using screen = await render(
      <div className="w-72 bg-sidebar p-2 text-sidebar-foreground">
        <NukoSidebarBotRowBody
          bot={bot}
          threadRef={threadRef}
          avatar={<span data-testid="avatar" />}
          status={IDLE_STATUS}
        />
      </div>,
    );

    const text = screen.container.textContent ?? "";
    expect(text).toContain("Acme");
    expect(text).toContain("You: they need bank account odnt them? Domain registered in JJ's name");
    expect(text).not.toContain("Assistant quote");
  });

  it("renders the human-lane preview for a Bot row rather than Bot-to-Bot traffic", async () => {
    const bot = makeBot({
      id: "bot-acme",
      title: "Acme",
      chatLine: {
        at: "2026-12-08T22:42:16.490Z",
        text: "Both items are moving.",
      },
    });
    const threadRef = scopeThreadRef(ENV_ID, bot.id);

    await using screen = await render(
      <div className="w-72 bg-sidebar p-2 text-sidebar-foreground">
        <NukoSidebarBotRowBody
          bot={bot}
          threadRef={threadRef}
          avatar={<span data-testid="avatar" />}
          status={IDLE_STATUS}
        />
      </div>,
    );

    const text = screen.container.textContent ?? "";
    expect(text).toContain("Acme");
    expect(text).toContain("Both items are moving.");
    expect(text).not.toContain("Nothing needs doing on my side either");
  });
});
