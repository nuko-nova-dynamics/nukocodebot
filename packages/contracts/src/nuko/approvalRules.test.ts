import { describe, expect, it } from "@effect/vitest";

import {
  NUKO_APPROVAL_LAPSES_MAX,
  nukoAlwaysAllowRuleText,
  nukoApprovalLapsesAfter,
  nukoApprovalRuleRefusal,
  nukoApprovalRulesAfter,
} from "./approvalRules.ts";

const rule = {
  id: "r1",
  kind: "allow" as const,
  text: "Running tests",
  createdAt: "2026-12-01T10:00:00.000Z",
};

describe("approval rules", () => {
  it("names the kind of action Always allow next time covers", () => {
    expect(
      nukoAlwaysAllowRuleText({ requestKind: "command", detail: "pnpm test --filter web" }),
    ).toBe("Allow running pnpm test commands inside the worker's own workspace.");
    expect(nukoAlwaysAllowRuleText({ requestKind: "command", detail: "/usr/bin/ls -la src" })).toBe(
      "Allow running ls commands inside the worker's own workspace.",
    );
    expect(nukoAlwaysAllowRuleText({ requestKind: "file-change" })).toBe(
      "Allow file changes inside the worker's own workspace.",
    );
    expect(nukoAlwaysAllowRuleText({ requestKind: "command", detail: "$(evil)" })).toBe(
      "Allow commands like this one inside the worker's own workspace.",
    );
  });

  it("adds, changes and removes one rule at a time, and refuses a stale edit", () => {
    const added = nukoApprovalRulesAfter(undefined, { addApprovalRule: rule });
    expect(added).toEqual([rule]);
    expect(
      nukoApprovalRulesAfter(added, { changeApprovalRule: { id: "r1", kind: "ask" } }),
    ).toEqual([{ ...rule, kind: "ask" }]);
    expect(nukoApprovalRulesAfter(added, { removeApprovalRule: "r1" })).toEqual([]);
    expect(nukoApprovalRuleRefusal(added, { addApprovalRule: rule })).not.toBeNull();
    expect(nukoApprovalRuleRefusal([], { removeApprovalRule: "r1" })).not.toBeNull();
    expect(
      nukoApprovalRuleRefusal(added, { changeApprovalRule: { id: "r1", text: "x" } }),
    ).toBeNull();
  });

  it("keeps the newest lapse notices", () => {
    let lapses = nukoApprovalLapsesAfter(undefined, {});
    for (let index = 0; index < NUKO_APPROVAL_LAPSES_MAX + 2; index += 1) {
      lapses = nukoApprovalLapsesAfter(lapses, {
        addApprovalLapse: {
          threadId: "worker" as never,
          requestId: `req-${index}` as never,
          title: "Worker",
          at: "2026-12-01T10:00:00.000Z",
        },
      });
    }
    expect(lapses).toHaveLength(NUKO_APPROVAL_LAPSES_MAX);
    expect(lapses[0]?.requestId).toBe("req-2");
    expect(nukoApprovalLapsesAfter(lapses, { removeApprovalLapse: "req-2" as never })).toHaveLength(
      NUKO_APPROVAL_LAPSES_MAX - 1,
    );
  });
});
