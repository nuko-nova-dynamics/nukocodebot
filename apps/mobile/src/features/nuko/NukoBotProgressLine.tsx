import { botProgressLine } from "@t3tools/client-runtime/state/bot-avatar";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

/**
 * What a working Bot says it is doing, for its row in the Bot list: its running turn's latest
 * progress line. Null when it is not working, waits on Julio, or has not written a line yet.
 */
export function nukoBotRowProgress(
  bot: EnvironmentThreadShell,
  status: { readonly state: string; readonly needsYou: number },
): string | null {
  const working = status.state === "working" || status.state === "thinking";
  return working && status.needsYou === 0 ? botProgressLine(bot) : null;
}

/** The progress line under a working Bot's name, in place of the bare "Working". */
export function NukoBotProgressLine(props: {
  readonly text: string | null;
  readonly className: string;
}) {
  if (props.text === null) return null;
  return (
    <Text className={cn("min-w-0 text-xs", props.className)} numberOfLines={1}>
      {props.text}
    </Text>
  );
}
