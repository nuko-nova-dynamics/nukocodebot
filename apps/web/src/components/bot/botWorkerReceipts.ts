import type { BotWorkerRequest } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  type NukoApprovalRule,
  type ProviderApprovalDecision,
  nukoAlwaysAllowRuleText,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";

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
  readonly ruleText?: string;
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
  readonly resolutionSignature: string;
  readonly open: ReadonlyArray<BotWorkerRequest>;
  readonly pending: ReadonlyArray<BotWorkerRequest>;
  readonly receipts: ReadonlyArray<NukoWorkerApprovalReceipt>;
}

type NukoWorkerRequestResolution = NukoWorkerReceiptOutcome | "pending";

interface WorkerResolutionWatch {
  readonly key: string;
  readonly thread: ScopedThreadRef;
  readonly requestId: RuntimeRequestId;
  readonly ruleText: string | null;
}

interface NukoWorkerResolution {
  readonly outcomes: Readonly<Record<string, NukoWorkerRequestResolution>>;
  readonly rules: ReadonlyArray<NukoApprovalRule>;
  readonly signature: string;
}

const EMPTY: ReadonlyArray<NukoWorkerApprovalReceipt> = [];
const EMPTY_RESOLUTION: NukoWorkerResolution = {
  outcomes: {},
  rules: [],
  signature: "",
};
const EMPTY_RESOLUTION_ATOM = Atom.make(EMPTY_RESOLUTION);

const ruleTextOf = (approval: BotWorkerRequest["approval"]) =>
  nukoAlwaysAllowRuleText({
    requestKind: approval.requestKind,
    detail: approval.detail,
  });

function resolveWorkerOutcome(
  structure: EnvironmentThreadStructure | null,
  entry: WorkerResolutionWatch,
  rules: ReadonlyArray<NukoApprovalRule>,
): NukoWorkerRequestResolution {
  if (structure === null) return "pending";
  const request = structure.projection.runtimeRequests.find(
    (candidate) => candidate.id === entry.requestId,
  );
  if (request === undefined) return "closed";
  if (request.status === "pending") return "pending";
  if (
    request.decision === "accept" &&
    entry.ruleText !== null &&
    rules.some((rule) => rule.kind === "allow" && rule.text === entry.ruleText)
  ) {
    return "allowed-always";
  }
  return nukoDecisionReceiptOutcome(request.decision);
}

const resolutionAtomFamily = Atom.family((key: string) => {
  const input = JSON.parse(key) as {
    readonly bot: ScopedThreadRef;
    readonly entries: ReadonlyArray<WorkerResolutionWatch>;
  };
  return Atom.make((get): NukoWorkerResolution => {
    const rules =
      get(environmentThreadShells.quietThreadShellAtom(input.bot))?.botConfig?.approvalRules ?? [];
    const outcomes: Record<string, NukoWorkerRequestResolution> = {};
    const parts: Array<string> = [];
    for (const entry of input.entries) {
      const outcome = resolveWorkerOutcome(
        get(environmentThreadDetails.quietThreadAtom(entry.thread)),
        entry,
        rules,
      );
      outcomes[entry.key] = outcome;
      parts.push(`${entry.key}=${outcome}`);
    }
    const rulesKey = rules.map((rule) => `${rule.id}:${rule.kind}:${rule.text}`).join("|");
    return { outcomes, rules, signature: `${rulesKey}\n${parts.join("\n")}` };
  });
});

function upgradeReceipt(
  receipt: NukoWorkerApprovalReceipt,
  rules: ReadonlyArray<NukoApprovalRule>,
): NukoWorkerApprovalReceipt {
  if (receipt.outcome !== "approved" || receipt.ruleText === undefined) return receipt;
  return rules.some((rule) => rule.kind === "allow" && rule.text === receipt.ruleText)
    ? { ...receipt, outcome: "allowed-always" }
    : receipt;
}

const resolutionWatchOf = (
  bot: ScopedThreadRef | null,
  tracked: TrackedReceipts,
  requests: ReadonlyArray<BotWorkerRequest>,
) => {
  const byKey = new Map<string, BotWorkerRequest>();
  if (bot !== null && tracked.botKey === botKeyOf(bot)) {
    for (const request of tracked.open) byKey.set(requestKey(request), request);
    for (const request of tracked.pending) byKey.set(requestKey(request), request);
  }
  for (const request of requests) byKey.set(requestKey(request), request);
  return [...byKey.values()].map((request): WorkerResolutionWatch => ({
    key: requestKey(request),
    thread: request.thread,
    requestId: request.approval.requestId,
    ruleText: ruleTextOf(request.approval),
  }));
};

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
  resolutionSignature = "",
): TrackedReceipts {
  if (bot === null) {
    return {
      botKey: null,
      signature,
      version,
      resolutionSignature,
      open: requests,
      pending: [],
      receipts: [],
    };
  }
  return {
    botKey: botKeyOf(bot),
    signature,
    version,
    resolutionSignature,
    open: requests,
    pending: [],
    receipts: readNukoWorkerReceipts(bot),
  };
}

function advanceTracked(
  bot: ScopedThreadRef,
  tracked: TrackedReceipts,
  requests: ReadonlyArray<BotWorkerRequest>,
  signature: string,
  version: number,
  resolution: NukoWorkerResolution,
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
  for (const [key, receipt] of byKey) {
    byKey.set(key, upgradeReceipt(receipt, resolution.rules));
  }
  const candidates = new Map<string, BotWorkerRequest>();
  for (const request of tracked.open) {
    const key = requestKey(request);
    if (!currentKeys.has(key)) candidates.set(key, request);
  }
  for (const request of tracked.pending) {
    const key = requestKey(request);
    if (!currentKeys.has(key)) candidates.set(key, request);
  }
  const pending: Array<BotWorkerRequest> = [];
  for (const [key, request] of candidates) {
    if (byKey.has(key)) continue;
    const outcome = resolution.outcomes[key];
    if (outcome === undefined || outcome === "pending") {
      pending.push(request);
      continue;
    }
    byKey.set(key, {
      thread: request.thread,
      requestId: request.approval.requestId,
      title: request.title,
      outcome,
      settledAt: Date.now(),
      ...(outcome === "approved" || outcome === "allowed-always"
        ? { ruleText: ruleTextOf(request.approval) }
        : {}),
    });
  }
  const receipts = [...byKey.values()]
    .sort((left, right) => left.settledAt - right.settledAt)
    .slice(-NUKO_WORKER_RECEIPTS_MAX);
  writeNukoWorkerReceipts(bot, receipts);
  return {
    botKey: botKeyOf(bot),
    signature,
    version,
    resolutionSignature: resolution.signature,
    open: requests,
    pending,
    receipts,
  };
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
  const watch = resolutionWatchOf(bot, tracked, requests);
  const resolution = useAtomValue(
    bot === null
      ? EMPTY_RESOLUTION_ATOM
      : resolutionAtomFamily(JSON.stringify({ bot, entries: watch })),
  );
  if (tracked.botKey !== botKey) {
    setTracked(initialTracked(bot, requests, signature, version, resolution.signature));
  } else if (
    bot !== null &&
    (tracked.signature !== signature ||
      tracked.version !== version ||
      tracked.resolutionSignature !== resolution.signature)
  ) {
    setTracked(advanceTracked(bot, tracked, requests, signature, version, resolution));
  }
  if (bot === null || tracked.botKey !== botKey) return EMPTY;
  const openKeys = new Set(requests.map(requestKey));
  return tracked.receipts.filter((receipt) => !openKeys.has(receiptKey(receipt)));
}
