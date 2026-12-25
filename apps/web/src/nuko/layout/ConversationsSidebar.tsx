import { useAtomValue } from "@effect/atom-react";
import { isDecision } from "@t3tools/client-runtime/nuko/home-brief";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { ReactNode } from "react";

import { useSidebar } from "~/components/ui/sidebar";
import { buildDeskQueue, proposalNeedsYouItems } from "@t3tools/client-runtime/nuko/desk";
import { useNukoNeedsYouItems } from "~/nuko/NukoSidebar";
import { environmentThreadShells } from "~/state/threads";
import { ConversationsTabBar } from "./ConversationsTabBar";
import { countNeedsYouByBot } from "./navModel.logic";
import { NavModeTracker } from "./NavModeTracker";
import { useNukoConversations } from "./nukoLayout";
import { useNavMode } from "./useNavMode";
import { useNukoProposalsWaiting } from "./useProposalsWaiting";
import { botKeyOf, NeedsYouContext } from "./useNeedsYou";

/**
 * Works out what waits on the user once, for the switch, the tab bar, the Bots list and Bot home:
 * what each Bot and its workers wait for, and each Bot's open proposals. Also keeps the layout's
 * mode on the page.
 */
export function NukoNeedsYouScope(props: { children: ReactNode }) {
  const conversations = useNukoConversations();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const groups = groupBots(shells);
  const needsYou = useNukoNeedsYouItems(groups);
  const proposals = proposalNeedsYouItems(groups.bots, useNukoProposalsWaiting(groups.bots));
  const items = buildDeskQueue({
    items: [...needsYou, ...proposals],
    groups,
    shellByKey: new Map(shells.map((shell) => [botKeyOf(shell), shell])),
  });
  const decisions = items.filter(isDecision);
  return (
    <NeedsYouContext
      value={{
        items,
        total: decisions.length,
        countByBot: countNeedsYouByBot(decisions, botKeyOf),
      }}
    >
      {conversations ? <NavModeTracker /> : null}
      {props.children}
    </NeedsYouContext>
  );
}

/**
 * The sidebar's contents. Classic and a Bots-first desktop render them as they are; a Bots-first
 * phone ends them with the tab bar.
 */
export function NukoSidebarBody(props: { children: ReactNode }) {
  const conversations = useNukoConversations();
  const { isMobile } = useSidebar();
  if (!conversations || !isMobile) return props.children;
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col">{props.children}</div>
      <ConversationsTabBar placement="sheet" />
    </>
  );
}

export interface NukoSidebarSections {
  readonly bots: boolean;
  /** Bots first's live workers, under the Bots. */
  readonly running: boolean;
  readonly threads: boolean;
  /** Thread jumps whose keys the layout takes for itself, so no row shows their hint. */
  readonly reservedJumps: ReadonlySet<string>;
}

const CLASSIC_SECTIONS: NukoSidebarSections = {
  bots: true,
  running: false,
  threads: true,
  reservedJumps: new Set(),
};

// ⌘1 and ⌘2 pick Bots or Threads (NavModeTracker), so the first two rows show no jump hint.
const BOTS_FIRST_RESERVED_JUMPS: ReadonlySet<string> = new Set(["thread.jump.1", "thread.jump.2"]);

/** Which of the sidebar's sections show: all of Classic's, or the chosen mode's in Bots first. */
export function useNukoSidebarSections(): NukoSidebarSections {
  const conversations = useNukoConversations();
  const { mode } = useNavMode();
  if (!conversations) return CLASSIC_SECTIONS;
  const bots = mode === "bots";
  return {
    bots,
    running: bots,
    threads: !bots,
    reservedJumps: BOTS_FIRST_RESERVED_JUMPS,
  };
}
