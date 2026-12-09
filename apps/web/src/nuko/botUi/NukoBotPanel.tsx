import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { nukoIsBot } from "@t3tools/contracts";
import { Tabs } from "@base-ui/react/tabs";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { resolveBotStatus } from "~/components/bot/botStatus";
import { useBotAvatarReaction } from "~/components/bot/useBotAvatarReaction";
import { useBotBoard } from "~/components/bot/useBotBoard";
import { useQuietThreadShell } from "~/state/entities";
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

const AVATAR_PX = 56;

/**
 * A Bot's panel: its avatar and name, then what it does (goals, routines, where it runs, open work,
 * workers), what it has made (pages and media), and how it is set up (instructions, chain,
 * projects, alerts).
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
  // A routine line in the chat asked for this panel: show the tab that lists routines.
  const focus = useNukoRoutineFocus(props.threadRef);
  const [shownFocusAt, setShownFocusAt] = useState(0);
  if (focus !== null && focus.at !== shownFocusAt) {
    setShownFocusAt(focus.at);
    setTab("activity");
  }
  if (!nukoIsBot(bot)) return null;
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
          {props.workers}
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
    </>
  );
}
