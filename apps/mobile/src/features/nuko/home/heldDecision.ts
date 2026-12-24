import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

type Item = NukoNeedsYouItem<EnvironmentThreadShell>;

export interface HeldRequest {
  readonly thread: ScopedThreadRef;
  readonly requestId: RuntimeRequestId;
}

export interface HeldDecision {
  readonly item: Item;
  readonly request: HeldRequest | null;
  readonly id: string;
}

export function heldRequest(
  item: Omit<Item, "kind"> & { readonly kind: string },
): HeldRequest | null {
  if (item.kind !== "approval") return null;
  const waiting = item.worker ?? item.bot;
  const requestId =
    item.approval?.requestId ?? item.requestId ?? waiting.source.pendingRuntimeRequest?.id;
  return requestId === undefined
    ? null
    : {
        thread: item.approval?.thread ?? scopeThreadRef(waiting.environmentId, waiting.id),
        requestId,
      };
}

export function holdDecision(item: Item): HeldDecision {
  const request = heldRequest(item);
  if (request !== null) return { item, request, id: `request:${request.requestId}` };
  return {
    item,
    request: null,
    id: item.questionId === undefined ? `item:${item.key}` : `question:${item.questionId}`,
  };
}

export function heldApproval<Approval extends { readonly requestId: RuntimeRequestId }>(
  held: HeldRequest,
  pending: { readonly approvals: ReadonlyArray<Approval> } | null | undefined,
): Approval | "loading" | "gone" {
  if (pending == null) return "loading";
  return pending.approvals.find((approval) => approval.requestId === held.requestId) ?? "gone";
}

const answersInPlace = (held: HeldDecision) =>
  held.request !== null || held.item.questionId !== undefined;

export function openedInRow(
  opened: HeldDecision | null,
  listed: Item,
  open: boolean,
): HeldDecision | null {
  const current = holdDecision(listed);
  if (!answersInPlace(current)) return null;
  return opened ?? (open ? current : null);
}

export function heldInRow(
  opened: HeldDecision | null,
  listed: Item,
): { readonly shown: HeldDecision; readonly newer: HeldDecision | null } {
  const current = holdDecision(listed);
  if (opened === null) return { shown: current, newer: null };
  return { shown: opened, newer: current.id === opened.id ? null : current };
}

export type OpenRow = "first" | "none" | { readonly key: string };

export function keepOpenRow(open: OpenRow, keys: ReadonlyArray<string>): OpenRow {
  if (open === "none") return open;
  if (open === "first") return keys[0] === undefined ? open : { key: keys[0] };
  return keys.includes(open.key) ? open : "none";
}
