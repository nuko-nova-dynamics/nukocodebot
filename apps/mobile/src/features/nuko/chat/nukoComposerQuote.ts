import { useEffect, useSyncExternalStore, type RefObject } from "react";

import type { ComposerEditorHandle } from "../../../native/T3ComposerEditor.types";
import { assistantCitationDraftWithinLimit } from "../../../lib/composerContext";
import {
  captureComposerDraftInsertion,
  insertComposerDraftText,
} from "../../../state/use-composer-drafts";

/** The open thread's composer, while it can take a quote. */
export interface NukoComposerQuoteTarget {
  readonly draftKey: string;
  readonly editorRef: RefObject<ComposerEditorHandle | null>;
}

const targets = new Map<string, NukoComposerQuoteTarget>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * Offers the thread's composer to the Bot chat's Reply. `draftKey` is null while the composer
 * cannot take a quote, under the same conditions as the selection's Cite.
 */
export function useNukoComposerQuote(
  threadKey: string,
  draftKey: string | null,
  editorRef: RefObject<ComposerEditorHandle | null>,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this screen's composer to the feed's message menus, which render outside its props
  useEffect(() => {
    if (draftKey === null) return;
    const target: NukoComposerQuoteTarget = { draftKey, editorRef };
    targets.set(threadKey, target);
    notify();
    return () => {
      if (targets.get(threadKey) !== target) return;
      targets.delete(threadKey);
      notify();
    };
  }, [threadKey, draftKey, editorRef]);
}

export function useNukoComposerQuoteTarget(threadKey: string): NukoComposerQuoteTarget | null {
  return useSyncExternalStore(subscribe, () => targets.get(threadKey) ?? null);
}

/**
 * Inserts at the cursor, as Cite does, and says whether it fit: a draft the quote would make too
 * long to send is left as it was. A `block` quote (Markdown `>` lines) takes lines of its own.
 */
export function nukoInsertQuote(
  target: NukoComposerQuoteTarget,
  quote: { readonly text: string; readonly block: boolean },
): boolean {
  const insertion = captureComposerDraftInsertion(target.draftKey);
  const before = insertion.text[insertion.start - 1];
  const value = quote.block
    ? `${before === undefined || before === "\n" ? "" : "\n"}${quote.text}\n\n`
    : `${before === undefined || /\s/.test(before) ? "" : " "}${quote.text} `;
  const text =
    insertion.text.slice(0, insertion.start) + value + insertion.text.slice(insertion.end);
  if (!assistantCitationDraftWithinLimit(text)) return false;
  insertComposerDraftText(target.draftKey, value, insertion);
  target.editorRef.current?.focus();
  return true;
}
