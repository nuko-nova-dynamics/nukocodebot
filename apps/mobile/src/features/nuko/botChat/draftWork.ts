import type { NukoDraftEdit } from "@t3tools/shared/nuko/draftCard";
import { useSyncExternalStore } from "react";

import type { NukoDraftCardFile, NukoDraftRecipientField } from "./NukoDraftMailFields";

export interface DraftWork {
  readonly edit: NukoDraftEdit | null;
  readonly files: ReadonlyArray<NukoDraftCardFile> | null;
  readonly recipients: Readonly<Record<NukoDraftRecipientField, string>>;
  readonly reply: string;
  readonly triedReply: { readonly id: string; readonly text: string } | null;
  readonly busy: boolean;
}

const UNTOUCHED: DraftWork = {
  edit: null,
  files: null,
  recipients: { to: "", cc: "", bcc: "" },
  reply: "",
  triedReply: null,
  busy: false,
};
const work = new Map<string, DraftWork>();
let filesAdded = 0;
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

export function nextDraftFileKey(): string {
  filesAdded += 1;
  return `added-${filesAdded}`;
}

export function settleDraftFile(
  questionId: string,
  key: string,
  settled: ReadonlyArray<NukoDraftCardFile>,
): boolean {
  const files = getDraftWork(questionId).files;
  if (files === null || !files.some((file) => file.key === key)) return false;
  changeDraftWork(questionId, () => ({
    files: files.flatMap((file) => (file.key === key ? settled : [file])),
  }));
  return true;
}
