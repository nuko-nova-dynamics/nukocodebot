import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { nukoIsBot } from "@t3tools/contracts";
import { Tabs } from "@base-ui/react/tabs";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { resolveBotStatus } from "~/components/bot/botStatus";
import { useBotAvatarReaction } from "~/components/bot/useBotAvatarReaction";
import { useBotBoard } from "~/components/bot/useBotBoard";
import { BotAvatar } from "~/components/bot/BotAvatar";
import { useQuietThreadShell } from "~/state/entities";
import { useNukoConversations } from "../layout/nukoLayout";
import { NukoWorkerCards } from "../layout/NukoWorkerCards";
import { NukoBotBackupSection } from "../NukoBotBackupSection";
import { NukoApprovalRulesSection } from "../approvalRules/NukoApprovalRules";
import { NukoBotHomeSection } from "../NukoBotHomeSection";
import { NukoBotProjectsSection } from "../NukoBotProjectsSection";
import { NukoBotToolsSection } from "../NukoBotToolsSection";
import { BotNotificationsSection } from "../notifications/BotNotificationsSection";
import { BotRoutinesSection } from "../routines/BotRoutinesSection";
import { NukoBotRsiTab, useRsiNeedsAttention } from "../rsi/NukoBotRsiTab";
import { NukoBotStandby } from "../standby/NukoBotStandby";
import { NukoPendingProactiveProposals } from "./NukoBotActions";
import { NukoBotAvatarPicker } from "./NukoBotAvatarPicker";
import { NukoBotGoals } from "./NukoBotGoals";
import { NukoBotLibrary } from "./NukoBotLibrary";
import { NukoBotOpenWork } from "./NukoBotOpenWork";
import { useNukoRoutineFocus } from "./botPanelFocus";
import "./botMotion.css";

type Tab = "activity" | "library" | "growth" | "settings";

/** In Bots first the panel opens on the Bot's workers; its profile holds the tabs. */
type View = "workers" | "profile";

const AVATAR_PX = 56;

/**
 * A Bot's panel: its avatar and name, then what it does (goals, routines, where it runs, open work,
 * workers), what it has made (pages and media), and how it is set up (instructions, chain,
 * projects, alerts). In Bots first it opens on the Bot's workers as cards, and its name leads to
 * that profile; every tab stays mounted behind it.
 */
export function NukoBotPanel(props: {
  threadRef: ScopedThreadRef;
  /** The Bot's instructions, notes and chain settings. */
  notes: ReactNode;
  /** Its workers, or null when it has none. */
  workers: ReactNode;
}) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const board = useBotBoard(props.threadRef);
  const status = bot === null ? null : resolveBotStatus(bot, board);
  const reaction = useBotAvatarReaction(scopedThreadKey(props.threadRef), status?.state ?? "idle");
  const growthAttention = useRsiNeedsAttention(nukoIsBot(bot) ? props.threadRef : null);
  const [tab, setTab] = useState<Tab>("activity");
  const conversations = useNukoConversations();
  const [view, setView] = useState<View>("workers");
  // A routine line in the chat asked for this panel: show the tab that lists routines.
  const focus = useNukoRoutineFocus(props.threadRef);
  const [shownFocusAt, setShownFocusAt] = useState(0);
  if (focus !== null && focus.at !== shownFocusAt) {
    setShownFocusAt(focus.at);
    setTab("activity");
    setView("profile");
  }
  if (!nukoIsBot(bot)) return null;
  const showProfile = !conversations || view === "profile";
  const title = bot.botConfig.title;
  const tabs: ReadonlyArray<{ value: Tab; label: string; attention?: boolean }> = [
    { value: "activity", label: gt({ context: "tab: what a Bot does" })`Activity` },
    { value: "library", label: gt({ context: "tab: pages and media a Bot made" })`Library` },
    {
      value: "growth",
      label: gt({ context: "tab: a Bot's self-improvement and learning" })`Growth`,
      attention: growthAttention,
    },
    { value: "settings", label: gt({ context: "tab: how a Bot is set up" })`Settings` },
  ];
  return (
    <>
      {/* botMotion.css slides the panel holding this in on the drawer ease. */}
      <span hidden data-nuko-bot-panel="" />
      {conversations && view === "workers" ? (
        <>
          <div className="flex px-2 pt-2 pb-2.5">
            <button
              type="button"
              data-nuko-bot-profile-button=""
              aria-label={gt`Open ${{ name: bot.title }}'s profile`}
              onClick={() => setView("profile")}
              className="group/profile flex min-w-0 flex-1 items-center gap-3 rounded-lg p-2 text-left outline-none transition-colors duration-150 ease-out hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
            >
              <span className="flex shrink-0">
                <BotAvatar
                  threadId={bot.id}
                  choice={bot.botConfig.avatar}
                  state={reaction.pose}
                  {...(status === null ? {} : { mood: status.mood })}
                  size={40}
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-semibold">{bot.title}</span>
                {title === undefined ? null : (
                  <span className="truncate text-xs text-muted-foreground">{title}</span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground group-hover/profile:text-foreground">
                {gt({ context: "button: a Bot's profile, with its tabs" })`Profile`}
                <ChevronRightIcon aria-hidden className="size-3.5" />
              </span>
            </button>
          </div>
          <NukoWorkerCards threadRef={props.threadRef} />
        </>
      ) : null}
      <div hidden={!showProfile}>
        {conversations ? (
          <button
            type="button"
            onClick={() => setView("workers")}
            className="m-2 mb-0 flex h-7 items-center gap-0.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
            <T>Workers</T>
          </button>
        ) : null}
        <div className="flex flex-col items-center gap-1.5 px-4 pt-4 pb-1.5">
          <NukoBotAvatarPicker
            threadRef={props.threadRef}
            choice={bot.botConfig.avatar}
            size={AVATAR_PX}
            state={reaction.pose}
            {...(status === null ? {} : { mood: status.mood })}
            live={reaction.reacting}
          />
          <div className="flex max-w-full min-w-0 flex-col items-center">
            <h2 className="max-w-full truncate text-base font-semibold">{bot.title}</h2>
            {title === undefined ? null : (
              <p className="max-w-full truncate text-xs text-muted-foreground">{title}</p>
            )}
          </div>
        </div>
        {/* Every tab stays mounted, so a draft in one survives a visit to another. */}
        <Tabs.Root value={tab} onValueChange={(value: Tab) => setTab(value)}>
          <Tabs.List aria-label={gt`Bot panel`} className="mb-1 flex justify-center gap-0.5 px-2.5">
            {tabs.map(({ value, label, attention }) => (
              <Tabs.Tab
                key={value}
                value={value}
                className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-active:bg-input/64 data-active:text-foreground"
              >
                <span>{label}</span>
                {attention === true ? (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                ) : null}
              </Tabs.Tab>
            ))}
          </Tabs.List>
          <Tabs.Panel value="activity" keepMounted>
            <NukoPendingProactiveProposals
              environmentId={props.threadRef.environmentId}
              botThreadId={props.threadRef.threadId}
              botName={bot.title}
            />
            <NukoBotGoals threadRef={props.threadRef} />
            <BotRoutinesSection threadRef={props.threadRef} />
            <ThreadDetailsSection
              headingId="bot-board-computer"
              title={gt`Computer`}
              separated={false}
            >
              <NukoBotStandby threadRef={props.threadRef} />
            </ThreadDetailsSection>
            <NukoBotOpenWork threadRef={props.threadRef} />
            {conversations ? null /* the workers view lists them */ : props.workers}
          </Tabs.Panel>
          <Tabs.Panel value="library" keepMounted>
            <NukoBotLibrary threadRef={props.threadRef} />
          </Tabs.Panel>
          <Tabs.Panel value="growth" keepMounted>
            <NukoBotRsiTab threadRef={props.threadRef} botName={bot.title} />
          </Tabs.Panel>
          <Tabs.Panel value="settings" keepMounted>
            <ThreadDetailsSection
              headingId="bot-board-notes"
              title={gt`Instructions & notes`}
              separated={false}
            >
              {props.notes}
            </ThreadDetailsSection>
            <NukoBotHomeSection threadRef={props.threadRef} />
            <NukoBotProjectsSection threadRef={props.threadRef} />
            <NukoBotToolsSection threadRef={props.threadRef} />
            <NukoBotBackupSection threadRef={props.threadRef} />
            <NukoApprovalRulesSection threadRef={props.threadRef} />
            <BotNotificationsSection threadRef={props.threadRef} />
          </Tabs.Panel>
        </Tabs.Root>
      </div>
    </>
  );
}
