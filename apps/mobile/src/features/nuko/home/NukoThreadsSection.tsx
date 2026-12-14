import { useGT } from "gt-react-native";
import { Children, Fragment, isValidElement, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { HomeBotSection } from "../../bots/HomeBotSection";
import type { HomeBots } from "../../bots/homeBots";
import { ThreadListFilters } from "../../home/ThreadListFilters";
import { ThreadListV2SectionDivider } from "../../threads/thread-list-v2-items";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import type { NukoHomeMode, NukoHomeModeState } from "../layout/nukoLayout";

type Pane = "screen" | "sidebar";
const NO_ITEMS: ReadonlyArray<never> = [];

/**
 * Coding threads sit below the Bots on the home, under their own heading: the Bots are the frame,
 * and the machine and project filters apply to the threads only.
 */
function NukoThreadsHeading(props: { readonly pane: Pane }) {
  const gt = useGT();
  return (
    <ThreadListV2SectionDivider
      label={gt({ context: "home section of coding threads" })`Threads`}
      pane={props.pane}
    />
  );
}

/** A home with Bots and no coding threads: say where threads go, without calling it empty. */
function NukoNoThreads() {
  const gt = useGT();
  return (
    <View className="px-5 py-3">
      <Text className="text-sm text-foreground-muted">
        {gt`Coding threads you start with the compose button show up here.`}
      </Text>
    </View>
  );
}

/**
 * Bots first's switch at the top of the home. The Bots side keeps the count of what needs the
 * user while the threads show, as on web.
 */
function NukoHomeModeSwitch(props: {
  readonly state: NukoHomeModeState;
  readonly needsYou: number;
  readonly pane: Pane;
}) {
  const gt = useGT();
  const bots = gt({ context: "home switch, the user's Bots" })`Bots`;
  return (
    <View className={props.pane === "sidebar" ? "px-1 pb-2 pt-1" : "px-4 pb-3 pt-1"}>
      <SegmentedControl<NukoHomeMode>
        options={[
          {
            value: "bots",
            label:
              props.state.mode === "threads" && props.needsYou > 0
                ? `${bots} · ${props.needsYou}`
                : bots,
          },
          { value: "threads", label: gt({ context: "home switch, coding threads" })`Threads` },
        ]}
        selected={props.state.mode}
        onSelect={props.state.setMode}
        role="tab"
      />
    </View>
  );
}

/** Bots first with no Bot to show yet. */
function NukoNoBots() {
  const gt = useGT();
  return (
    <View className="px-5 py-3">
      <Text className="text-sm text-foreground-muted">
        {gt`Your Bots show up here, with what each one needs from you.`}
      </Text>
    </View>
  );
}

/** The filters only show when there is something for them to filter. */
export function nukoShowsThreadFilters(input: {
  readonly hasBots: boolean;
  readonly threadRows: number;
  readonly filtered: boolean;
}): boolean {
  return !input.hasBots || input.threadRows > 0 || input.filtered;
}

/**
 * Nuko's changes to upstream's home list, applied to the elements upstream builds so its file
 * keeps its own code: the Bots lead, the threads get a heading with the filters under it, and a
 * home with Bots is not called empty for having no threads.
 */
export function nukoHome(
  homeBots: HomeBots,
  threadRows: ReadonlyArray<unknown>,
  searching: boolean,
  filters: {
    readonly selectedEnvironmentId: string | null;
    readonly selectedProjectKey: string | null;
  },
  /** Bots first's switch; null in the Classic layout. A search lists both, as Classic does. */
  homeMode: NukoHomeModeState | null = null,
) {
  const hasBots = homeBots.rows.length > 0;
  const filtered = filters.selectedEnvironmentId !== null || filters.selectedProjectKey !== null;
  const mode = searching ? null : (homeMode?.mode ?? null);
  return {
    /** The rows under the header: none on the Bots side, whose Bots live in the header. */
    items<Item>(items: ReadonlyArray<Item>): ReadonlyArray<Item> {
      return mode === "bots" ? (NO_ITEMS as ReadonlyArray<Item>) : items;
    },
    /** The thread list's footer, which the Bots side does not show. */
    footer(footer: ReactElement | null): ReactElement | null {
      return mode === "bots" ? null : footer;
    },
    header(header: ReactElement): ReactElement {
      if (mode !== null && homeMode !== null && isValidElement<{ children?: ReactNode }>(header)) {
        const parts = Children.toArray(header.props.children);
        const isType = (part: ReactNode, type: unknown) =>
          isValidElement(part) && part.type === type;
        const bots = parts.find((part) => isType(part, HomeBotSection));
        const threadFilters = parts.find((part) => isType(part, ThreadListFilters));
        const rest = parts.filter((part) => part !== bots && part !== threadFilters);
        const pane =
          isValidElement<{ pane?: Pane }>(bots) && bots.props.pane !== undefined
            ? bots.props.pane
            : "screen";
        const needsYou = homeBots.rows.reduce((sum, row) => sum + row.status.needsYou, 0);
        return (
          <Fragment>
            {rest}
            <NukoHomeModeSwitch state={homeMode} needsYou={needsYou} pane={pane} />
            {mode === "bots" ? bots : threadFilters}
            {mode === "bots" && !hasBots ? <NukoNoBots /> : null}
          </Fragment>
        );
      }
      if (!hasBots || !isValidElement<{ children?: ReactNode }>(header)) return header;
      const parts = Children.toArray(header.props.children);
      const isType = (part: ReactNode, type: unknown) => isValidElement(part) && part.type === type;
      const bots = parts.find((part) => isType(part, HomeBotSection));
      const threadFilters = parts.find((part) => isType(part, ThreadListFilters));
      const rest = parts.filter((part) => part !== bots && part !== threadFilters);
      const pane =
        isValidElement<{ pane?: Pane }>(bots) && bots.props.pane !== undefined
          ? bots.props.pane
          : "screen";
      const showsFilters = nukoShowsThreadFilters({
        hasBots,
        threadRows: threadRows.length,
        filtered,
      });
      return (
        <Fragment>
          {rest}
          {bots}
          {searching ? null : <NukoThreadsHeading pane={pane} />}
          {showsFilters ? threadFilters : null}
        </Fragment>
      );
    },
    empty(empty: ReactElement): ReactElement | null {
      if (mode === "bots") return null;
      if (mode === "threads") return empty;
      return hasBots && !searching && !filtered ? <NukoNoThreads /> : empty;
    },
  };
}
