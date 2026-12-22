import { useAtomValue } from "@effect/atom-react";
import {
  type DeskItem,
  deskPendingQuestion,
  deskQuestionThread,
} from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";

import { Atom } from "effect/reactivity";

import { environmentThreadDetails } from "../../../state/threads";
import { useDecisionStatement } from "./useDecisionStatement";

const NO_REQUESTS_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile-nuko-no-question-requests"));

export function useAskLine(item: DeskItem<EnvironmentThreadShell>): string {
  const gt = useGT();
  const statement = useDecisionStatement(item);
  const title = item.worker?.title;
  const thread = deskQuestionThread(item);
  const requests = useAtomValue(
    thread === null ? NO_REQUESTS_ATOM : environmentThreadDetails.pendingRequestsAtom(thread),
  );
  const pending = deskPendingQuestion(requests?.userInputs ?? [], 0);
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
