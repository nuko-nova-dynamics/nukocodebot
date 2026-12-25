import { useAtomValue } from "@effect/atom-react";
import { routineAwayPauseWelcomeBack } from "@t3tools/client-runtime/nuko/routines";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RoutineResolveAwayPauseInput } from "@t3tools/contracts/nuko/routines";
import * as Haptics from "expo-haptics";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Notice } from "../../../components/ui/Notice";
import { useEnvironmentQuery } from "../../../state/query";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { cn } from "../../../lib/cn";
import { useAnswerGuard } from "../useAnswerGuard";
import { alertOnFailure } from "./routineFailure";
import { routineEnvironment } from "./routinesState";

type AwayPauseAction = RoutineResolveAwayPauseInput["action"];

/** Resumes, or keeps paused, the routines Nuko paused while the user was away. */
function useResolveAwayPause(environmentId: EnvironmentId) {
  const gt = useGT();
  const resolve = useAtomCommand(routineEnvironment.resolveAwayPause, {
    label: "routine away pause resolve",
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    routineEnvironment.resolveAwayPause.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const run = async (action: AwayPauseAction, botThreadId?: ThreadId) => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
    setBusy(true);
    const result = await resolve({
      environmentId,
      input: { action, ...(botThreadId === undefined ? {} : { botThreadId }) },
    });
    setBusy(false);
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      return true;
    }
    alertOnFailure(
      action === "resume" ? gt`Could not resume routines` : gt`Could not keep routines paused`,
      result,
    );
    return false;
  };
  return { run, busy, canOperate };
}

function AwayPauseActions(props: {
  readonly request: string;
  readonly busy: boolean;
  readonly keepLabel: string;
  readonly onResume: () => Promise<boolean>;
  readonly onKeep: () => Promise<boolean>;
}) {
  const gt = useGT();
  const guard = useAnswerGuard(props.request);
  return (
    <View className={cn("flex-row flex-wrap gap-2", guard.dimmed)}>
      <Button
        size="compact"
        icon="play.fill"
        label={gt`Resume routines`}
        disabled={props.busy}
        accessibilityHint={guard.hint}
        onPress={() => guard.press(props.onResume)}
      />
      <Button
        size="compact"
        tone="secondary"
        label={props.keepLabel}
        disabled={props.busy}
        accessibilityHint={guard.hint}
        onPress={() => guard.press(props.onKeep)}
      />
    </View>
  );
}

/**
 * The welcome-back line in a Bot's chat after Nuko paused recurring routines while the user was
 * away: one tap resumes them all, or keeps them paused.
 */
export function NukoAwayPauseNotice(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const live = useEnvironmentQuery(
    routineEnvironment.live({ environmentId: props.environmentId, input: {} }),
  );
  const { run, busy, canOperate } = useResolveAwayPause(props.environmentId);
  const awayPause = routineAwayPauseWelcomeBack(live.data);
  if (awayPause === null) return null;
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice
        message={gt`I paused your routines while you were away to avoid wasted spend. Want me to start them back up?`}
        icon="pause"
        floating
      />
      <Text textRole="footnote" className="px-1 text-foreground-muted">
        {awayPause.pausedCount === 1 ? (
          <T>1 routine paused while away · urgent alerts stayed on.</T>
        ) : (
          <T>
            <Var>{awayPause.pausedCount}</Var> routines paused while away · urgent alerts stayed on.
          </T>
        )}
      </Text>
      {canOperate ? (
        <AwayPauseActions
          request={`away-pause:${props.environmentId}`}
          busy={busy}
          keepLabel={gt`Keep them paused`}
          onResume={() => run("resume")}
          onKeep={() => run("keep_paused")}
        />
      ) : null}
    </View>
  );
}

/** The top of a Bot's Routines when some of its routines were paused while the user was away. */
export function AwayPausedRoutinesCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly pausedCount: number;
}) {
  const gt = useGT();
  const { run, busy, canOperate } = useResolveAwayPause(props.environmentId);
  return (
    <View accessibilityRole="summary" className="mx-4 my-3 gap-2 rounded-lg bg-subtle px-3 py-2">
      <View className="gap-0.5">
        <Text textRole="footnote" className="font-t3-medium text-warning-foreground">
          <T>Routines paused while you were away</T>
        </Text>
        <Text textRole="footnote" className="text-foreground">
          {props.pausedCount === 1 ? (
            <T>1 routine was paused to avoid wasted spend.</T>
          ) : (
            <T>
              <Var>{props.pausedCount}</Var> routines were paused to avoid wasted spend.
            </T>
          )}
        </Text>
      </View>
      {canOperate ? (
        <AwayPauseActions
          request={`away-pause:${props.environmentId}:${props.botThreadId}`}
          busy={busy}
          keepLabel={gt`Keep paused`}
          onResume={() => run("resume", props.botThreadId)}
          onKeep={() => run("keep_paused", props.botThreadId)}
        />
      ) : null}
    </View>
  );
}
