import { nukoOptionLabel } from "@t3tools/client-runtime/nuko/home-brief";
import { T } from "gt-react";
import { CheckIcon } from "lucide-react";

import { cn } from "~/lib/utils";

export function DecisionOption(props: {
  letter: string;
  label: string;
  detail?: string | undefined;
  chosen?: boolean;
  ticked?: boolean;
  muted?: boolean;
  disabled?: boolean;
  onPick?: () => void;
}) {
  const checkbox = props.ticked !== undefined;
  const filled = props.chosen === true || props.ticked === true;
  const { text, recommended } = nukoOptionLabel(props.label);
  const body = (
    <>
      <span aria-hidden data-nuko-option-key="" data-filled={filled ? "" : undefined}>
        {filled ? <CheckIcon className="size-3.5" strokeWidth={3} /> : props.letter}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
          <span className={cn("min-w-0 wrap-anywhere", props.muted ? "" : "font-medium")}>
            {text}
          </span>
          {recommended ? (
            <span data-nuko-option-recommended="" className="shrink-0 text-xs font-semibold">
              <T context="tag on the choice a Bot recommends">Recommended</T>
            </span>
          ) : null}
        </span>
        {props.detail === undefined ? null : (
          <span data-nuko-option-detail="" className="text-sm leading-5 wrap-anywhere">
            {props.detail}
          </span>
        )}
      </span>
    </>
  );
  const shared = {
    "data-nuko-option": props.muted ? "other" : "choice",
    "data-chosen": filled ? "" : undefined,
    "data-recommended": recommended ? "" : undefined,
  };
  return props.onPick === undefined ? (
    <div {...shared} data-settled="">
      {body}
    </div>
  ) : (
    <button
      type="button"
      {...shared}
      {...(checkbox ? { role: "checkbox", "aria-checked": props.ticked } : {})}
      disabled={props.disabled}
      onClick={props.onPick}
    >
      {body}
    </button>
  );
}
