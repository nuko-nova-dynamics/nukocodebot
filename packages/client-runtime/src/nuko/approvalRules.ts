import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
  nukoAlwaysAllowRuleText,
} from "@t3tools/contracts/nuko/approvalRules";
import { nukoApprovalOffers } from "@t3tools/contracts/nuko/notifications";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** The approval "Always allow next time" would answer, as each client reads it. */
export interface NukoAlwaysAllowApproval {
  readonly requestKind: string;
  readonly detail?: string | undefined;
  readonly options?: ReadonlyArray<Pick<ProviderApprovalOption, "decision">> | undefined;
  /** Whether the worker can still take an answer. */
  readonly live: boolean;
}

/** What "Always allow next time" offers: the rule text it shows, and whether that rule exists. */
export interface NukoAlwaysAllowOffer {
  readonly ruleText: string;
  readonly exists: boolean;
}

/**
 * The offer for one approval, or null when the button stays hidden: the request cannot take an
 * answer or a one-time accept, or the Bot is at its rule limit, where the button would only
 * approve this one request.
 */
export function nukoAlwaysAllowOffer(
  rules: ReadonlyArray<NukoApprovalRule>,
  approval: NukoAlwaysAllowApproval,
): NukoAlwaysAllowOffer | null {
  if (!approval.live || !nukoApprovalOffers(approval.options, "accept")) return null;
  const ruleText = nukoAlwaysAllowRuleText(approval);
  const exists = rules.some((rule) => rule.kind === "allow" && rule.text === ruleText);
  if (!exists && rules.length >= NUKO_APPROVAL_RULES_MAX) return null;
  return { ruleText, exists };
}

export const NUKO_APPROVAL_DELIVERY_WAIT_MS = 30_000;

export function nukoApprovalDeliveryStatus(
  thread: {
    readonly projection: {
      readonly runtimeRequests: ReadonlyArray<{
        readonly id: RuntimeRequestId;
        readonly deliveryStatus?: "delivered" | "failed" | undefined;
      }>;
    };
  } | null,
  requestId: RuntimeRequestId,
): "queued" | "delivered" | "failed" {
  const status = thread?.projection.runtimeRequests.find(
    (request) => request.id === requestId,
  )?.deliveryStatus;
  return status ?? "queued";
}

export async function nukoWaitForApprovalDelivery(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atom: Atom.Atom<{
    readonly projection: {
      readonly runtimeRequests: ReadonlyArray<{
        readonly id: RuntimeRequestId;
        readonly deliveryStatus?: "delivered" | "failed" | undefined;
      }>;
    };
  } | null>;
  readonly requestId: RuntimeRequestId;
  readonly timeoutMs?: number | undefined;
}): Promise<boolean> {
  const statusOf = (
    thread: {
      readonly projection: {
        readonly runtimeRequests: ReadonlyArray<{
          readonly id: RuntimeRequestId;
          readonly deliveryStatus?: "delivered" | "failed" | undefined;
        }>;
      };
    } | null,
  ) => nukoApprovalDeliveryStatus(thread, input.requestId);
  const current = input.registry.get(input.atom);
  const initial = statusOf(current);
  if (initial !== "queued") return initial === "delivered";

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let unsubscribeWhenReady = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      if (unsubscribe === null) unsubscribeWhenReady = true;
      else unsubscribe();
      resolve(result);
    };
    unsubscribe = input.registry.subscribe(input.atom, (thread) => {
      const status = statusOf(thread);
      if (status !== "queued") finish(status === "delivered");
    });
    if (unsubscribeWhenReady) {
      unsubscribe();
      return;
    }
    const latest = statusOf(input.registry.get(input.atom));
    if (latest !== "queued") {
      finish(latest === "delivered");
      return;
    }
    AbortSignal.timeout(input.timeoutMs ?? NUKO_APPROVAL_DELIVERY_WAIT_MS).addEventListener(
      "abort",
      () => finish(false),
      { once: true },
    );
  });
}

export type NukoAlwaysAllowOutcome<R> =
  /** The approval was refused, so no rule was saved. */
  | { readonly kind: "not-approved" }
  | { readonly kind: "not-delivered" }
  /** Approved, and the rule was there already. */
  | { readonly kind: "existing" }
  /** Approved, but saving the rule failed. */
  | { readonly kind: "unsaved" }
  | { readonly kind: "saved"; readonly rule: R };

/** Approves the request first, then saves the Allow rule unless it exists already. */
export async function nukoAlwaysAllow<R>(
  offer: NukoAlwaysAllowOffer,
  steps: {
    /** Resolves true once the worker took the accept. */
    readonly approve: () => Promise<boolean>;
    readonly awaitDelivery: () => Promise<boolean>;
    /** Resolves the saved rule, or null when it was not saved. */
    readonly addRule: (text: string) => Promise<R | null>;
  },
): Promise<NukoAlwaysAllowOutcome<R>> {
  if (!(await steps.approve())) return { kind: "not-approved" };
  if (!(await steps.awaitDelivery())) return { kind: "not-delivered" };
  if (offer.exists) return { kind: "existing" };
  const rule = await steps.addRule(offer.ruleText);
  return rule === null ? { kind: "unsaved" } : { kind: "saved", rule };
}
