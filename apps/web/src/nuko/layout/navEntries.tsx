import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChartNoAxesColumnIcon,
  EllipsisIcon,
  type LucideIcon,
  MessageCircleIcon,
  PlusIcon,
  Rows3Icon,
  SettingsIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { openNewBotDialog } from "~/components/chat/NewBotDialog";
import { IssueGlyph } from "~/components/issue/issuePresentation";
import { readIssueListPreferences } from "~/components/issue/issueListPreferences";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "~/components/pullRequest/pullRequestListPreferences";
import { useWorkflowEnvironmentIds } from "~/components/workflows/useWorkflowEnvironmentIds";
import { useHiddenNavigationEntries } from "~/hooks/useHiddenNavigationEntries";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { useIssuesSupported, usePullRequestsSupported } from "~/state/environments";
import { formatNavCount, type NavTabId } from "./navModel.logic";

export const NAV_ITEM_ICONS: Record<NavTabId, LucideIcon> = {
  bots: MessageCircleIcon,
  threads: Rows3Icon,
  more: EllipsisIcon,
};

/**
 * Each tab's icon color, as iOS and macOS tint their symbols. The colors live in
 * conversations-layout.css (`--nuko-nav-*`), per appearance and per theme.
 */
export const NAV_ITEM_ICON_CLASS: Record<NavTabId, string> = {
  bots: "text-(--nuko-nav-bots)",
  threads: "text-(--nuko-nav-threads)",
  more: "text-(--nuko-nav-more)",
};

export const NAV_ITEM_ORDER: ReadonlyArray<NavTabId> = ["bots", "threads", "more"];

export function useNavItemLabels(): Record<NavTabId, string> {
  const gt = useGT();
  return {
    bots: gt({ context: "navigation: the Bots, their chats and what needs the user" })`Bots`,
    threads: gt({ context: "navigation item: the list of threads by project" })`Threads`,
    more: gt({ context: "navigation item: opens the other pages" })`More`,
  };
}

/** A count of things that need the user, in the layout's attention color; nothing at zero. */
export function NavCountBadge(props: { count: number; className?: string; label?: string }) {
  const text = formatNavCount(props.count);
  if (text === null) return null;
  return (
    <span
      aria-label={props.label}
      data-nuko-count=""
      className={cn(
        "inline-flex h-[1.125rem] min-w-[1.125rem] shrink-0 items-center justify-center rounded-full bg-(--nuko-count) px-1.5 text-2xs leading-none font-semibold text-(--nuko-count-foreground) tabular-nums",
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
 * Every page and action the Classic sidebar footer reaches, for the phone's More sheet.
 * `beforeRun` closes whatever surface opened the entry.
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
