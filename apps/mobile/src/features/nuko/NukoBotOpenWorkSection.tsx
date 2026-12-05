import type { NukoOpenWorkItem } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";

import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useNowMinuteMs } from "../../lib/clock";
import { relativeTime } from "../../lib/time";

/** Read-only projection of the selected Bot's list; the server decides which items it includes. */
export function NukoBotOpenWorkSection(props: {
  readonly items: ReadonlyArray<NukoOpenWorkItem>;
  readonly hidden: number;
}) {
  const gt = useGT();
  const message = useMessages();
  const now = useNowMinuteMs();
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
        return item.outcome === "unreadable"
          ? gt({ context: "open work state" })`Can't be read, not reported`
          : gt({ context: "open work state" })`Ended, not reported`;
      case "closed":
        return item.closedBy === "julio"
          ? gt({ context: "open work closed by the user" })`Dismissed by you`
          : item.closedBy === "bot"
            ? gt({ context: "open work closed by the Bot" })`Closed by the Bot`
            : gt({ context: "open work state" })`Closed`;
    }
  };
  const row = (item: NukoOpenWorkItem) => (
    <ListRowLayout
      key={item.id}
      label={item.title}
      description={[
        state(item),
        relativeTime(item.changedAt, now, message),
        item.state === "closed" ? item.reason : item.machine,
        item.state === "ended" && item.unreported === true
          ? gt({ context: "open work moved to Needs you" })`On your list`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")}
    />
  );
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
