import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

type Item = DeskItem<EnvironmentThreadShell>;

export const askRequest = (item: Item): string | undefined =>
  item.questionId ??
  item.proposalId ??
  item.approval?.requestId ??
  item.requestId ??
  item.routine?.requestId ??
  item.routine?.id;

export type AskWay =
  | { readonly kind: "answer" }
  | { readonly kind: "chat" }
  | { readonly kind: "step" }
  | { readonly kind: "thread"; readonly thread: ScopedThreadRef }
  | { readonly kind: "page" };

const BOT_PAGE: AskWay = { kind: "page" };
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
      if (item.approval !== undefined || (worker !== null && item.requestId !== undefined))
        return { kind: "answer" };
      return place(OWN_CONTROLS);
    case "question":
      return item.questionId === undefined ? place(OWN_CONTROLS) : { kind: "answer" };
    case "proposal":
      return item.proposalId === undefined ? BOT_PAGE : { kind: "answer" };
    case "routine":
      return item.routine?.id === undefined ? BOT_PAGE : { kind: "answer" };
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
