import type { NukoTeam } from "@t3tools/client-runtime/nuko/bot-teams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, FolderPlusIcon, PinIcon } from "lucide-react";
import type { ReactNode } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useThreadActions } from "~/hooks/useThreadActions";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { nukoCreateSectionAndRename } from "./sidebarLayout";

type Bot = EnvironmentThreadShell;

const FACES = 3;
const FACE_PX = 20;
const FACE_STEP_PX = 13;
const FOLD_CHEVRON_PX = 24;

const LINE =
  "pointer-events-none absolute border-sidebar-muted-foreground/45 in-data-dragging-bot:hidden";
const CONTROL =
  "absolute z-1 flex h-6 items-center justify-center rounded-md text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-active hover:text-sidebar-foreground focus-visible:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

export function teamFaces(bots: ReadonlyArray<Bot>, px = FACE_PX) {
  return (
    <span aria-hidden className="flex shrink-0">
      {bots.slice(0, FACES).map((bot, index) => (
        <span
          key={`${bot.environmentId}:${bot.id}`}
          className={cn("relative flex", NUKO_AVATAR_EDGE_CLASS)}
          style={{ marginInlineStart: index === 0 ? 0 : FACE_STEP_PX - FACE_PX }}
        >
          <BotAvatar
            threadId={bot.id}
            choice={bot.botConfig?.avatar}
            state="idle"
            mood="neutral"
            size={px}
          />
        </span>
      ))}
    </span>
  );
}

export function foldControlWidth(team: NukoTeam<Bot> | undefined): number {
  if (team === undefined || !team.managesTeam) return 0;
  const faces = Math.min(team.tucked.length, FACES);
  return FOLD_CHEVRON_PX + (faces === 0 ? 0 : FACE_PX + (faces - 1) * FACE_STEP_PX + 4);
}

function PinControl(props: { readonly bot: Bot; readonly nested: boolean }) {
  const gt = useGT();
  const { bot } = props;
  const { pinThread, unpinThread } = useThreadActions();
  const canPin = useEnvironmentScope(bot.environmentId, AuthOrchestrationOperateScope);
  const pinned = bot.pinnedAt !== null;
  if (!pinned && !canPin) return null;
  const label = pinned
    ? gt`Unpin ${{ name: bot.title }}`
    : gt`Pin ${{ name: bot.title }} to the top`;
  const ref = scopeThreadRef(bot.environmentId, bot.id);
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          aria-pressed={pinned}
          disabled={!canPin}
          data-nuko-pin={pinned ? "pinned" : ""}
          onClick={() => void (pinned ? unpinThread(ref) : pinThread(ref))}
          className={cn(
            CONTROL,
            "end-1 w-6",
            props.nested ? "top-1" : "top-1.5",
            !pinned &&
              "opacity-0 group-hover/bot-row:opacity-100 group-has-focus-visible/bot-row:opacity-100",
          )}
        />
      }
      label={label}
      side="right"
    >
      <PinIcon aria-hidden className={cn("size-3.5 rotate-45", pinned && "fill-current")} />
    </SharedTooltipTrigger>
  );
}

function FoldControl(props: {
  readonly team: NukoTeam<Bot>;
  readonly nested: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { entry, folded, tucked } = props.team;
  const name = entry.bot.title;
  const label = folded
    ? gt({ context: "unfolds the Bots that report to this Bot" })`Show ${{ name }}'s Bots`
    : gt({ context: "folds away the Bots that report to this Bot" })`Hide ${{ name }}'s Bots`;
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-expanded={!folded}
          aria-label={label}
          onClick={props.onToggle}
          className={cn(CONTROL, "end-1 gap-1 px-1", props.nested ? "bottom-0.5" : "bottom-1")}
        />
      }
      label={folded ? tucked.map((bot) => bot.title).join(", ") : label}
      side="right"
    >
      {folded ? teamFaces(tucked) : null}
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "size-4 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none",
          folded && "-rotate-90 rtl:rotate-90",
        )}
      />
    </SharedTooltipTrigger>
  );
}

export function NukoTeamRow(props: {
  readonly botKey: string;
  readonly bot: Bot;
  readonly team: NukoTeam<Bot> | undefined;
  readonly nested: boolean;
  readonly onToggleTeam: (key: string) => void;
  readonly children: ReactNode;
}) {
  const { team, nested } = props;
  return (
    <div data-nuko-bot-key={props.botKey} className="group/bot-row @container/bot-row relative">
      {nested ? (
        <span
          aria-hidden
          className={cn(
            LINE,
            "-start-2 -top-px h-[calc(50%+1px)] w-3 rounded-es-lg border-s border-b",
          )}
        />
      ) : null}
      {props.children}
      {team !== undefined && team.reports.length > 0 ? (
        <span
          aria-hidden
          className={cn(LINE, "bottom-0 h-1.5 border-s", nested ? "start-[1.3125rem]" : "start-7")}
        />
      ) : null}
      {team === undefined ? null : <PinControl bot={props.bot} nested={nested} />}
      {team?.managesTeam === true ? (
        <FoldControl
          team={team}
          nested={nested}
          onToggle={() => props.onToggleTeam(props.botKey)}
        />
      ) : null}
    </div>
  );
}

export function NukoTeamReports(props: { readonly nested: boolean; readonly children: ReactNode }) {
  return (
    <ul className={cn("flex flex-col gap-px pt-px", props.nested ? "ms-[1.3125rem]" : "ms-7")}>
      {props.children}
    </ul>
  );
}

export function NukoTeamBranch(props: { readonly last: boolean }) {
  return props.last ? null : (
    <span aria-hidden className={cn(LINE, "start-0 -top-px -bottom-px border-s")} />
  );
}

export function NewGroupButton() {
  const gt = useGT();
  return (
    <button
      type="button"
      onClick={() => void nukoCreateSectionAndRename(gt`New group`)}
      className="flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <FolderPlusIcon aria-hidden className="size-4 shrink-0" />
      <span className="truncate">{gt`New group`}</span>
    </button>
  );
}
