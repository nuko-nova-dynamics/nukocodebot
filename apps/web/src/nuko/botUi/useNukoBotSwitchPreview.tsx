import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { nukoBotToolsSwitchLine } from "@t3tools/client-runtime/nuko/bot-tools";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftRightIcon } from "lucide-react";
import { useEffect } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { formatEnvironmentQueryError } from "~/state/query";
import {
  type NukoPendingSwitch,
  type NukoPendingSwitches,
  nukoAnswerSwitch,
  nukoDropSwitch,
  nukoHoldSwitch,
  nukoSwitchCheck,
} from "./botSwitch.logic";
import { botChatEnvironment } from "./state";

const heldAtom = Atom.make<NukoPendingSwitches>(new Map()).pipe(Atom.keepAlive);
let lastPickId = 0;

/**
 * Holds a Bot's switch until its tools are checked on that instance. Each pick asks the server on
 * its own, so a cached or earlier answer never speaks for it.
 */
export function nukoHoldBotSwitch(
  threadRef: ScopedThreadRef,
  pick: Pick<NukoPendingSwitch, "instanceId" | "provider" | "apply">,
): void {
  const threadKey = scopedThreadKey(threadRef);
  const id = ++lastPickId;
  appAtomRegistry.set(
    heldAtom,
    nukoHoldSwitch(appAtomRegistry.get(heldAtom), { ...pick, threadKey, id, answer: null }),
  );
  void runAtomCommand(
    appAtomRegistry,
    botChatEnvironment.inspectToolsOnce,
    {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, providerInstanceId: pick.instanceId },
    },
    { reportFailure: false },
  ).then((result) =>
    appAtomRegistry.set(
      heldAtom,
      nukoAnswerSwitch(
        appAtomRegistry.get(heldAtom),
        threadKey,
        id,
        result._tag === "Success"
          ? { _tag: "checked", inspection: result.value }
          : { _tag: "failed", cause: result.cause },
      ),
    ),
  );
}

/** Drops the switch held for this thread, if any. */
export function nukoDropBotSwitch(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(
    heldAtom,
    nukoDropSwitch(appAtomRegistry.get(heldAtom), scopedThreadKey(threadRef)),
  );
}

const consume = (pending: NukoPendingSwitch) =>
  appAtomRegistry.set(
    heldAtom,
    nukoDropSwitch(appAtomRegistry.get(heldAtom), pending.threadKey, pending),
  );

/** The banner's id, which stays visible while a question holds the composer. */
export const NUKO_SWITCH_PREVIEW_BANNER_ID = "nuko-switch-tools";

const EMPTY: ReadonlyArray<ComposerBannerStackItem> = [];

/**
 * The line a Bot's composer shows after a model pick on another provider: what happens to its
 * tools there. When every tool is ready the switch applies with no extra step; otherwise the line
 * waits for Switch or Cancel.
 */
export function useNukoBotSwitchPreview(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<ComposerBannerStackItem> {
  const gt = useGT();
  const messages = useMessages();
  const held = useAtomValue(heldAtom);
  const pending = threadRef === null ? null : (held.get(scopedThreadKey(threadRef)) ?? null);
  const checked = pending === null ? null : nukoSwitchCheck(pending);
  const error =
    pending?.answer?._tag === "failed"
      ? formatEnvironmentQueryError(pending.answer.cause, messages)
      : null;
  const line =
    pending === null || checked === null
      ? null
      : nukoBotToolsSwitchLine(checked.checks, pending.provider, messages);
  // An older server checks the Bot's own provider instead, which says nothing about this one.
  const nothingToAsk =
    pending?.answer?._tag === "checked" && (checked === null || line === null || line.allReady);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's check arrives after the pick; with every tool ready the pick applies without asking
  useEffect(() => {
    if (!nothingToAsk || pending === null) return;
    consume(pending);
    pending.apply();
  }, [nothingToAsk, pending]);
  if (pending === null || nothingToAsk) return EMPTY;
  const switchNow = () => {
    consume(pending);
    pending.apply();
  };
  const cancel = (
    <Button size="xs" variant="ghost" onClick={() => consume(pending)}>
      {gt("Cancel")}
    </Button>
  );
  if (line === null)
    return [
      {
        id: NUKO_SWITCH_PREVIEW_BANNER_ID,
        variant: error === null ? "info" : "warning",
        icon: <ArrowLeftRightIcon />,
        title:
          error === null
            ? gt("Checking this Bot's tools on {provider}…", { provider: pending.provider })
            : gt("Couldn't check this Bot's tools on {provider}: {error}", {
                provider: pending.provider,
                error,
              }),
        actions: (
          <>
            {error === null ? null : (
              <Button size="xs" variant="ghost" onClick={switchNow}>
                {gt("Switch", { $context: "verb, change a Bot's provider" })}
              </Button>
            )}
            {cancel}
          </>
        ),
      },
    ];
  return [
    {
      id: NUKO_SWITCH_PREVIEW_BANNER_ID,
      variant: "warning",
      icon: <ArrowLeftRightIcon />,
      title: line.text,
      actions: (
        <>
          <Button size="xs" variant="ghost" onClick={switchNow}>
            {gt("Switch", { $context: "verb, change a Bot's provider" })}
          </Button>
          {cancel}
        </>
      ),
    },
  ];
}
