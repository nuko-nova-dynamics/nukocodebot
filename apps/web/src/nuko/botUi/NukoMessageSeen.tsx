import { RegistryContext } from "@effect/atom-react";
import {
  createNukoMessageSeenReporter,
  type NukoSeenMessage,
} from "@t3tools/client-runtime/nuko/bot-chat";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { use, useEffect, useRef } from "react";

import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { APP_VERSION } from "~/branding";
import { isElectron } from "~/env";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { nukoBubbleOnScreen, nukoIsSentMessageRow, nukoSeenRatio } from "./sentMessageRows.logic";
import { botChatEnvironment } from "./state";

const report = createNukoMessageSeenReporter({
  command: botChatEnvironment.recordSeen,
  client: isElectron ? "desktop" : "web",
  appVersion: APP_VERSION,
});

const STEPS = [0, 0.5, 1];

const scrollPaneCache = new WeakMap<HTMLElement, HTMLElement | null>();

function scrollPaneOf(element: HTMLElement): HTMLElement | null {
  const parent = element.parentElement;
  if (parent === null) return null;
  const connected = parent.isConnected;
  if (connected && scrollPaneCache.has(parent)) {
    const cached: HTMLElement | null = scrollPaneCache.get(parent) ?? null;
    if (cached === null || (cached.isConnected && cached.contains(parent))) return cached;
  }
  const view = parent.ownerDocument.defaultView ?? window;
  let found: HTMLElement | null = null;
  const visited: HTMLElement[] = [];
  for (
    let current: HTMLElement | null = parent;
    current !== null;
    current = current.parentElement
  ) {
    if (connected && scrollPaneCache.has(current)) {
      const cached: HTMLElement | null = scrollPaneCache.get(current) ?? null;
      if (cached === null || (cached.isConnected && cached.contains(current))) {
        found = cached;
        break;
      }
    }
    visited.push(current);
    const { overflowY } = view.getComputedStyle(current);
    if (overflowY === "auto" || overflowY === "scroll") {
      found = current;
      break;
    }
  }
  if (connected) {
    for (const node of visited) scrollPaneCache.set(node, found);
  }
  return found;
}

interface SeenTarget {
  readonly row: HTMLElement;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly message: NukoSeenMessage;
  onScreen: boolean;
  ratio: number;
}

interface ObserverBucket {
  readonly observer: IntersectionObserver;
  readonly elements: Set<HTMLElement>;
}

interface RootHub {
  readonly view: Window;
  readonly root: HTMLElement | null;
  readonly targets: Map<HTMLElement, SeenTarget>;
  readonly observers: Map<number, ObserverBucket>;
  readonly stopRootResize: () => void;
  readonly stopActivity: () => void;
  rootHeight: number | undefined;
}

interface WindowHubs {
  nullRoot: RootHub | null;
  readonly byRoot: WeakMap<HTMLElement, RootHub>;
}

const hubsByWindow = new WeakMap<Window, WindowHubs>();

function getWindowHubs(view: Window): WindowHubs {
  let entry = hubsByWindow.get(view);
  if (entry === undefined) {
    entry = { nullRoot: null, byRoot: new WeakMap() };
    hubsByWindow.set(view, entry);
  }
  return entry;
}

function unobserveRatio(hub: RootHub, target: SeenTarget): void {
  if (Number.isNaN(target.ratio)) return;
  const bucket = hub.observers.get(target.ratio);
  if (bucket === undefined) return;
  bucket.observer.unobserve(target.row);
  bucket.elements.delete(target.row);
  if (bucket.elements.size === 0) {
    bucket.observer.disconnect();
    hub.observers.delete(target.ratio);
  }
}

function observeTargetRatio(hub: RootHub, target: SeenTarget): void {
  // The halfway threshold depends on both heights, so a resize observes it again.
  const next = nukoSeenRatio(target.row.offsetHeight, hub.rootHeight);
  if (next === target.ratio) return;
  unobserveRatio(hub, target);
  target.ratio = next;
  let bucket = hub.observers.get(next);
  if (bucket === undefined) {
    const threshold = next === 0.5 ? STEPS : [...STEPS, next];
    const observer = new IntersectionObserver(
      (entries) => {
        const latestByTarget = new Map<HTMLElement, IntersectionObserverEntry>();
        for (const entry of entries) {
          latestByTarget.set(entry.target as HTMLElement, entry);
        }
        let activity: ReturnType<typeof getDocumentActivity> | null = null;
        for (const [el, entry] of latestByTarget) {
          const item = hub.targets.get(el);
          if (item === undefined) continue;
          item.onScreen = nukoBubbleOnScreen(entry);
          if (!item.onScreen) continue;
          activity ??= getDocumentActivity(hub.view);
          if (activity.visible && activity.focused) {
            report(item.registry, item.message);
          }
        }
      },
      { root: hub.root, threshold },
    );
    bucket = { observer, elements: new Set() };
    hub.observers.set(next, bucket);
  }
  bucket.elements.add(target.row);
  bucket.observer.observe(target.row);
}

function getOrCreateHub(view: Window, root: HTMLElement | null): RootHub {
  const windowHubs = getWindowHubs(view);
  const existing = root === null ? windowHubs.nullRoot : windowHubs.byRoot.get(root);
  if (existing !== undefined && existing !== null) return existing;

  const targets = new Map<HTMLElement, SeenTarget>();
  const observers = new Map<number, ObserverBucket>();
  const checkActivity = () => {
    const activity = getDocumentActivity(view);
    if (!activity.visible || !activity.focused) return;
    for (const target of targets.values()) {
      if (target.onScreen) report(target.registry, target.message);
    }
  };
  const stopActivity = subscribeDocumentActivity(checkActivity, view);
  const hub: RootHub = {
    view,
    root,
    targets,
    observers,
    stopRootResize: () => {},
    stopActivity,
    rootHeight: root?.clientHeight,
  };
  const stopRootResize =
    root === null
      ? () => {}
      : observeResize(root, () => {
          const nextHeight = root.clientHeight;
          if (nextHeight === hub.rootHeight) return;
          hub.rootHeight = nextHeight;
          for (const target of targets.values()) observeTargetRatio(hub, target);
        });
  const activeHub: RootHub = Object.assign(hub, { stopRootResize });
  if (root === null) windowHubs.nullRoot = activeHub;
  else windowHubs.byRoot.set(root, activeHub);
  return activeHub;
}

function observeSeenRow(
  view: Window,
  row: HTMLElement,
  registry: AtomRegistry.AtomRegistry,
  message: NukoSeenMessage,
): () => void {
  // The chat's own scroll pane, which can be shorter than the window.
  const root = scrollPaneOf(row);
  const hub = getOrCreateHub(view, root);
  const target: SeenTarget = {
    row,
    registry,
    message,
    onScreen: false,
    ratio: Number.NaN,
  };
  hub.targets.set(row, target);
  observeTargetRatio(hub, target);
  const stopRowResize = observeResize(row, () => observeTargetRatio(hub, target));
  return () => {
    unobserveRatio(hub, target);
    stopRowResize();
    hub.targets.delete(row);
    if (hub.targets.size > 0) return;
    for (const bucket of hub.observers.values()) bucket.observer.disconnect();
    hub.observers.clear();
    hub.stopRootResize();
    hub.stopActivity();
    const windowHubs = hubsByWindow.get(view);
    if (windowHubs === undefined) return;
    if (root === null) {
      if (windowHubs.nullRoot === hub) windowHubs.nullRoot = null;
    } else if (windowHubs.byRoot.get(root) === hub) {
      windowHubs.byRoot.delete(root);
    }
  };
}

function SeenWatcher(props: { readonly message: NukoSeenMessage }) {
  const marker = useRef<HTMLSpanElement>(null);
  const registry = use(RegistryContext);
  const view = useOwnerWindow();
  const { environmentId, threadId, itemId } = props.message;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the bubble's on-screen geometry and the window's focus, both outside React
  useEffect(() => {
    const row = marker.current?.parentElement;
    if (!row) return;
    return observeSeenRow(view, row, registry, { environmentId, threadId, itemId });
  }, [registry, environmentId, threadId, itemId, view]);
  return <span ref={marker} hidden />;
}

/**
 * On a Bot's `send_to_user` row: tells the server once when the bubble is on screen while the
 * window is visible and focused. A plain call, so other rows mount nothing.
 */
export function nukoSentMessageSeen(row: TimelineRow) {
  return nukoIsSentMessageRow(row) ? <SentMessageSeen key={row.id} itemId={row.id} /> : null;
}

function SentMessageSeen(props: { readonly itemId: string }) {
  const { threadRef } = use(TimelineRowCtx);
  if (threadRef === null) return null;
  return (
    <SeenWatcher
      message={{
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        itemId: TurnItemId.make(props.itemId),
      }}
    />
  );
}
