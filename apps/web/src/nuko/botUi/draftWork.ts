import type { NukoDraftEdit } from "@t3tools/shared/nuko/draftCard";
import { useState, useSyncExternalStore } from "react";

import type { NukoDraftCardFile } from "./NukoDraftMailFields";

export interface DraftWork {
  readonly edit: NukoDraftEdit;
  readonly files: ReadonlyArray<NukoDraftCardFile>;
  readonly typed: Readonly<Record<"to" | "cc" | "bcc", string>>;
  readonly replying: boolean;
  readonly replyText: string;
  readonly triedReply: { readonly id: string; readonly text: string } | null;
  readonly replied: boolean;
  readonly busy: boolean;
  readonly error: string | null;
}

const KEPT_MAX = 50;
const kept = new Map<string, DraftWork>();
const listeners = new Set<() => void>();

function forget(key: string) {
  for (const file of kept.get(key)?.files ?? [])
    if (file.previewUrl !== undefined) URL.revokeObjectURL(file.previewUrl);
  kept.delete(key);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useDraftWork(key: string, begin: () => DraftWork) {
  const [untouched] = useState(begin);
  const work = useSyncExternalStore(subscribe, () => kept.get(key) ?? untouched);
  const change = (next: (work: DraftWork) => Partial<DraftWork>) => {
    const current = kept.get(key) ?? untouched;
    kept.delete(key);
    kept.set(key, { ...current, ...next(current) });
    if (kept.size > KEPT_MAX) forget(kept.keys().next().value!);
    for (const listener of listeners) listener();
  };
  return { work, change };
}
