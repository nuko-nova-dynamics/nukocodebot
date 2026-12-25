import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export interface ViewAmount {
  readonly sizeVisible: number;
  readonly size: number;
  readonly scrollSize: number;
}

const onScreenOf = (amount: ViewAmount) =>
  amount.sizeVisible > 0 && amount.sizeVisible >= Math.min(amount.size, amount.scrollSize) / 2;

interface FeedState {
  shown: boolean;
  readonly lastOnScreen: Map<string, boolean>;
  readonly listeners: Map<string, () => void>;
}

const feeds = new Map<string, FeedState>();
const MAX_REMEMBERED_ROWS = 200;

function getOrCreateFeed(feed: string): FeedState {
  let state = feeds.get(feed);
  if (state === undefined) {
    state = { shown: false, lastOnScreen: new Map(), listeners: new Map() };
    feeds.set(feed, state);
  }
  return state;
}

export function nukoRowViewAmount(feed: string, rowId: string, amount: ViewAmount): void {
  const state = getOrCreateFeed(feed);
  const next = onScreenOf(amount);
  const had = state.lastOnScreen.has(rowId);
  const prev = state.lastOnScreen.get(rowId);
  if (had && prev === next) return;
  if (had) state.lastOnScreen.delete(rowId);
  state.lastOnScreen.set(rowId, next);
  if (state.lastOnScreen.size > MAX_REMEMBERED_ROWS) {
    state.lastOnScreen.delete(state.lastOnScreen.keys().next().value!);
  }
  state.listeners.get(rowId)?.();
}

let feedCount = 0;
const nextFeedId = () => `feed-${++feedCount}`;

export function useNukoFeed(shown: boolean): string {
  const [feed] = useState(nextFeedId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the feed's rows, which LegendList renders outside this tree's updates, whether the feed shows
  useEffect(() => {
    if (!shown) return;
    const state = getOrCreateFeed(feed);
    state.shown = true;
    for (const listener of state.listeners.values()) listener();
    return () => {
      const current = feeds.get(feed);
      if (current === undefined) return;
      current.shown = false;
      for (const listener of current.listeners.values()) listener();
    };
  }, [feed, shown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up per-feed sighting state when the feed unmounts
  useEffect(
    () => () => {
      feeds.delete(feed);
    },
    [feed],
  );
  return feed;
}

export function useNukoRowOnScreen(feed: string, rowId: string): boolean {
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        const state = getOrCreateFeed(feed);
        state.listeners.set(rowId, onChange);
        return () => {
          const current = feeds.get(feed);
          if (current?.listeners.get(rowId) === onChange) {
            current.listeners.delete(rowId);
          }
        };
      },
      [feed, rowId],
    ),
    () => {
      const state = feeds.get(feed);
      return state !== undefined && state.shown && (state.lastOnScreen.get(rowId) ?? false);
    },
  );
}
