import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createNukoDesktopPresenceReporter } from "@t3tools/client-runtime/nuko/bot-chat";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { use, useEffect, useRef } from "react";

import { HiddenThreadContext } from "~/components/chat/backgroundThread";
import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import {
  getDocumentActivity,
  subscribeDocumentActivity,
  subscribeDocumentReturn,
} from "~/lib/documentActivity";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { botChatEnvironment } from "./state";

const IDLE_TIMEOUT_MS = 60_000;
const HEARTBEAT_MS = 40_000;
// Exclude "scroll": programmatic live-follow scrollTop updates fire "scroll" without user input.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

const reportPresence = createNukoDesktopPresenceReporter({
  command: botChatEnvironment.setDesktopPresence,
  client: isElectron ? "desktop" : "web",
});

// Exclude data-base-ui-inert: Base UI sets it for non-modal popovers that leave the chat readable,
// whereas modal sheets/dialogs set aria-hidden="true".
const COVERED_SELECTOR = "[inert], [aria-hidden='true'], [data-chat-column-maximized-away='true']";
const COVERED_ATTRIBUTES = ["inert", "aria-hidden", "data-chat-column-maximized-away"];

function isCoveredInDom(marker: HTMLElement | null): boolean {
  return marker?.closest(COVERED_SELECTOR) != null;
}

/**
 * Reports active desktop/web viewing of a Bot's chat while the chat is uncovered, visible, focused,
 * and recently interacted with; clears immediately on blur, hide, cover, idle timeout, or Bot switch,
 * and re-registers immediately when a replacement WebSocket session connects.
 */
export function NukoDesktopPresence(props: { readonly threadRef: ScopedThreadRef }) {
  const registry = use(RegistryContext);
  const hiddenThread = use(HiddenThreadContext);
  const markerRef = useRef<HTMLSpanElement>(null);
  const view = useOwnerWindow();
  const { environmentId, threadId } = props.threadRef;
  const canReport = useAtomValue(
    botChatEnvironment.setDesktopPresence.permissionAtom(environmentId),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks browser focus, DOM cover/inert state, WS reconnects, and user idle timers outside React
  useEffect(() => {
    if (!canReport || hiddenThread) return;
    const marker = markerRef.current;
    let activeReported = false;
    let lastSentAt = 0;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const isVisibleAndFocused = () => {
      const activity = getDocumentActivity(view);
      return activity.visible && activity.focused && !isCoveredInDom(marker);
    };

    const clearTimers = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const sendInactive = () => {
      clearTimers();
      if (!activeReported) return;
      activeReported = false;
      lastSentAt = 0;
      reportPresence(registry, { environmentId, threadId: null });
    };

    const scheduleIdle = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(sendInactive, IDLE_TIMEOUT_MS);
    };

    const refreshPresence = () => {
      lastSentAt = Date.now();
      reportPresence(registry, { environmentId, threadId });
    };

    const sendActive = () => {
      const now = Date.now();
      if (activeReported && now - lastSentAt < 2_000) {
        scheduleIdle();
        return;
      }
      activeReported = true;
      refreshPresence();
      scheduleIdle();
      if (heartbeatTimer === null) {
        heartbeatTimer = setInterval(() => {
          if (!isVisibleAndFocused()) {
            sendInactive();
            return;
          }
          // Refresh the server TTL without resetting the local user-inactivity timer.
          refreshPresence();
        }, HEARTBEAT_MS);
      }
    };

    const syncActivity = () => {
      if (isVisibleAndFocused()) {
        sendActive();
      } else {
        sendInactive();
      }
    };

    const onUserInput = () => {
      if (!isVisibleAndFocused()) return;
      if (!activeReported) {
        sendActive();
      } else {
        scheduleIdle();
      }
    };

    // Watch ancestor attributes so modal sheets, dialogs, and maximized right panels clear immediately.
    const observer = new MutationObserver(syncActivity);
    for (let el = marker?.parentElement ?? null; el !== null; el = el.parentElement) {
      observer.observe(el, {
        attributes: true,
        attributeFilter: COVERED_ATTRIBUTES,
      });
    }

    // Re-register active presence immediately when a replacement WS session connects.
    const sessionGenAtom = environmentCatalog.sessionGenerationAtom(environmentId);
    const unmountSessionGen = registry.mount(sessionGenAtom);
    const stopSessionGen = registry.subscribe(sessionGenAtom, () => {
      if (!activeReported) return;
      if (!isVisibleAndFocused()) {
        sendInactive();
        return;
      }
      refreshPresence();
    });

    syncActivity();
    const stopActivity = subscribeDocumentActivity(syncActivity, view);
    const stopReturn = subscribeDocumentReturn(syncActivity, view);
    for (const eventName of ACTIVITY_EVENTS) {
      view.addEventListener(eventName, onUserInput, { capture: true, passive: true });
    }
    return () => {
      observer.disconnect();
      stopSessionGen();
      unmountSessionGen();
      stopActivity();
      stopReturn();
      for (const eventName of ACTIVITY_EVENTS) {
        view.removeEventListener(eventName, onUserInput, { capture: true });
      }
      sendInactive();
    };
  }, [registry, environmentId, threadId, canReport, hiddenThread, view]);

  return <span ref={markerRef} hidden />;
}
