import type { NukoBotDraft } from "@t3tools/contracts";
import {
  nukoChangedDraftFields,
  nukoChangedWords,
  type NukoDraftField,
} from "@t3tools/shared/nuko/draftCard";
import { useEffect, useState } from "react";

const NO_FIELDS: ReadonlySet<NukoDraftField> = new Set();
const seenVersions = new Set<string>();
const ARRIVES_MS = 500;
const MARKED_MS = 5_000;

export function useNewVersion(
  questionId: string,
  before: NukoBotDraft | undefined,
  after: NukoBotDraft,
) {
  const isNew = before !== undefined && !seenVersions.has(questionId);
  const [stage, setStage] = useState<"arriving" | "marked" | "settled">("settled");
  const [started, setStarted] = useState(false);
  if (isNew && !started) {
    setStarted(true);
    setStage("arriving");
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new version rests, then drops its marks, by the clock
  useEffect(() => {
    if (!started) return;
    seenVersions.add(questionId);
    const ready = setTimeout(() => setStage("marked"), ARRIVES_MS);
    const done = setTimeout(() => setStage("settled"), MARKED_MS);
    return () => {
      clearTimeout(ready);
      clearTimeout(done);
    };
  }, [started, questionId]);
  const [shown, setShown] = useState<boolean | null>(null);
  const marking = shown ?? stage !== "settled";
  const differs = before !== undefined && before.body !== after.body;
  return {
    arriving: stage === "arriving",
    differs: before !== undefined && (differs || nukoChangedDraftFields(before, after).size > 0),
    fields: before === undefined ? NO_FIELDS : nukoChangedDraftFields(before, after),
    parts: differs && marking ? nukoChangedWords(before.body, after.body) : null,
    toggle: () => setShown(!marking),
  };
}
