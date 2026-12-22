import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { part, plural, useGT } from "gt-react-native";

export function useDecisionStatement(item: DeskItem<EnvironmentThreadShell>): string {
  const gt = useGT();
  const { worker } = item;
  if (item.answerFailed === true) {
    return item.question === undefined
      ? gt`Your answer did not reach it`
      : gt`Answer did not reach it: ${{ question: item.question }}`;
  }
  if (item.question !== undefined) return item.question;
  switch (item.kind) {
    case "routine":
      return gt`Routine "${{ title: item.routine?.title ?? "" }}" waits for your OK`;
    case "tools":
      return gt`${plural({ count: item.toolsCount ?? 1 }, { one: part`A skill or tool needs you`, other: part`${{ count: item.toolsCount ?? 1 }} skills or tools need you` })}`;
    case "work":
      return gt`${{ title: item.work?.title ?? "" }} waits for your input`;
    case "action":
      if (item.waitingOn === undefined)
        return worker === null
          ? gt`Waiting on you to finish a step`
          : gt`${{ title: worker.title }} waits on you to finish a step`;
      return worker === null
        ? gt`Waiting on you: ${{ task: item.waitingOn }}`
        : gt`${{ title: worker.title }} waits on you: ${{ task: item.waitingOn }}`;
    case "proposal":
      return gt`Proposes a change to its instructions`;
    case "approval":
      return worker === null
        ? gt`Needs an approval`
        : gt`${{ title: worker.title }} needs an approval`;
    case "guest":
      return worker === null
        ? gt`Has a guest message`
        : gt`${{ title: worker.title }} has a guest message`;
    case "message":
      return gt`Sent you a message`;
    default:
      return worker === null
        ? gt`Asks you something`
        : gt`${{ title: worker.title }} asks you something`;
  }
}
