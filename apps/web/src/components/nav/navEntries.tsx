import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChartNoAxesColumnIcon,
  EllipsisIcon,
  InboxIcon,
  type LucideIcon,
  MessageCircleIcon,
  PlusIcon,
  Rows3Icon,
  SettingsIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useHiddenNavigationEntries } from "~/hooks/useHiddenNavigationEntries";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { useIssuesSupported, usePullRequestsSupported } from "~/state/environments";
import { openNewBotDialog } from "../chat/NewBotDialog";
import { IssueGlyph } from "../issue/issuePresentation";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { formatNavCount, type NavItemId } from "./navModel.logic";

export const NAV_ITEM_ICONS: Record<NavItemId, LucideIcon> = {
  desk: InboxIcon,
  chats: MessageCircleIcon,
  threads: Rows3Icon,
  more: EllipsisIcon,
};

export const NAV_ITEM_ORDER: ReadonlyArray<NavItemId> = ["desk", "chats", "threads", "more"];

export function useNavItemLabels(): Record<NavItemId, string> {
  const gt = useGT();
  return {
    desk: gt({ context: "navigation item: the queue of things that need the user" })`Desk`,
    chats: gt({ context: "navigation item: the list of Bots to chat with" })`Chats`,
    threads: gt({ context: "navigation item: the list of threads by project" })`Threads`,
    more: gt({ context: "navigation item: opens the other pages" })`More`,
  };
}

/** An accent count of things that need the user; renders nothing at zero. */
export function NavCountBadge(props: { count: number; className?: string; label?: string }) {
  const text = formatNavCount(props.count);
  if (text === null) return null;
  return (
    <span
      aria-label={props.label}
      className={cn(
        // Small and quiet: the accent says it needs Julio, so the weight need not.
        "inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-(--nk-radius-control) bg-(--nk-accent) px-1 text-2xs leading-none font-medium text-(--nk-accent-ink) tabular-nums",
        props.className,
      )}
    >
      {text}
    </span>
  );
}

export interface MoreEntry {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly run: () => void;
}

/**
 * Every page and action the old sidebar footer reached, for the rail's More menu and the phone's
 * More sheet. `beforeRun` closes whatever surface opened the entry.
 */
export function useMoreEntries(beforeRun?: () => void): ReadonlyArray<MoreEntry> {
  const gt = useGT();
  const navigate = useNavigate();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const workflowsReachable = useWorkflowEnvironmentIds().length > 0;
  const [hiddenEntries] = useHiddenNavigationEntries();
  const { scratchEnvironmentId } = useScratchProject();
  const botEnvironmentId = scratchEnvironmentId(null);
  const canCreateBot = useAtomValue(botFilesEnvironment.create.permissionAtom(botEnvironmentId));
  const entry = (id: string, label: string, icon: ReactNode, run: () => void): MoreEntry => ({
    id,
    label,
    icon,
    run: () => {
      beforeRun?.();
      run();
    },
  });
  const entries: MoreEntry[] = [];
  if (pullRequestsSupported && !hiddenEntries.includes("pullRequests")) {
    entries.push(
      entry("pull-requests", gt`Pull requests`, <PullRequestGlyph.pullRequest />, () => {
        void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
      }),
    );
  }
  if (issuesSupported && !hiddenEntries.includes("issues")) {
    entries.push(
      entry(
        "issues",
        gt({ context: "sidebar link to the list of issues" })`Issues`,
        <IssueGlyph.issue />,
        () => void navigate({ to: "/issues", search: readIssueListPreferences() }),
      ),
    );
  }
  if (workflowsReachable) {
    entries.push(
      entry("workflows", gt`Workflows`, <WorkflowIcon />, () => {
        void navigate({ to: "/workflows" });
      }),
    );
  }
  if (!hiddenEntries.includes("usage")) {
    entries.push(
      entry("usage", gt`Usage`, <ChartNoAxesColumnIcon />, () => {
        void navigate({ to: "/usage" });
      }),
    );
  }
  if (botEnvironmentId !== null && canCreateBot) {
    entries.push(
      entry("new-bot", gt`New Bot`, <PlusIcon />, () => openNewBotDialog(botEnvironmentId)),
    );
  }
  entries.push(
    entry("settings", gt`Settings`, <SettingsIcon />, () => {
      void navigate({ to: "/settings" });
    }),
  );
  return entries;
}
