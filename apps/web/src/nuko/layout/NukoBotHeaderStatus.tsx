import type { ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";

import { useBotBoard } from "~/components/bot/useBotBoard";
import { useQuietThreadShell } from "~/state/entities";
import { nukoBotHeaderCounts } from "./botHeaderStatus.logic";
import { useNukoConversations } from "./nukoLayout";

/**
 * In the Conversations layout, one quiet line beside a Bot chat's name: "2 working, 1 needs you".
 * It shows only while something runs or waits; Classic shows nothing.
 */
export function NukoBotHeaderStatus(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const conversations = useNukoConversations();
  const board = useBotBoard(props.threadRef);
  const bot = useQuietThreadShell(props.threadRef);
  if (!conversations) return null;
  const { working, needsYou } = nukoBotHeaderCounts({
    board,
    openWork: bot?.botConfig?.openWork,
    botEnvironmentId: props.threadRef.environmentId,
  });
  if (working === 0 && needsYou === 0) return null;
  const workingText =
    working === 0
      ? null
      : gt({ context: "a Bot chat's header: how many of the Bot's workers are running" })`${plural(
          { count: working },
          { one: part`${{ count: working }} working`, other: part`${{ count: working }} working` },
        )}`;
  const needsText =
    needsYou === 0
      ? null
      : gt({
          context: "a Bot chat's header: how many of the Bot's workers wait for the user",
        })`${plural(
          { count: needsYou },
          {
            one: part`${{ count: needsYou }} needs you`,
            other: part`${{ count: needsYou }} need you`,
          },
        )}`;
  return (
    <span
      data-nuko-bot-header-status=""
      className="min-w-0 shrink truncate text-xs text-muted-foreground"
    >
      {workingText}
      {workingText !== null && needsText !== null ? ", " : null}
      {needsText === null ? null : <span className="text-warning-foreground">{needsText}</span>}
    </span>
  );
}
