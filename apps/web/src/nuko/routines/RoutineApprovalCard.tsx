import { useAtomValue } from "@effect/atom-react";
import { routineApprovalCardState } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import { T, useGT, useMessages, Var } from "gt-react";
import { CalendarClockIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useClientSettings } from "~/hooks/useSettings";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { pendingTriggerLabel } from "./routineTrigger.logic";
import { routineEnvironment } from "./state";

/** A Bot's request to run a routine faster than hourly, with Allow and Not now. */
export function RoutineApprovalCard(props: {
  environmentId: EnvironmentId;
  botName: string;
  event: Extract<NukoBotChatEvent, { kind: "routine" }>;
  onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(
    routineEnvironment.live({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const decide = useAtomCommand(routineEnvironment.decide, { label: "routine decide" });
  const canOperate = useAtomValue(routineEnvironment.decide.permissionAtom(props.environmentId));
  const [busy, setBusy] = useState(false);
  if (query.data == null) return null;
  const routine = query.data.routines.find((r) => r.task.id === props.event.routineId);
  const state = routineApprovalCardState(routine, props.event);
  const answer = (approve: boolean) => {
    setBusy(true);
    void decide({
      environmentId: props.environmentId,
      input: {
        id: props.event.routineId,
        approve,
        from: "chat",
        ...(state.kind === "open" && state.change.requestId !== undefined
          ? { requestId: state.change.requestId }
          : {}),
      },
    }).finally(() => setBusy(false));
  };
  const title = state.kind === "open" ? state.change.title : props.event.title;
  return (
    <div
      role="group"
      aria-label={gt`${{ name: props.botName }} asks to run ${{ title }} more often`}
      data-nuko-request={(state.kind === "open" && state.change.requestId) || props.event.routineId}
      className="flex max-w-xl min-w-0 flex-col gap-1.5 rounded-lg border border-border/70 px-3 py-2 text-xs"
    >
      <button
        type="button"
        onClick={props.onOpen}
        className="flex min-w-0 items-center gap-2 rounded-md text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <CalendarClockIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
          <T>
            Run <Var>{title}</Var> more often?
          </T>
        </span>
      </button>
      {state.kind === "open" ? (
        <>
          <p className="text-foreground/90">
            <span className="font-semibold">
              {pendingTriggerLabel(
                state.change.schedule,
                timestampFormat,
                query.data.timeZone,
                m,
                state.change.webhookEveryMs,
              )}
            </span>
            {". "}
            <T>Until you allow it, the routine keeps its current settings.</T>
          </p>
          <div className="flex items-center gap-2 pt-0.5">
            <Button size="xs" disabled={!canOperate || busy} onClick={() => answer(true)}>
              <T context="let a Bot's routine run faster">Allow</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || busy}
              onClick={() => answer(false)}
            >
              <T>Not now</T>
            </Button>
          </div>
        </>
      ) : (
        <p className="text-2xs text-muted-foreground">
          {state.kind === "allowed" ? (
            <T>Allowed. It runs at the new rate now.</T>
          ) : state.kind === "replaced" ? (
            <T>A newer request replaced this one.</T>
          ) : state.kind === "gone" ? (
            <T>This routine no longer exists.</T>
          ) : (
            <T>Not now. It keeps its current settings.</T>
          )}
        </p>
      )}
    </div>
  );
}
