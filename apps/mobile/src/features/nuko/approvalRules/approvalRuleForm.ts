import {
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
  type NukoApprovalRuleKind,
} from "@t3tools/contracts/nuko/approvalRules";

/**
 * A rule stays on one line, as the server keeps it. The phone's rule field wraps, so a pasted
 * line break becomes a space instead of a refusal.
 */
export const approvalRuleOneLine = (text: string): string =>
  text.replace(/[\r\n\u0085\u2028\u2029]+/gu, " ");

/** The rule a new-rule form adds, or null while it is empty or the Bot has its limit of rules. */
export function approvalRuleAddition(
  rules: ReadonlyArray<NukoApprovalRule>,
  kind: NukoApprovalRuleKind,
  text: string,
): { readonly kind: NukoApprovalRuleKind; readonly text: string } | null {
  const trimmed = text.trim();
  if (trimmed === "" || rules.length >= NUKO_APPROVAL_RULES_MAX) return null;
  return { kind, text: trimmed };
}

/** The change Save sends for a rule, as the web does, or null when nothing changed. */
export function approvalRuleChange(
  rule: NukoApprovalRule,
  kind: NukoApprovalRuleKind,
  text: string,
): { readonly kind: NukoApprovalRuleKind; readonly text: string } | null {
  const trimmed = text.trim();
  if (trimmed === "" || (trimmed === rule.text && kind === rule.kind)) return null;
  return { kind, text: trimmed };
}
