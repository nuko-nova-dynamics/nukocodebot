import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScheduledTaskId, ScopedThreadRef } from "@t3tools/contracts";

type Item = DeskItem<EnvironmentThreadShell>;

export type AskWay =
  | { readonly kind: "answer" }
  | { readonly kind: "chat" }
  | { readonly kind: "step" }
  | { readonly kind: "thread"; readonly thread: ScopedThreadRef }
  | { readonly kind: "page"; readonly routineId: ScheduledTaskId | null };

const BOT_PAGE: AskWay = { kind: "page", routineId: null };
const OWN_CONTROLS: AskWay = { kind: "chat" };

export function askWay(item: Item): AskWay {
  const { worker } = item;
  const thread =
    item.approval?.thread ??
    item.work?.thread ??
    (worker === null ? null : scopeThreadRef(worker.environmentId, worker.id));
  const place = (own: AskWay): AskWay => (thread === null ? own : { kind: "thread", thread });
  switch (item.kind) {
    case "approval":
      return thread === null ? OWN_CONTROLS : { kind: "answer" };
    case "question":
      return item.questionId === undefined ? place(OWN_CONTROLS) : { kind: "answer" };
    case "proposal":
      return item.proposalId === undefined ? BOT_PAGE : { kind: "answer" };
    case "routine":
      return { kind: "page", routineId: item.routine?.id ?? null };
    case "tools":
      return BOT_PAGE;
    case "action":
      return place({ kind: "step" });
    case "guest":
    case "message":
      return place(OWN_CONTROLS);
    case "work":
      return place(BOT_PAGE);
  }
}
