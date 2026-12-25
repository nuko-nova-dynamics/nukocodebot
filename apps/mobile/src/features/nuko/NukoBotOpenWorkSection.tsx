import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { nukoNotifyLevel } from "@t3tools/contracts/nuko/notifications";
import type { NukoOpenWorkItem } from "@t3tools/contracts/nuko/openWork";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useNowMinuteMs } from "../../lib/clock";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { readThreadShell } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { botChatEnvironment } from "./botChat/botChatState";

const listed = (item: NukoOpenWorkItem) => item.state === "ended" && item.unreported === true;
const availableWork = (bot: EnvironmentThreadShell | null) =>
  nukoIsBot(bot) &&
  bot.archivedAt === null &&
  bot.connectionPhase === "connected" &&
  nukoNotifyLevel(bot.botConfig.notifications, "message") !== "off"
    ? (bot.botConfig.openWork ?? [])
    : null;

function DismissibleOpenWorkRow({
  target,
  id,
  round,
  label,
  description,
}: {
  readonly target: ScopedThreadRef;
  readonly id: string;
  readonly round: number;
  readonly label: string;
  readonly description: string;
}) {
  const gt = useGT();
  const dismiss = useAtomCommand(botChatEnvironment.dismissListedOpenWork, {
    reportFailure: false,
  });
  const [status, setStatus] = useState<
    "idle" | "sending" | "unavailable" | "unknown" | "dismissed"
  >("idle");
  const submitted = useRef(false);
  const accepted = gt`Dismissal accepted. Waiting for the list to update.`;
  const unavailable = gt`Dismissal is unavailable right now. You can try again.`;
  const unknown = gt`Dismissal not confirmed. You can try again.`;
  const feedback = { idle: null, sending: null, unavailable, unknown, dismissed: accepted };
  const notice = feedback[status];
  const dismissLabel = gt`Dismiss`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announce only while this exact round is on screen
  useEffect(() => {
    if (notice && Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);
  const press = async () => {
    if (
      submitted.current ||
      !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope) ||
      !availableWork(readThreadShell(target))?.some(
        (item) => item.id === id && item.dismissRound === round && listed(item),
      )
    )
      return;
    submitted.current = true;
    setStatus("sending");
    let reply: Awaited<ReturnType<typeof dismiss>> | undefined;
    try {
      reply = await dismiss({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, itemId: id, round },
      });
    } catch {
      // Without a reply we cannot know whether this exact round was dismissed.
    }
    const result =
      reply?._tag !== "Success"
        ? "unknown"
        : reply.value.status === "notAvailable"
          ? "unavailable"
          : "dismissed";
    // Only the server can change the row. An explicit retry of this round is idempotent.
    submitted.current = result === "dismissed";
    setStatus(result);
  };
  return (
    <ListRowLayout
      label={label}
      description={description}
      meta={
        notice && (
          <AppText
            textRole="footnote"
            accessibilityLiveRegion="polite"
            className="text-foreground-muted"
          >
            {notice}
          </AppText>
        )
      }
      accessory={
        <Button
          size="compact"
          tone="text"
          label={dismissLabel}
          accessibilityLabel={[dismissLabel, label].join(", ")}
          disabled={status === "dismissed"}
          loading={status === "sending"}
          onPress={() => void press()}
        />
      }
    />
  );
}

/** The server decides which work is listed and when it is dismissed. */
export function NukoBotOpenWorkSection(props: {
  readonly bot: EnvironmentThreadShell;
  readonly target: ScopedThreadRef;
  readonly items: ReadonlyArray<NukoOpenWorkItem>;
  readonly hidden: number;
}) {
  const gt = useGT();
  const message = useMessages();
  const now = useNowMinuteMs();
  const canDismiss = useAtomValue(
    botChatEnvironment.dismissListedOpenWork.permissionAtom(props.target.environmentId),
  );
  const allowed = canDismiss && availableWork(props.bot) !== null;
  const open = props.items.filter((item) => item.state !== "closed");
  const closed = props.items.filter((item) => item.state === "closed");
  const state = (item: NukoOpenWorkItem): string => {
    switch (item.state) {
      case "running":
        return item.stalled === true
          ? gt({ context: "open work: running but quiet for a long time" })`No activity`
          : gt({ context: "open work state" })`Running`;
      case "needsInput":
        return gt({ context: "open work state" })`Needs input`;
      case "ended":
        switch (item.outcome) {
          case "completed":
            return gt({ context: "open work state" })`Run completed, not reported`;
          case "failed":
            return gt({ context: "open work state" })`Run failed, not reported`;
          case "interrupted":
            return gt({ context: "open work state" })`Run interrupted, not reported`;
          case "cancelled":
            return gt({ context: "open work state" })`Run cancelled, not reported`;
          case "unreadable":
            return gt({ context: "open work state" })`Can't be read, not reported`;
          default:
            // An older server sends no outcome.
            return gt({ context: "open work state" })`Ended, not reported`;
        }
      case "closed":
        return item.closedBy === "owner"
          ? gt({ context: "open work closed by the user" })`Dismissed by you`
          : item.closedBy === "bot"
            ? gt({ context: "open work closed by the Bot" })`Closed by the Bot`
            : gt({ context: "open work state" })`Closed`;
    }
  };
  const row = (item: NukoOpenWorkItem) => {
    const description = [
      state(item),
      formatCompactRelativeTime(item.changedAt, message, now),
      item.state === "closed" ? item.reason : item.machine,
      listed(item)
        ? gt({
            context: "open work ended long ago and the Bot has not reported it",
          })`Report overdue`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const round = item.dismissRound;
    if (allowed && round !== undefined && listed(item)) {
      const { target } = props;
      return (
        <DismissibleOpenWorkRow
          key={JSON.stringify([target.environmentId, target.threadId, item.id, round])}
          target={target}
          label={item.title}
          description={description}
          id={item.id}
          round={round}
        />
      );
    }
    return <ListRowLayout key={item.id} label={item.title} description={description} />;
  };
  const hidden = props.hidden > 0 ? gt`${{ count: props.hidden }} more not shown` : undefined;
  return (
    <>
      {open.length > 0 ? (
        <ListSection footer={hidden}>{open.map(row)}</ListSection>
      ) : hidden !== undefined ? (
        <ListSection>
          <ListRowLayout label={hidden} />
        </ListSection>
      ) : null}
      {closed.length > 0 ? (
        <ListSection title={gt`Closed without a report`}>{closed.map(row)}</ListSection>
      ) : null}
      {props.items.length === 0 && props.hidden === 0 ? (
        <ListSection>
          <ListRowLayout label={gt`No open work listed`} />
        </ListSection>
      ) : null}
    </>
  );
}
