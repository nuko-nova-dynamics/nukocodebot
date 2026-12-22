import type { NukoDraftEdit } from "@t3tools/shared/nuko/draftCard";
import { useSyncExternalStore } from "react";

import type { NukoDraftCardFile } from "./NukoDraftMailFields";

export interface DraftWork {
  readonly edit: NukoDraftEdit | null;
  readonly files: ReadonlyArray<NukoDraftCardFile> | null;
  readonly reply: string;
}

const UNTOUCHED: DraftWork = { edit: null, files: null, reply: "" };
const work = new Map<string, DraftWork>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const getDraftWork = (questionId: string): DraftWork => work.get(questionId) ?? UNTOUCHED;

export function changeDraftWork(
  questionId: string,
  change: (current: DraftWork) => Partial<DraftWork>,
): void {
  const current = getDraftWork(questionId);
  work.set(questionId, { ...current, ...change(current) });
  notify();
}

export function clearDraftWork(questionId: string): void {
  if (work.delete(questionId)) notify();
}

export const useDraftWork = (questionId: string): DraftWork =>
  useSyncExternalStore(subscribe, () => getDraftWork(questionId));
