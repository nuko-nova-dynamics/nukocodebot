import { useEffect, useEffectEvent, useRef, useState } from "react";

interface History {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadEarlier: () => void;
  readonly gaps?: ReadonlyArray<{ readonly seamItemId: string; readonly ordinal: number }>;
  readonly onLoadGap?: (seamItemId: string) => Promise<unknown>;
}

/**
 * Loads history until a running Bot turn is whole, so its steps and the message that started it
 * are all here: while its start is paged out (the gap nearest the live end first, else before the
 * oldest row), and while a gap sits between its loaded start and the live end.
 */
export function useNukoLoadTurnStart(
  turn: { readonly unloaded: boolean; readonly startOrdinal: number | undefined } | null,
  history: History | undefined,
) {
  // A finished gap load bumps the round, so the next load can follow it.
  const [round, setRound] = useState(0);
  const gapLoading = useRef(false);
  const gap =
    turn === null || !history?.onLoadGap
      ? undefined
      : history.gaps?.reduce<NonNullable<History["gaps"]>[number] | undefined>(
          (latest, candidate) =>
            (turn.unloaded ||
              (turn.startOrdinal !== undefined && candidate.ordinal > turn.startOrdinal)) &&
            (latest === undefined || candidate.ordinal > latest.ordinal)
              ? candidate
              : latest,
          undefined,
        );
  const target =
    turn === null || history === undefined
      ? null
      : gap !== undefined
        ? `gap:${gap.seamItemId}`
        : turn.unloaded && history.hasMoreHistory
          ? "earlier"
          : null;
  const trigger =
    target !== null && history !== undefined && !history.loading && history.error === null
      ? `${target}:${round}`
      : null;
  const load = useEffectEvent(() => {
    if (history === undefined) return;
    if (gap === undefined || history.onLoadGap === undefined) {
      history.onLoadEarlier();
      return;
    }
    if (gapLoading.current) return;
    gapLoading.current = true;
    void history.onLoadGap(gap.seamItemId).finally(() => {
      gapLoading.current = false;
      setRound((value) => value + 1);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for the next history page, outside React, until the turn's start arrives
  useEffect(() => {
    if (trigger !== null) load();
  }, [trigger]);
}
