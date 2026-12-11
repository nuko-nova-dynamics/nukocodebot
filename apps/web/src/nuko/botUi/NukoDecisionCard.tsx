import { T } from "gt-react";
import { CheckIcon, ChevronDownIcon, type LucideIcon } from "lucide-react";
import { useId, useState, type HTMLAttributes, type ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * Theme for the shared buttons inside a decision card: the filled button takes the accent, the
 * one color that means "this needs you", and focus rings follow it.
 */
const ACCENT_BUTTONS =
  "[--primary:var(--nk-accent)] [--primary-foreground:var(--nk-accent-ink)] [--ring:var(--nk-accent)]";

/** Secondary ink on the 13px meta size, which has no class of its own beside `nk-meta`'s ink-3. */
export const INK_2 = { color: "var(--nk-ink-2)" } as const;

type CardAttributes = Omit<HTMLAttributes<HTMLDivElement>, "children" | "className"> & {
  readonly [data: `data-${string}`]: string | undefined;
};

/**
 * What a Bot asks of the user, in its chat: a solid card with a short kind label, the ask, one
 * line of context, one primary action and one quiet one, and the evidence behind "Details". Every
 * card asking the user something uses it, so all of them read the same way.
 */
export function NukoDecisionCard(
  props: CardAttributes & {
    readonly icon: LucideIcon;
    /** Two or three words, beside the context under the ask: "Needs your OK", "Question". */
    readonly kind: ReactNode;
    readonly ask: ReactNode;
    /** One line: the worker, the recipient, the machine. */
    readonly context?: ReactNode;
    /** Shown between the ask and the actions, such as a question's options. */
    readonly children?: ReactNode;
    /** The primary action first, then the quiet one. */
    readonly actions?: ReactNode;
    /** The evidence, opened in place by a "Details" button at the end of the actions. */
    readonly details?: ReactNode;
    /** Replaces "Details" when the evidence is something to change, such as "Edit". */
    readonly detailsLabel?: ReactNode;
    readonly detailsOpen?: boolean;
    readonly onDetailsOpenChange?: (open: boolean) => void;
    /** A line under the actions: an error, or why the primary action is off. */
    readonly notice?: ReactNode;
  },
) {
  const {
    icon: Icon,
    kind,
    ask,
    context,
    children,
    actions,
    details,
    detailsLabel,
    detailsOpen,
    onDetailsOpenChange,
    notice,
    ...attributes
  } = props;
  const [ownOpen, setOwnOpen] = useState(false);
  const open = detailsOpen ?? ownOpen;
  const setOpen = onDetailsOpenChange ?? setOwnOpen;
  const detailsId = useId();
  return (
    <div
      role="group"
      {...attributes}
      className={cn(
        "nk-raised relative flex w-full max-w-xl min-w-0 flex-col rounded-none border border-(--nk-glass-edge) px-4.5 py-4 text-(--nk-ink) backdrop-blur-(--nk-glass-blur) backdrop-saturate-(--nk-glass-saturate)",
        ACCENT_BUTTONS,
      )}
    >
      <div className="nk-heading whitespace-pre-line wrap-break-word">{ask}</div>
      {/* What kind of ask it is and who asks share one quiet line under the ask, not a label above it. */}
      <div className="nk-meta mt-1.5 flex min-w-0 items-center gap-3">
        <span className="flex shrink-0 items-center gap-1.5" style={INK_2}>
          <Icon aria-hidden strokeWidth={1.75} className="size-4 shrink-0 text-(--nk-accent)" />
          {kind}
        </span>
        {context === undefined || context === null ? null : (
          <span className="min-w-0 truncate">{context}</span>
        )}
      </div>
      {children === undefined || children === null ? null : (
        <div className="mt-3 min-w-0">{children}</div>
      )}
      {actions === undefined && details === undefined ? null : (
        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          {actions}
          {details === undefined ? null : (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailsId}
              onClick={() => setOpen(!open)}
              className="ms-auto inline-flex h-8 items-center gap-1 rounded-xs px-2 text-sm font-medium text-(--nk-ink-2) outline-none hover:bg-(--nk-hover) hover:text-(--nk-ink) focus-visible:ring-2 focus-visible:ring-(--nk-accent) focus-visible:ring-inset sm:h-7"
            >
              {detailsLabel ?? <T context="opens the evidence behind a decision card">Details</T>}
              <ChevronDownIcon
                aria-hidden
                strokeWidth={1.75}
                className={cn(
                  "size-3.5 transition-transform duration-200 ease-(--nk-ease-out) motion-reduce:transition-none",
                  open && "rotate-180",
                )}
              />
            </button>
          )}
        </div>
      )}
      {notice === undefined || notice === null ? null : (
        <div className="mt-2 text-sm text-warning-foreground">{notice}</div>
      )}
      {details === undefined ? null : (
        <div
          id={detailsId}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-(--nk-ease-out) motion-reduce:transition-none",
            open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          {/* Open, it lets lists inside it (a recipient's contact matches) reach past the card. */}
          <div
            className={cn("min-h-0", open ? "overflow-visible" : "overflow-hidden")}
            inert={!open}
          >
            <div className="pt-3">{details}</div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A decided card, collapsed to one quiet line with a check: "You approved", "You answered: Strict
 * schemas". `children` adds what can still be done, such as sending a lost answer again.
 */
export function NukoDecisionResolved(
  props: CardAttributes & {
    readonly text: ReactNode;
    /** No check: the card closed without the user deciding it. */
    readonly closed?: boolean;
    readonly children?: ReactNode;
  },
) {
  const { text, closed, children, ...attributes } = props;
  return (
    <div
      role="group"
      {...attributes}
      className={cn("flex max-w-xl min-w-0 flex-col gap-1.5 px-1", ACCENT_BUTTONS)}
    >
      <div className="nk-meta flex min-w-0 items-start gap-1.5">
        {closed === true ? null : (
          <CheckIcon aria-hidden strokeWidth={1.75} className="mt-0.5 size-3.5 shrink-0" />
        )}
        <span className="min-w-0 wrap-break-word">{text}</span>
      </div>
      {children}
    </div>
  );
}

/** The evidence a decision card holds, set apart from the card's own text. */
export function NukoDecisionEvidence(props: {
  readonly children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "rounded-none bg-(--nk-hover) px-3 py-2.5 text-sm text-(--nk-ink) wrap-anywhere",
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}
