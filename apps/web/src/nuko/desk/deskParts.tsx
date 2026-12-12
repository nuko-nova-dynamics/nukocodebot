import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type ComponentProps, createContext, type ReactNode, use } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import type { DeskItem } from "./desk.logic";

export type DeskCardItem = DeskItem<EnvironmentThreadShell>;

/** Opens a thread from the Desk, through the Bot's machine when this client is not connected. */
export type DeskOpenThread = (thread: ScopedThreadRef, bot: EnvironmentThreadShell) => void;

/**
 * How roomy a Desk card is: "full" on Bot home, "compact" in the sidebar, where the same cards
 * answer in place at a sidebar's width.
 */
export type DeskDensity = "full" | "compact";

export const DeskDensityContext = createContext<DeskDensity>("full");

export function useDeskDensity(): DeskDensity {
  return use(DeskDensityContext);
}

/** A card's action button, sized for the card's density. */
export function DeskButton(props: Omit<ComponentProps<typeof Button>, "size">) {
  return <Button size={useDeskDensity() === "compact" ? "sm" : "lg"} {...props} />;
}

/** The Desk's controls: the shared Button, with the layout's action color and corner. */
export function DeskControls(props: { children: ReactNode; className?: string }) {
  return (
    <div
      data-nuko-controls=""
      className={cn(
        // conversations-layout.css gives these a calm ink primary and square-ish corners.
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

/** Text that shows its first lines until Details opens it in place. */
export function Clamp(props: {
  open: boolean;
  lines: 2 | 3;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "break-words whitespace-pre-line",
        !props.open && (props.lines === 2 ? "line-clamp-2" : "line-clamp-3"),
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

export interface DeskDetails {
  readonly open: boolean;
  readonly toggle: ReactNode;
  readonly panel: (extra: ReactNode) => ReactNode;
}

/** One primary action, at most one quiet secondary, then Details and its folded evidence. */
export function ActionRow(props: {
  primary: ReactNode;
  secondary?: ReactNode;
  details: DeskDetails;
  extra?: ReactNode;
}) {
  return (
    <div className="flex flex-col">
      <DeskControls className="flex flex-wrap items-center gap-2">
        {props.primary}
        {props.secondary ?? null}
        <span className="ms-auto">{props.details.toggle}</span>
      </DeskControls>
      {props.details.panel(props.extra ?? null)}
    </div>
  );
}
