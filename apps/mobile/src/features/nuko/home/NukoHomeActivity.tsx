import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  buildMovingNow,
  deskMovingDoing,
  type DeskMovingRow,
} from "@t3tools/client-runtime/nuko/desk";
import {
  type HomeFailure,
  homeFailures,
  type HomeFinished,
  homeFinished,
} from "@t3tools/client-runtime/nuko/home-brief";
import {
  formatWorkingDurationLabel,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";
import { AuthOrchestrationOperateScope, type EnvironmentId, MessageId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RowPressable } from "../../../components/ui/RowPressable";
import { cn } from "../../../lib/cn";
import { useNowMinuteMs } from "../../../lib/clock";
import { uuidv4 } from "../../../lib/uuid";
import { useEnvironmentScope } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { BotAvatar } from "../../bots/BotAvatar";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";

type Shell = EnvironmentThreadShell;

const SHOWN_FIRST = 4;
const NO_MACHINES: ReadonlyMap<EnvironmentId, string> = new Map();

function Elapsed(props: { readonly environmentId: EnvironmentId; readonly startedAt: string }) {
  const messages = useMessages();
  const startedAt = Date.parse(props.startedAt);
  const shown = useVisibleSecondClock(Number.isFinite(startedAt), (now) =>
    workingDurationShownMs(toServerClock(props.environmentId, now) - startedAt),
  );
  return Number.isFinite(startedAt) ? formatWorkingDurationLabel(shown, messages) : null;
}

function ActivityRow(props: {
  readonly bot: Shell;
  readonly state: "idle" | "working";
  readonly title: string;
  readonly aside: ReactNode;
  readonly onPress: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <RowPressable
      interactionClassName="bg-row-hover"
      accessibilityRole="button"
      onPress={props.onPress}
    >
      <View className="min-h-[52px] flex-row items-start gap-3 px-4 py-3">
        <BotAvatar
          threadId={props.bot.id}
          choice={props.bot.botConfig?.avatar}
          state={props.state}
          size={26}
          live={props.state === "working"}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-base text-foreground" numberOfLines={2}>
            {props.title}
          </Text>
          {props.children}
        </View>
        <Text className="shrink-0 pt-px text-sm text-foreground-muted">{props.aside}</Text>
      </View>
    </RowPressable>
  );
}

function FailureRow(props: {
  readonly row: HomeFailure<Shell>;
  readonly onSelect: (thread: Shell) => void;
}) {
  const gt = useGT();
  const { bot, worker, reason, at, botIsWorking } = props.row;
  const can = useEnvironmentScope(worker.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { label: "try again" });
  const visit = useAtomCommand(threadEnvironment.visit, { label: "clear a failure" });
  const [asking, setAsking] = useState(false);
  const text = gt({ context: "message sent to a worker thread that failed" })`Try again.`;
  const tryAgain = async () => {
    void Haptics.selectionAsync();
    setAsking(true);
    const result = await startTurn({
      environmentId: worker.environmentId,
      input: {
        creationSource: "mobile",
        threadId: worker.id,
        modelSelection: worker.modelSelection,
        message: { messageId: MessageId.make(uuidv4()), role: "user", text, attachments: [] },
        runtimeMode: worker.runtimeMode,
        interactionMode: worker.interactionMode,
        dispatchMode: "start",
      },
    });
    if (result._tag !== "Success") setAsking(false);
  };
  return (
    <View className="pb-2">
      <ActivityRow
        bot={bot}
        state="idle"
        title={worker.title}
        aside={<RelativeTime timestamp={at} />}
        onPress={() => props.onSelect(worker)}
      >
        <Text className="text-sm text-danger-foreground">
          {reason ?? <T>It stopped without saying why.</T>}
        </Text>
      </ActivityRow>
      <View className="flex-row flex-wrap items-center gap-2 ps-[54px] pe-2">
        <Button
          size="compact"
          label={asking ? gt`Trying again` : gt`Try again`}
          loading={asking}
          disabled={!can}
          onPress={() => void tryAgain()}
        />
        <Text className="min-w-0 flex-1 text-sm text-foreground-secondary">
          {botIsWorking
            ? gt({
                context: "beside a failed worker: its Bot is running now",
              })`${{ name: bot.title }} is on it`
            : null}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Clear ${{ title: worker.title }}`}
          className="size-11 items-center justify-center rounded-full active:bg-subtle"
          onPress={() => {
            void Haptics.selectionAsync();
            void visit({
              environmentId: worker.environmentId,
              input: { threadId: worker.id, visitedAt: at },
            });
          }}
        >
          <SymbolView
            name="xmark"
            size={15}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      </View>
    </View>
  );
}

function RunningRow(props: { readonly row: DeskMovingRow<Shell>; readonly onPress: () => void }) {
  const gt = useGT();
  const { row } = props;
  const doing = deskMovingDoing(row);
  return (
    <ActivityRow
      bot={row.bot}
      state="working"
      title={row.title}
      aside={
        row.startedAt === null ? null : (
          <Elapsed environmentId={row.clockEnvironmentId} startedAt={row.startedAt} />
        )
      }
      onPress={props.onPress}
    >
      {doing === null ? null : (
        <Text className="text-sm text-foreground-muted" numberOfLines={1}>
          {doing.kind === "stalled" ? gt`No activity for a while` : doing.text}
        </Text>
      )}
    </ActivityRow>
  );
}

function ActivitySection<Row extends { readonly key: string; readonly bot: Shell }>(props: {
  readonly title: string;
  readonly rows: ReadonlyArray<Row>;
  readonly folds: boolean;
  readonly state: "idle" | "working";
  readonly children: (row: Row) => ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(!props.folds);
  const [all, setAll] = useState(false);
  const { rows } = props;
  if (rows.length === 0) return null;
  const bots = [...new Map(rows.map((row) => [row.bot.id, row.bot] as const)).values()].slice(0, 4);
  const heading = (
    <View className="min-h-[52px] flex-row items-center gap-2 px-4 py-2">
      <Text className="shrink font-t3-bold text-base text-foreground">{props.title}</Text>
      <Text className="text-base text-foreground-muted">{rows.length}</Text>
      <View className="flex-1" />
      {open ? null : (
        <View className="flex-row items-center gap-1.5">
          {bots.map((bot) => (
            <BotAvatar
              key={bot.id}
              threadId={bot.id}
              choice={bot.botConfig?.avatar}
              state={props.state}
              size={24}
              live={props.state === "working"}
            />
          ))}
        </View>
      )}
      {props.folds ? (
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={13}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : null}
    </View>
  );
  return (
    <View className="overflow-hidden rounded-[24px] border border-border bg-card">
      {props.folds ? (
        <RowPressable
          interactionClassName="bg-row-hover"
          accessibilityRole="button"
          accessibilityLabel={`${props.title}, ${rows.length}`}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
        >
          {heading}
        </RowPressable>
      ) : (
        <View accessible accessibilityRole="header">
          {heading}
        </View>
      )}
      {open
        ? (all ? rows : rows.slice(0, SHOWN_FIRST)).map((row) => (
            <View key={row.key}>{props.children(row)}</View>
          ))
        : null}
      {open && rows.length > SHOWN_FIRST ? (
        <View className="px-1 pb-1">
          <Button
            tone="text"
            label={all ? gt`Show fewer` : gt`Show all ${{ count: rows.length }}`}
            onPress={() => setAll(!all)}
          />
        </View>
      ) : null}
    </View>
  );
}

export interface NukoActivity {
  readonly failures: ReadonlyArray<HomeFailure<Shell>>;
  readonly running: ReadonlyArray<DeskMovingRow<Shell>>;
  readonly finished: ReadonlyArray<HomeFinished<Shell>>;
}

export function useNukoActivity(
  groups: BotGroups<Shell>,
  shellByKey: ReadonlyMap<string, Shell>,
): NukoActivity {
  const now = useNowMinuteMs();
  return {
    failures: homeFailures(groups),
    running: buildMovingNow({ groups, shellByKey, machineById: NO_MACHINES }),
    finished: homeFinished(groups, now),
  };
}

export function ActivitySummary(props: { readonly activity: NukoActivity }) {
  const gt = useGT();
  const { failures, running, finished } = props.activity;
  const rest = [
    running.length === 0
      ? null
      : gt({ context: "how many workers run now" })`${{ count: running.length }} running`,
    finished.length === 0
      ? null
      : gt({
          context: "how many workers finished in the last day",
        })`${{ count: finished.length }} finished`,
  ].filter((entry) => entry !== null);
  return (
    <Text className="text-base text-foreground-secondary">
      {failures.length === 0 ? null : (
        <Text className="font-t3-medium text-base text-danger-foreground">
          {gt({
            context: "how many workers failed",
          })`${{ count: failures.length }} went wrong`}
        </Text>
      )}
      {failures.length > 0 && rest.length > 0 ? ", " : null}
      {rest.join(", ")}
    </Text>
  );
}

export function NukoHomeActivity(props: {
  readonly activity: NukoActivity;
  readonly shellByKey: ReadonlyMap<string, Shell>;
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (thread: Shell) => void;
}) {
  const gt = useGT();
  const { shellByKey, onSelect } = props;
  const { failures, running, finished } = props.activity;
  if (failures.length + running.length + finished.length === 0) return null;
  return (
    <View className={cn("gap-2.5 pt-3 pb-4", props.pane === "sidebar" ? "px-1.5" : "px-3")}>
      <ActivitySection title={gt`Went wrong`} rows={failures} folds={false} state="idle">
        {(row) => <FailureRow row={row} onSelect={onSelect} />}
      </ActivitySection>
      <ActivitySection title={gt`Running`} rows={running} folds state="working">
        {(row) => (
          <RunningRow
            row={row}
            onPress={() => onSelect(shellByKey.get(scopedThreadKey(row.thread)) ?? row.bot)}
          />
        )}
      </ActivitySection>
      <ActivitySection
        title={gt({ context: "heading: workers that finished in the last day" })`Finished today`}
        rows={finished}
        folds
        state="idle"
      >
        {(row) => (
          <ActivityRow
            bot={row.bot}
            state="idle"
            title={row.worker.title}
            aside={<RelativeTime timestamp={row.at} />}
            onPress={() =>
              onSelect(
                shellByKey.get(
                  scopedThreadKey(scopeThreadRef(row.worker.environmentId, row.worker.id)),
                ) ?? row.worker,
              )
            }
          />
        )}
      </ActivitySection>
    </View>
  );
}
