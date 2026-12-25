import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_BOT_CHAT_WS_METHODS, type NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createMemoryHistory } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { createElement } from "react";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";

import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
} from "./fakeEnvironment";
import { render } from "./render";

type BotConfig = NonNullable<OrchestrationV2ThreadShell["botConfig"]>;

interface SceneBot {
  readonly name: string;
  readonly under?: string;
  readonly shape: NonNullable<BotConfig["avatar"]>["shape"];
  readonly color: string;
  readonly line: string;
  readonly at: string;
}

const BOTS: ReadonlyArray<SceneBot> = [
  {
    name: "Captain",
    shape: "star",
    color: "#ff6a1a",
    at: "14:20",
    line: "Everything for today is under way",
  },
  {
    name: "Scout",
    under: "Captain",
    shape: "magnifier",
    color: "#14b3a5",
    at: "14:05",
    line: "Three venues fit the date, with prices",
  },
  {
    name: "Egg",
    under: "Scout",
    shape: "egg",
    color: "#f4f4f4",
    at: "13:51",
    line: "Called the lakeside hall about parking",
  },
  {
    name: "Fern",
    under: "Scout",
    shape: "sprout",
    color: "#1fbf68",
    at: "12:40",
    line: "The garden can hold eighty people",
  },
  {
    name: "Ledger",
    under: "Captain",
    shape: "book",
    color: "#a8693f",
    at: "11:32",
    line: "November is closed, two receipts left",
  },
  {
    name: "Abacus",
    under: "Ledger",
    shape: "bull",
    color: "#f2384b",
    at: "11:10",
    line: "Matched the last bank statement",
  },
  {
    name: "Piper",
    under: "Captain",
    shape: "chat",
    color: "#8b5cf6",
    at: "10:48",
    line: "The newsletter draft is ready to read",
  },
  {
    name: "Atlas",
    under: "Captain",
    shape: "rocket",
    color: "#7a7a7a",
    at: "09:30",
    line: "Flights are back under four hundred",
  },
  {
    name: "Moss",
    under: "Captain",
    shape: "watering-can",
    color: "#14b3a5",
    at: "08:15",
    line: "Watered the tomatoes on schedule",
  },
  {
    name: "Juno",
    under: "Captain",
    shape: "camera",
    color: "#ec4899",
    at: "07:55",
    line: "Sorted the photos from the hike",
  },
];

const idOf = (name: string) => ThreadId.make(`bot-${name.toLowerCase()}`);
export const sceneKey = (name: string) =>
  scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, idOf(name)));

export const EVERY_BOT_BY_HAND = [
  "Captain",
  "Piper",
  "Fern",
  "Ledger",
  "Atlas",
  "Egg",
  "Moss",
  "Scout",
  "Abacus",
  "Juno",
];

let edits = 0;
const saved = Effect.runSync(SubscriptionRef.make<NukoSidebarLayout | null>(null));

export function sceneBot(
  name: string,
  options: { readonly pinned?: boolean; readonly asks?: string } = {},
): FakeThread {
  const bot = BOTS.find((candidate) => candidate.name === name)!;
  const thread =
    options.asks === undefined
      ? threadWithHistory(idOf(name), 1)
      : { ...threadWithQuestion(idOf(name), options.asks), pendingInShell: true as const };
  const at = new Date();
  at.setHours(Number(bot.at.slice(0, 2)), Number(bot.at.slice(3)), 0, 0);
  return {
    ...thread,
    title: name,
    botConfig: {
      enabled: true,
      muteChildren: false,
      ...(name === "Captain" ? { chief: true } : {}),
      ...(bot.under === undefined ? {} : { reportsTo: idOf(bot.under) }),
      avatar: { shape: bot.shape, color: bot.color },
      chatLine: { at: at.toISOString(), text: bot.line },
    } as BotConfig,
    ...(options.pinned === true
      ? { pinnedAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z") }
      : {}),
  };
}

export function installBotScene(
  options: {
    readonly pinned?: ReadonlyArray<string>;
    readonly asks?: Readonly<Record<string, string>>;
    readonly sections?: ReadonlyArray<{
      readonly name: string;
      readonly bots: ReadonlyArray<string>;
      readonly collapsed?: true;
    }>;
    readonly settings?: Partial<ClientSettings>;
  } = {},
) {
  const sections = (options.sections ?? []).map((section) => ({
    ...section,
    id: section.name.toLowerCase(),
    bots: section.bots.map(sceneKey),
  }));
  const grouped = new Set(sections.flatMap((section) => section.bots));
  edits += 1;
  const layout: NukoSidebarLayout = {
    updatedAt: new Date(Date.now() + edits * 3_600_000).toISOString(),
    sections,
    unassigned: EVERY_BOT_BY_HAND.map(sceneKey).filter((key) => !grouped.has(key)),
    hidden: [],
  };
  Effect.runSync(SubscriptionRef.set(saved, layout));
  const parts = [
    installFakeEnvironment(
      BOTS.map(({ name }) =>
        sceneBot(name, {
          pinned: options.pinned?.includes(name) === true,
          ...(options.asks?.[name] === undefined ? {} : { asks: options.asks[name] }),
        }),
      ),
      { acceptCommands: true, scratchWorkspaceRoot: "/workspace/scratch" },
    ),
    answerRpc(NUKO_BOT_CHAT_WS_METHODS.sidebarLayout, () => SubscriptionRef.changes(saved)),
    answerRpc(NUKO_BOT_CHAT_WS_METHODS.setSidebarLayout, (next: NukoSidebarLayout) =>
      SubscriptionRef.set(saved, next).pipe(Effect.as(next)),
    ),
  ];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    nukoLayout: "conversations",
    ...options.settings,
  });
  return {
    savedLayout: () => Effect.runSync(SubscriptionRef.get(saved))!,
    [Symbol.dispose]: () => {
      for (const part of parts.toReversed()) part[Symbol.dispose]();
      localStorage.clear();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

export async function openSceneApp(bot = "Captain") {
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${idOf(bot)}`] }),
  );
  await router.load();
  return render(createElement(AppRoot, { router }), { router: false });
}
