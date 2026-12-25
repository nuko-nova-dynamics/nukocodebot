import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { useLocation, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isAppModalPage } from "~/components/sidebar/mainAppLocation";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { isInsideKeybindingCapture, registerCommands } from "~/shortcuts/dispatcher";
import { useAllEnvironmentShellsBootstrapped, useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import {
  classifyNavRoute,
  NAV_HOME,
  type NavMode,
  navModeForShortcut,
  type NavTarget,
  type NavTargetChecks,
  navTargetOfRoute,
  navTargetOpens,
  navTargetThread,
  parseNavTarget,
} from "./navModel.logic";
import { navigateToNavTarget } from "./navReturn";
import { enterNavRoute, forgetNavRoute, readNavMode, showNavMode } from "./useNavMode";

const keyOfIds = (ids: { readonly environmentId: string; readonly threadId: string }) =>
  `${ids.environmentId}:${ids.threadId}`;

const shellKey = (shell: EnvironmentThreadShell) =>
  keyOfIds({ environmentId: shell.environmentId, threadId: shell.id });

/**
 * A thread Threads mode can open: not a Bot, not one of a Bot's workers (those live on the Bot's
 * page), not archived.
 */
function threadsModeCandidates(
  shells: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  const groups = groupBots(shells);
  return shells.filter(
    (shell) =>
      shell.archivedAt === null &&
      !groups.botAndWorkerKeys.has(scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id))),
  );
}

/**
 * Picks a mode: each returns to the page it was on once that page's own store still holds it,
 * else Bot home or the newest thread. With no thread to open, Threads shows its list and the page
 * stays. A thread opened from Bots leads back to where Bots was.
 */
export function useSwitchNavMode(): (mode: NavMode) => void {
  const navigate = useNavigate();
  const shells = useQuietThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const connected = new Set<string>(useConnectedEnvironmentIds());
  return (mode) => {
    const { mode: shown, last } = readNavMode();
    const byKey = new Map(shells.map((shell) => [shellKey(shell), shell] as const));
    const checks: NavTargetChecks = {
      shell: (ids) => byKey.get(keyOfIds(ids)),
      draftLive: (draftId) =>
        useComposerDraftStore.getState().getDraftSession(draftId as DraftId) !== null,
      connected: (environmentId) => connected.has(environmentId),
    };
    // Shells still loading cannot rule a thread out; a discarded draft is gone either way.
    const forget = (target: NavTarget) => bootstrapped || target.kind === "draft";
    if (mode === "bots") {
      const remembered = last.bots;
      const opens =
        remembered !== null &&
        navTargetOpens(remembered, checks) &&
        (remembered.kind === "home" || nukoIsBot(byKey.get(keyOfIds(remembered))));
      if (remembered !== null && !opens && forget(remembered)) forgetNavRoute("bots");
      showNavMode("bots");
      navigateToNavTarget(navigate, opens ? remembered : NAV_HOME);
      return;
    }
    const remembered = last.threads;
    const opens = remembered !== null && navTargetOpens(remembered, checks);
    if (remembered !== null && !opens && forget(remembered)) forgetNavRoute("threads");
    const newest = threadsModeCandidates(shells).toSorted((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    )[0];
    const target: NavTarget | null = opens
      ? remembered
      : newest === undefined
        ? null
        : { kind: "thread", environmentId: newest.environmentId, threadId: newest.id };
    showNavMode("threads");
    if (target === null) return;
    navigateToNavTarget(
      navigate,
      target,
      shown === "bots" ? { nukoReturnTo: last.bots ?? NAV_HOME } : undefined,
    );
  };
}

const OPEN_MODAL = [
  '[aria-modal="true"]',
  ':is([data-slot$="dialog-popup"], [data-slot="sheet-popup"], [data-slot="sidebar"][data-mobile="true"])[data-open]',
].join(", ");

/** A key that something else owns: a dialog, the palette, a shortcut being recorded. */
function shortcutBlocked(event: KeyboardEvent, pathname: string): boolean {
  if (event.repeat || event.isComposing) return true;
  if (isCommandPaletteOpen() || isModelPickerOpen() || isAppModalPage(pathname)) return true;
  if (isInsideKeybindingCapture(event.target)) return true;
  const inDialog =
    event.target instanceof Element &&
    event.target.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]') !== null;
  return inDialog || document.querySelector(OPEN_MODAL) !== null;
}

/**
 * Keeps the mode on the page: Bot home and Bot chats are Bots, other threads and drafts are
 * Threads, and each mode remembers its last page as the router names it. Also answers ⌘1 and ⌘2.
 * Renders nothing.
 */
export function NavModeTracker() {
  const router = useRouter();
  const pathname = useLocation({ select: (location) => location.pathname });
  const params = useParams({ strict: false });
  const target = navTargetOfRoute(pathname, params);
  const shells = useQuietThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const switchMode = useEffectEvent(useSwitchNavMode());
  const ids = navTargetThread(target);
  const shell =
    ids === null ? undefined : shells.find((candidate) => shellKey(candidate) === keyOfIds(ids));
  // A thread whose shell has not loaded yet waits, so a Bot's chat is never taken for a thread.
  // Once every machine sent its shells, a thread with none is not a Bot.
  const known = ids === null || shell !== undefined || bootstrapped;
  const mode = known ? classifyNavRoute(pathname, target, () => nukoIsBot(shell)) : null;
  const targetKey = target === null ? null : JSON.stringify(target);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the page in the layout's mode store, outside React, after navigation
  useEffect(() => {
    if (mode === null) return;
    const entered = targetKey === null ? null : parseNavTarget(JSON.parse(targetKey));
    if (mode === "threads") {
      enterNavRoute("threads", entered);
      return;
    }
    if (entered?.kind === "home" || entered?.kind === "thread") enterNavRoute("bots", entered);
    else showNavMode("bots");
  }, [mode, targetKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for ⌘1 and ⌘2 on the window, outside React
  useEffect(() => {
    const isMac = isMacPlatform(navigator.platform);
    // The bubble phase: a focused field or menu that uses the key has had it first, and this runs
    // ahead of the thread list's own ⌘1 and ⌘2 jumps, which skip a key already taken.
    return registerCommands(
      {},
      {
        when: (event) => !shortcutBlocked(event, router.state.location.pathname),
        onKeyDown: (event) => {
          const next = navModeForShortcut(event, isMac);
          if (next === null) return false;
          event.preventDefault();
          event.stopPropagation();
          if (readNavMode().mode !== next) switchMode(next);
          return true;
        },
      },
    );
  }, [router]);
  return null;
}
