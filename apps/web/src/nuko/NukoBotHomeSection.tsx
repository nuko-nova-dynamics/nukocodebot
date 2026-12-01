import { nukoIsBot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type NukoBotProject,
  nukoHomeProjectChoices,
  nukoSameProject,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { HouseIcon, PencilIcon, XIcon } from "lucide-react";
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
import { useEnvironmentShellStatus } from "~/state/shell";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

/** The project a Bot runs in and reads, on its page: pick one on its machine, or clear it. */
export function NukoBotHomeSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const live = useEnvironmentShellStatus(props.threadRef.environmentId) === "live";
  const projects = useProjects();
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  if (!nukoIsBot(bot)) return null;
  const home = bot.botConfig.homeProject;
  const project =
    home === undefined
      ? undefined
      : projects.find((entry) =>
          nukoSameProject(home, { environmentId: entry.environmentId, projectId: entry.id }),
        );
  const choices = (search: string) =>
    nukoHomeProjectChoices({
      projects,
      environmentId: props.threadRef.environmentId,
      home,
      query: search,
    });
  const picker = choices(query);
  const canPick = canWrite && choices("").choices.length > 0;

  const save = (homeProject: NukoBotProject | null) =>
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain: { homeProject } },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to update Bot"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
    });

  const title =
    project?.title ?? (live ? gt("Project no longer exists") : gt("Project not loaded"));

  return (
    <ThreadDetailsSection
      headingId="bot-board-home"
      title={gt("Home project")}
      actions={
        canPick ? (
          <Menu onOpenChange={(open) => (open ? undefined : setQuery(""))}>
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Choose a home project")}
                    />
                  }
                />
              }
              label={<T>Choose a home project</T>}
            >
              <PencilIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <MenuPopup side="bottom" align="end" className="max-h-96 w-72">
              <MenuSearchInput
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder={gt("Search projects")}
                aria-label={gt("Search projects")}
              />
              <MenuGroup>
                {picker.choices.length === 0 ? (
                  <MenuItem disabled>
                    <T>No projects match</T>
                  </MenuItem>
                ) : null}
                {picker.choices.map(({ project: choice }) => (
                  <MenuItem
                    key={choice.id}
                    onClick={() =>
                      save({ environmentId: choice.environmentId, projectId: choice.id })
                    }
                  >
                    <MenuItemLabel>{choice.title}</MenuItemLabel>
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
      {home === undefined ? (
        <p className="px-2.5 text-xs text-muted-foreground">
          <T>
            None: it runs in a scratch folder. With a home project it reads that project's files,
            and changes still go to workers.
          </T>
        </p>
      ) : (
        <div
          className={cn(
            "flex items-center gap-1.5 rounded-lg py-1.5",
            THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
          )}
        >
          <HouseIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span
              className={cn(
                "truncate text-sm font-medium",
                project === undefined ? "text-muted-foreground" : "text-foreground/80",
              )}
            >
              {title}
            </span>
            <span className="truncate text-2xs text-muted-foreground">
              {project === undefined ? (
                <T>Runs in a scratch folder until the project is back</T>
              ) : (
                <T>Reads its files here. Changes go to workers.</T>
              )}
            </span>
          </div>
          {canWrite ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt("Remove the home project")}
                  onClick={() => save(null)}
                >
                  <XIcon className="size-3.5" />
                </ThreadDetailsControl>
              }
              label={<T>Remove the home project</T>}
            />
          ) : null}
        </div>
      )}
    </ThreadDetailsSection>
  );
}
