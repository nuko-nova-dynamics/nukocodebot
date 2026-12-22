import type { EnvironmentThreadShell } from "../state/models.ts";
import { type DeskItem, deskDecisionKey } from "./desk.ts";

export function nukoHandledApproval(board: {
  readonly needsYou: ReadonlyArray<
    Pick<EnvironmentThreadShell, "title" | "hasPendingApprovals" | "hasPendingUserInput">
  >;
}): string | null {
  const worker = board.needsYou.find(
    (candidate) => candidate.hasPendingApprovals && !candidate.hasPendingUserInput,
  );
  return worker?.title ?? null;
}

export const isDecision = <T>(item: Pick<DeskItem<T>, "kind">) => item.kind !== "message";

export function homeDecisions<T extends EnvironmentThreadShell>(
  queue: ReadonlyArray<DeskItem<T>>,
  skipped: ReadonlyArray<string>,
): ReadonlyArray<DeskItem<T>> {
  const place = (item: DeskItem<T>) => skipped.indexOf(deskDecisionKey(item));
  const holdsUpWork = (item: DeskItem<T>) => Number(item.worker === null);
  return queue
    .filter(isDecision)
    .sort((left, right) => place(left) - place(right) || holdsUpWork(left) - holdsUpWork(right));
}

const RECOMMENDED = /\s*[([]recommended[)\]]\s*$/i;

export function nukoOptionLabel(label: string): {
  readonly text: string;
  readonly recommended: boolean;
} {
  const text = label.replace(RECOMMENDED, "");
  return text !== "" && text !== label
    ? { text, recommended: true }
    : { text: label, recommended: false };
}
