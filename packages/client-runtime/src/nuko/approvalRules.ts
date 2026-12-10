import {
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
  nukoAlwaysAllowRuleText,
  nukoApprovalOffers,
  type ProviderApprovalOption,
} from "@t3tools/contracts";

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

export type NukoAlwaysAllowOutcome<R> =
  /** The approval was refused, so no rule was saved. */
  | { readonly kind: "not-approved" }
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
    /** Resolves the saved rule, or null when it was not saved. */
    readonly addRule: (text: string) => Promise<R | null>;
  },
): Promise<NukoAlwaysAllowOutcome<R>> {
  if (!(await steps.approve())) return { kind: "not-approved" };
  if (offer.exists) return { kind: "existing" };
  const rule = await steps.addRule(offer.ruleText);
  return rule === null ? { kind: "unsaved" } : { kind: "saved", rule };
}
