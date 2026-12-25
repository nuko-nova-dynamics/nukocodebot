import { useAtomValue } from "@effect/atom-react";
import { routineAwayPauseWelcomeBack } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages, Var } from "gt-react";
import { PauseCircleIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { routineEnvironment } from "./state";

const EMPTY_BANNERS: ReadonlyArray<ComposerBannerStackItem> = [];
const FALSE_PERMISSION_ATOM = Atom.make(false);

/**
 * Welcome-back composer banner shown in Bot chats when Nuko paused recurring routines while
 * the user was away and the user has just returned.
 */
export function useNukoAwayPauseBanner(
  environmentId: EnvironmentId,
  enabled: boolean,
): ReadonlyArray<ComposerBannerStackItem> {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    enabled ? routineEnvironment.live({ environmentId, input: {} }) : null,
    m,
  );
  const awayPause = enabled ? routineAwayPauseWelcomeBack(query.data) : null;
  const resolveAwayPause = useAtomCommand(routineEnvironment.resolveAwayPause, {
    label: "routine away pause resolve",
  });
  const canOperate = useAtomValue(
    enabled && awayPause !== null
      ? routineEnvironment.resolveAwayPause.permissionAtom(environmentId)
      : FALSE_PERMISSION_ATOM,
  );
  const [busy, setBusy] = useState(false);

  if (!enabled || awayPause === null) return EMPTY_BANNERS;

  const handleAction = async (action: "resume" | "keep_paused") => {
    setBusy(true);
    await resolveAwayPause({ environmentId, input: { action } });
    setBusy(false);
  };

  return [
    {
      id: "nuko-away-pause-welcome-back",
      variant: "warning",
      icon: <PauseCircleIcon />,
      title: gt`I paused your routines while you were away to avoid wasted spend. Want me to start them back up?`,
      children: (
        <div className="px-3 pb-2 text-2xs text-muted-foreground">
          {awayPause.pausedCount === 1 ? (
            <T>1 routine paused while away · urgent alerts stayed on.</T>
          ) : (
            <T>
              <Var>{awayPause.pausedCount}</Var> routines paused while away · urgent alerts stayed
              on.
            </T>
          )}
        </div>
      ),
      ...(canOperate
        ? {
            actions: (
              <div className="flex items-center gap-1.5" data-nuko-request="away-pause">
                <Button
                  size="xs"
                  variant="default"
                  disabled={busy}
                  onClick={() => void handleAction("resume")}
                >
                  <PlayIcon className="size-3" />
                  <T>Resume routines</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleAction("keep_paused")}
                >
                  <T>Keep them paused</T>
                </Button>
              </div>
            ),
          }
        : {}),
    },
  ];
}
