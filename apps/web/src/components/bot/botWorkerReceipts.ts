import type { BotWorkerRequest } from "@t3tools/client-runtime/state/thread-requests";
import type {
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useState, useSyncExternalStore } from "react";

export type NukoWorkerReceiptOutcome =
  | "approved"
  | "allowed-session"
  | "allowed-always"
  | "declined"
  | "cancelled"
  | "closed";

export interface NukoWorkerApprovalReceipt {
  readonly thread: ScopedThreadRef;
  readonly requestId: RuntimeRequestId;
  readonly title: string;
  readonly outcome: NukoWorkerReceiptOutcome;
  readonly settledAt: number;
}

const STORAGE_PREFIX = "t3code:nuko-worker-approval-receipts:v1";
const NUKO_WORKER_RECEIPTS_MAX = 5;

export function nukoWorkerRequestKey(
  thread: ScopedThreadRef,
  requestId: RuntimeRequestId | string,
): string {
  return JSON.stringify([thread.environmentId, thread.threadId, requestId]);
}

function receiptKey(receipt: Pick<NukoWorkerApprovalReceipt, "thread" | "requestId">): string {
  return nukoWorkerRequestKey(receipt.thread, receipt.requestId);
}

function storageKey(bot: ScopedThreadRef): string {
  return `${STORAGE_PREFIX}:${bot.environmentId}:${bot.threadId}`;
}

function storage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function isReceipt(value: unknown): value is NukoWorkerApprovalReceipt {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const thread = record.thread;
  return (
    thread !== null &&
    typeof thread === "object" &&
    typeof (thread as Record<string, unknown>).environmentId === "string" &&
    typeof (thread as Record<string, unknown>).threadId === "string" &&
    typeof record.requestId === "string" &&
    typeof record.title === "string" &&
    typeof record.outcome === "string" &&
    typeof record.settledAt === "number"
  );
}

export function readNukoWorkerReceipts(
  bot: ScopedThreadRef,
): ReadonlyArray<NukoWorkerApprovalReceipt> {
  const item = storage()?.getItem(storageKey(bot));
  if (item == null) return [];
  try {
    const parsed: unknown = JSON.parse(item);
    return Array.isArray(parsed) ? parsed.filter(isReceipt) : [];
  } catch {
    return [];
  }
}

type NukoWorkerReceiptListener = () => void;
const nukoWorkerReceiptListeners = new Map<string, Set<NukoWorkerReceiptListener>>();
const nukoWorkerReceiptVersions = new Map<string, number>();

function nukoWorkerReceiptVersion(bot: ScopedThreadRef): number {
  return nukoWorkerReceiptVersions.get(storageKey(bot)) ?? 0;
}

function subscribeNukoWorkerReceipts(
  bot: ScopedThreadRef,
  listener: NukoWorkerReceiptListener,
): () => void {
  const key = storageKey(bot);
  let listeners = nukoWorkerReceiptListeners.get(key);
  if (listeners === undefined) {
    listeners = new Set();
    nukoWorkerReceiptListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) nukoWorkerReceiptListeners.delete(key);
  };
}

function notifyNukoWorkerReceipts(bot: ScopedThreadRef): void {
  const key = storageKey(bot);
  nukoWorkerReceiptVersions.set(key, (nukoWorkerReceiptVersions.get(key) ?? 0) + 1);
  const listeners = nukoWorkerReceiptListeners.get(key);
  if (listeners === undefined) return;
  for (const listener of listeners) listener();
}

function writeNukoWorkerReceipts(
  bot: ScopedThreadRef,
  receipts: ReadonlyArray<NukoWorkerApprovalReceipt>,
): void {
  const target = storage();
  if (target === undefined) return;
  try {
    if (receipts.length === 0) target.removeItem(storageKey(bot));
    else target.setItem(storageKey(bot), JSON.stringify(receipts.slice(-NUKO_WORKER_RECEIPTS_MAX)));
  } catch {
    return;
  }
}

export function nukoDecisionReceiptOutcome(
  decision: ProviderApprovalDecision | undefined,
): NukoWorkerReceiptOutcome {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "allowed-session";
    case "acceptAlways":
      return "allowed-always";
    case "decline":
      return "declined";
    case "cancel":
      return "cancelled";
    default:
      return "closed";
  }
}

export function nukoRecordWorkerApprovalReceipt(
  bot: ScopedThreadRef,
  input: {
    readonly thread: ScopedThreadRef;
    readonly requestId: RuntimeRequestId;
    readonly title: string;
    readonly outcome: NukoWorkerReceiptOutcome;
  },
): void {
  const key = nukoWorkerRequestKey(input.thread, input.requestId);
  const current = readNukoWorkerReceipts(bot).filter((receipt) => receiptKey(receipt) !== key);
  writeNukoWorkerReceipts(bot, [
    ...current,
    {
      thread: input.thread,
      requestId: input.requestId,
      title: input.title,
      outcome: input.outcome,
      settledAt: Date.now(),
    },
  ]);
  notifyNukoWorkerReceipts(bot);
}

export function nukoRecordWorkerRequestReceipt(
  bot: ScopedThreadRef,
  request: BotWorkerRequest,
  outcome: NukoWorkerReceiptOutcome,
): void {
  nukoRecordWorkerApprovalReceipt(bot, {
    thread: request.thread,
    requestId: request.approval.requestId,
    title: request.title,
    outcome,
  });
}

interface TrackedReceipts {
  readonly botKey: string | null;
  readonly signature: string;
  readonly version: number;
  readonly open: ReadonlyArray<BotWorkerRequest>;
  readonly receipts: ReadonlyArray<NukoWorkerApprovalReceipt>;
}

const EMPTY: ReadonlyArray<NukoWorkerApprovalReceipt> = [];

const botKeyOf = (bot: ScopedThreadRef | null) =>
  bot === null ? null : `${bot.environmentId}:${bot.threadId}`;

const requestKey = (request: BotWorkerRequest) =>
  nukoWorkerRequestKey(request.thread, request.approval.requestId);

const signatureOf = (requests: ReadonlyArray<BotWorkerRequest>) =>
  requests.map(requestKey).join("\n");

function initialTracked(
  bot: ScopedThreadRef | null,
  requests: ReadonlyArray<BotWorkerRequest>,
  signature: string,
  version: number,
): TrackedReceipts {
  if (bot === null) {
    return { botKey: null, signature, version, open: requests, receipts: [] };
  }
  return {
    botKey: botKeyOf(bot),
    signature,
    version,
    open: requests,
    receipts: readNukoWorkerReceipts(bot),
  };
}

function advanceTracked(
  bot: ScopedThreadRef,
  tracked: TrackedReceipts,
  requests: ReadonlyArray<BotWorkerRequest>,
  signature: string,
  version: number,
): TrackedReceipts {
  const currentKeys = new Set(requests.map(requestKey));
  const previousKeys = new Set(tracked.open.map(requestKey));
  const newlyOpen = new Set([...currentKeys].filter((key) => !previousKeys.has(key)));
  const byKey = new Map<string, NukoWorkerApprovalReceipt>();
  for (const receipt of tracked.receipts) {
    if (!newlyOpen.has(receiptKey(receipt))) byKey.set(receiptKey(receipt), receipt);
  }
  for (const receipt of readNukoWorkerReceipts(bot)) {
    if (!newlyOpen.has(receiptKey(receipt))) byKey.set(receiptKey(receipt), receipt);
  }
  for (const request of tracked.open) {
    const key = requestKey(request);
    if (currentKeys.has(key) || byKey.has(key)) continue;
    byKey.set(key, {
      thread: request.thread,
      requestId: request.approval.requestId,
      title: request.title,
      outcome: "closed",
      settledAt: Date.now(),
    });
  }
  const receipts = [...byKey.values()]
    .sort((left, right) => left.settledAt - right.settledAt)
    .slice(-NUKO_WORKER_RECEIPTS_MAX);
  writeNukoWorkerReceipts(bot, receipts);
  return { botKey: botKeyOf(bot), signature, version, open: requests, receipts };
}

export function useNukoWorkerReceipts(
  bot: ScopedThreadRef | null,
  requests: ReadonlyArray<BotWorkerRequest>,
): ReadonlyArray<NukoWorkerApprovalReceipt> {
  const botKey = botKeyOf(bot);
  const signature = signatureOf(requests);
  const version = useSyncExternalStore(
    (onStoreChange) => (bot === null ? () => {} : subscribeNukoWorkerReceipts(bot, onStoreChange)),
    () => (bot === null ? 0 : nukoWorkerReceiptVersion(bot)),
    () => 0,
  );
  const [tracked, setTracked] = useState<TrackedReceipts>(() =>
    initialTracked(bot, requests, signature, version),
  );
  if (tracked.botKey !== botKey) {
    setTracked(initialTracked(bot, requests, signature, version));
  } else if (bot !== null && (tracked.signature !== signature || tracked.version !== version)) {
    setTracked(advanceTracked(bot, tracked, requests, signature, version));
  }
  if (bot === null || tracked.botKey !== botKey) return EMPTY;
  const openKeys = new Set(requests.map(requestKey));
  return tracked.receipts.filter((receipt) => !openKeys.has(receiptKey(receipt)));
}
