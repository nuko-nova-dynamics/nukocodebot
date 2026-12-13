import type { NukoBotStatusIcon } from "@t3tools/client-runtime/nuko/bot-transcript";
import { part, plural, useGT } from "gt-react";
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleDotIcon,
  ClockIcon,
  FileTextIcon,
  GitBranchIcon,
  GlobeIcon,
  MailIcon,
  MessageCircleQuestionIcon,
  MessageSquareIcon,
  MonitorIcon,
  PlugIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { cn } from "~/lib/utils";
import type { NukoBotStep } from "./botSteps.logic";

export function NukoBotStatusGlyph(props: { icon: NukoBotStatusIcon; className?: string }) {
  const className = cn("size-3.5 shrink-0", props.className);
  switch (props.icon) {
    case "mail":
      return <MailIcon aria-hidden className={className} />;
    case "pr":
      return <PullRequestGlyph.pullRequest aria-hidden className={className} />;
    case "browser":
      return <GlobeIcon aria-hidden className={className} />;
    case "computer":
      return <MonitorIcon aria-hidden className={className} />;
    case "memory":
      return <BrainIcon aria-hidden className={className} />;
    case "routine":
      return <ClockIcon aria-hidden className={className} />;
    case "message":
      return <MessageSquareIcon aria-hidden className={className} />;
    case "delegate":
      return <GitBranchIcon aria-hidden className={className} />;
    case "file":
      return <FileTextIcon aria-hidden className={className} />;
    case "search":
      return <SearchIcon aria-hidden className={className} />;
    case "tool":
      return <PlugIcon aria-hidden className={className} />;
    case "waiting":
      return <MessageCircleQuestionIcon aria-hidden className={className} />;
  }
}

function StepIcon(props: { state: NukoBotStep["state"] }) {
  const className = "size-3 shrink-0";
  switch (props.state) {
    case "done":
      return <CheckIcon aria-hidden className={cn(className, "text-icon-muted")} />;
    case "running":
      return <CircleDotIcon aria-hidden className={cn(className, "text-foreground/80")} />;
    case "failed":
      return <XIcon aria-hidden className={cn(className, "text-destructive-foreground")} />;
  }
}

/**
 * A running Bot's working line, with what its turn has done folded under a "N steps" toggle. It
 * starts closed: the avatar's motion already shows the Bot is busy, and the list is there for
 * when the owner wants to check it is on track.
 */
export function NukoBotWorkingLine(props: {
  avatar: ReactNode;
  line: ReactNode;
  steps: ReadonlyArray<NukoBotStep> | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const steps = props.steps ?? [];
  // The row outlives the turn, so a list opened in one turn starts closed in the next; a turn is
  // known by its first step, since a replay can end one turn and start the next in one update.
  const turnKey = steps[0]?.id ?? null;
  const [shownTurn, setShownTurn] = useState(turnKey);
  if (shownTurn !== turnKey) {
    setShownTurn(turnKey);
    setOpen(false);
  }
  return (
    <div className="flex flex-col gap-1.5 px-1">
      <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
        {props.avatar}
        <span className="min-w-0 truncate">{props.line}</span>
        {steps.length === 0 ? null : (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            {gt({
              context: "toggle that shows what a working Bot has done so far",
            })`${plural({ count: steps.length }, { one: part`${{ count: steps.length }} step`, other: part`${{ count: steps.length }} steps` })}`}
          </button>
        )}
      </div>
      {open && steps.length > 0 ? (
        <ol
          aria-label={gt`Steps so far`}
          className="nuko-steps-enter ms-7 flex max-h-80 max-w-xl flex-col gap-1 overflow-y-auto border-s border-border/70 ps-3 text-xs"
        >
          {steps.map((step) => {
            const secondary = step.rawTool ?? step.detail;
            return (
              <li key={step.id} className="flex min-w-0 items-center gap-2">
                <StepIcon state={step.state} />
                {step.icon === undefined ? null : (
                  <NukoBotStatusGlyph icon={step.icon} className="size-3 text-icon-muted" />
                )}
                <span
                  className={cn(
                    "min-w-0 truncate",
                    secondary === undefined ? "flex-1" : "max-w-[60%] shrink-0",
                    step.state === "failed" ? "text-destructive-foreground" : "text-foreground/85",
                  )}
                >
                  {step.label}
                </span>
                {secondary === undefined ? null : (
                  <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                    {secondary}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}
