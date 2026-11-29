import { useGT } from "gt-react-native";
import { Children, Fragment, isValidElement, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { HomeBotSection } from "../../bots/HomeBotSection";
import type { HomeBots } from "../../bots/homeBots";
import { ThreadListFilters } from "../../home/ThreadListFilters";
import { ThreadListV2SectionDivider } from "../../threads/thread-list-v2-items";

type Pane = "screen" | "sidebar";

/**
 * Coding threads sit below the Bots on the home, under their own heading: the Bots are the frame,
 * and the machine and project filters apply to the threads only.
 */
function NukoThreadsHeading(props: { readonly pane: Pane }) {
  const gt = useGT();
  return (
    <ThreadListV2SectionDivider
      label={gt("Threads", { $context: "home section of coding threads" })}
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
        {gt("Coding threads you start with the compose button show up here.")}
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
) {
  const hasBots = homeBots.rows.length > 0;
  const filtered = filters.selectedEnvironmentId !== null || filters.selectedProjectKey !== null;
  return {
    header(header: ReactElement): ReactElement {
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
    empty(empty: ReactElement): ReactElement {
      return hasBots && !searching && !filtered ? <NukoNoThreads /> : empty;
    },
  };
}
