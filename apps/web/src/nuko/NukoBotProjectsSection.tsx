import { nukoIsBot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  type NukoBotChainUpdate,
  type NukoBotProject,
  nukoProjectChoices,
  nukoSameProject,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FolderIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSearchInput,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentShellStatus } from "~/state/shell";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

const isOf = (ref: NukoBotProject) => (project: EnvironmentProject) =>
  nukoSameProject(ref, { environmentId: project.environmentId, projectId: project.id });

function ProjectRow(props: {
  listed: NukoBotProject;
  project: EnvironmentProject | undefined;
  machine: string | null;
  connected: boolean;
  canWrite: boolean;
  onRemove: () => void;
}) {
  const gt = useGT();
  // Only a connected machine whose data is current can say a project is gone.
  const live = useEnvironmentShellStatus(props.listed.environmentId) === "live";
  const current = props.connected && live;
  const title =
    props.project?.title ?? (current ? gt("Project no longer exists") : gt("Project not loaded"));
  const machine = props.machine ?? gt("A machine not connected here");
  const detail = props.connected ? machine : gt("{machine} is not connected", { machine });
  return (
    <li
      className={cn(
        "flex items-center gap-1.5 rounded-lg py-1.5",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <FolderIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span
          className={cn(
            "truncate text-sm font-medium",
            props.project === undefined || !props.connected
              ? "text-muted-foreground"
              : "text-foreground/80",
          )}
        >
          {title}
        </span>
        <span className="truncate text-2xs text-muted-foreground">{detail}</span>
      </div>
      {props.canWrite ? (
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt("Remove {title}", { title })}
              onClick={props.onRemove}
            >
              <XIcon className="size-3.5" />
            </ThreadDetailsControl>
          }
          label={<T>Remove from this Bot</T>}
        />
      ) : null}
    </li>
  );
}

/** The projects a Bot looks after, on its page: add from any connected machine, or remove. */
export function NukoBotProjectsSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const projects = useProjects();
  const { environments } = useEnvironments();
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  if (!nukoIsBot(bot)) return null;
  const listed = bot.botConfig.projects ?? [];
  const machineOf = (environmentId: string) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const isConnected = (environmentId: string) =>
    connected.some((environment) => environment.environmentId === environmentId);
  const picker = nukoProjectChoices({ projects, listed, machines: connected, query });
  const canAdd =
    canWrite &&
    nukoProjectChoices({ projects, listed, machines: connected, query: "" }).choices.length > 0;

  const save = (nukoBotChain: NukoBotChainUpdate) =>
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to update Bot"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
    });

  return (
    <ThreadDetailsSection
      headingId="bot-board-projects"
      title={gt("Projects")}
      actions={
        canAdd ? (
          <Menu onOpenChange={(open) => (open ? undefined : setQuery(""))}>
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Add a project")}
                    />
                  }
                />
              }
              label={<T>Add a project</T>}
            >
              <PlusIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <MenuPopup side="bottom" align="end" className="max-h-96 w-72">
              <MenuSearchInput
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder={gt("Search projects or machines")}
                aria-label={gt("Search projects or machines")}
              />
              <MenuGroup>
                {picker.choices.length === 0 ? (
                  <MenuItem disabled>
                    <T>No projects match</T>
                  </MenuItem>
                ) : null}
                {picker.choices.map(({ project, machine }) => (
                  <MenuItem
                    key={`${project.environmentId}:${project.id}`}
                    onClick={() =>
                      save({
                        addProject: { environmentId: project.environmentId, projectId: project.id },
                      })
                    }
                  >
                    <span className="flex min-w-0 items-baseline gap-2">
                      <MenuItemLabel>{project.title}</MenuItemLabel>
                      {connected.length > 1 ? <MenuItemDetail>{machine}</MenuItemDetail> : null}
                    </span>
                  </MenuItem>
                ))}
                {picker.more > 0 ? (
                  <MenuItem disabled>
                    {gt("{count} more: type to narrow", { count: picker.more })}
                  </MenuItem>
                ) : null}
              </MenuGroup>
            </MenuPopup>
          </Menu>
        ) : null
      }
    >
      <div>
        {listed.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground">
            <T>Projects this Bot looks after. It can still work in any project.</T>
          </p>
        ) : (
          <ul aria-label={gt("Projects")} className="m-0 list-none p-0">
            {listed.map((entry) => (
              <ProjectRow
                key={`${entry.environmentId}:${entry.projectId}`}
                listed={entry}
                project={projects.find(isOf(entry))}
                machine={machineOf(entry.environmentId)}
                connected={isConnected(entry.environmentId)}
                canWrite={canWrite}
                onRemove={() => save({ removeProject: entry })}
              />
            ))}
          </ul>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
