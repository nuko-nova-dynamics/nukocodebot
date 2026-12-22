import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type BotGroups, groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";

import { openNewBotDialog } from "~/components/chat/NewBotDialog";
import { SidebarBotBlock, type SidebarRename } from "~/components/sidebar/SidebarBotBlock";
import { Button } from "~/components/ui/button";
import { SidebarInset, useSidebar } from "~/components/ui/sidebar";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useScratchProject } from "~/hooks/useScratchProject";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { homeBot } from "~/nuko/layout/navModel.logic";
import { botFilesEnvironment } from "~/state/botFiles";
import { useQuietThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";

import { DeskControls } from "./deskParts";

const NO_RENAME: SidebarRename = {
  threadKey: null,
  title: "",
  onTitleChange: () => undefined,
  onCommit: () => undefined,
  onCancel: () => undefined,
};

function NoBots() {
  const gt = useGT();
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(null);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  return (
    <div className="flex flex-col items-start gap-3">
      <h2 className="text-lg font-semibold">
        <T>No Bots yet</T>
      </h2>
      <p className="text-sm text-muted-foreground">
        <T>A Bot keeps a chat with you and runs threads for you. Make one to start.</T>
      </p>
      {environmentId === null || !canCreate ? null : (
        <DeskControls>
          <Button onClick={() => openNewBotDialog(environmentId)}>
            <PlusIcon aria-hidden />
            {gt`New Bot`}
          </Button>
        </DeskControls>
      )}
    </div>
  );
}

export function BotHomePage() {
  const gt = useGT();
  const groups = groupBots(useQuietThreadShells());
  const chief = homeBot(groups.bots);
  const { isMobile } = useSidebar();
  const title = gt({ context: "page title: the Bots-first layout's overview" })`Bots`;
  if (chief !== null && !isMobile) {
    return (
      <Navigate
        replace
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(scopeThreadRef(chief.environmentId, chief.id))}
      />
    );
  }
  return (
    <SidebarInset
      {...workspaceAreaProps("bots", 1, title)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron}>
          <h1 className="min-w-0 truncate text-sm font-medium">{title}</h1>
        </WorkspacePageHeader>
        <div className="relative min-h-0 flex-1">
          <div className="scrollbar-gutter-both h-full overflow-y-auto px-2 pt-2 pb-24">
            {chief === null ? (
              <div className="mx-auto w-full max-w-[46rem] px-4 pt-8">
                <NoBots />
              </div>
            ) : (
              <PhoneBotList groups={groups} />
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function PhoneBotList(props: { groups: BotGroups<EnvironmentThreadShell> }) {
  const navigate = useNavigate();
  return (
    <SidebarBotBlock
      botGroups={props.groups}
      routeThreadKey={null}
      rename={NO_RENAME}
      onNavigate={(threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
      onContextMenu={() => undefined}
    />
  );
}
