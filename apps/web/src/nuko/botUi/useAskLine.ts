import { type DeskItem, deskPendingQuestion } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";

import { useStatement } from "~/nuko/desk/DeskCard";
import { useDeskQuestionRequests } from "~/nuko/desk/DeskQuestion";

export function useAskLine(item: DeskItem<EnvironmentThreadShell>): string {
  const gt = useGT();
  const statement = useStatement(item);
  const title = item.worker?.title;
  const pending = deskPendingQuestion(useDeskQuestionRequests(item)?.inputs ?? [], 0);
  const asked = pending?.request.questions[pending.index]?.question;
  if (item.answerFailed === true || item.question !== undefined) return statement;
  if (asked !== undefined) return asked;
  if (item.kind === "proposal") return gt`May I change my instructions?`;
  if (item.kind === "routine") return gt`Approve routine: ${{ title: item.routine?.title ?? "" }}`;
  if (item.kind === "work") return gt`Needs your input: ${{ title: item.work?.title ?? "" }}`;
  if (item.kind === "action" && item.waitingOn !== undefined)
    return gt`Your step: ${{ task: item.waitingOn }}`;
  if (title === undefined) return statement;
  if (item.kind === "approval") return gt`Approve: ${{ title }}`;
  if (item.kind === "action") return gt`Your step: ${{ task: title }}`;
  if (item.kind === "guest") return gt`Guest message: ${{ title }}`;
  if (item.kind === "question") return gt`Question about: ${{ title }}`;
  return statement;
}
