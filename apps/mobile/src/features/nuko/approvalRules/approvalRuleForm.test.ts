import {
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
} from "@t3tools/contracts/nuko/approvalRules";
import { describe, expect, it } from "vite-plus/test";

import { approvalRuleAddition, approvalRuleChange, approvalRuleOneLine } from "./approvalRuleForm";

const rule: NukoApprovalRule = {
  id: "rule-1",
  kind: "allow",
  text: "Running the test suite in its workspace",
  createdAt: "2026-12-01T10:00:00.000Z",
};

describe("approval rule form", () => {
  it("keeps a pasted rule on one line", () => {
    expect(approvalRuleOneLine("Pushing\nto a remote\r\n\u2028branch")).toBe(
      "Pushing to a remote branch",
    );
  });

  it("adds a trimmed rule, but not an empty one or past the limit", () => {
    expect(approvalRuleAddition([], "ask", "  Anything that pushes  ")).toEqual({
      kind: "ask",
      text: "Anything that pushes",
    });
    expect(approvalRuleAddition([], "allow", "   ")).toBeNull();
    const full = Array.from({ length: NUKO_APPROVAL_RULES_MAX }, (_, index) => ({
      ...rule,
      id: `rule-${index}`,
    }));
    expect(approvalRuleAddition(full, "allow", "One more")).toBeNull();
  });

  it("saves the rule's type and text only when one changed", () => {
    expect(approvalRuleChange(rule, "allow", ` ${rule.text} `)).toBeNull();
    expect(approvalRuleChange(rule, "allow", "")).toBeNull();
    expect(approvalRuleChange(rule, "ask", rule.text)).toEqual({ kind: "ask", text: rule.text });
    expect(approvalRuleChange(rule, "allow", "Running tests")).toEqual({
      kind: "allow",
      text: "Running tests",
    });
  });
});
