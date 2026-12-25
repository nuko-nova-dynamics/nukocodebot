import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
} from "@t3tools/contracts/nuko/approvalRules";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  nukoAlwaysAllow,
  nukoAlwaysAllowOffer,
  nukoApprovalDeliveryStatus,
  nukoWaitForApprovalDelivery,
} from "./approvalRules.ts";

const text = "Allow running pnpm test commands inside the worker's own workspace.";
const rule = (id: string, ruleText: string, kind: "allow" | "ask" = "allow"): NukoApprovalRule => ({
  id,
  kind,
  text: ruleText,
  createdAt: "2026-12-01T10:00:00.000Z",
});
const approval = { requestKind: "command", detail: "pnpm test --filter web", live: true };

describe("nukoAlwaysAllowOffer", () => {
  it("shows the rule it would add, and says when an Allow rule already says it", () => {
    expect(nukoAlwaysAllowOffer([], approval)).toEqual({ ruleText: text, exists: false });
    expect(nukoAlwaysAllowOffer([rule("a", text)], approval)).toEqual({
      ruleText: text,
      exists: true,
    });
    // An Ask-first rule with the same words is not the Allow rule.
    expect(nukoAlwaysAllowOffer([rule("a", text, "ask")], approval)?.exists).toBe(false);
  });

  it("hides for a request that cannot take a one-time accept", () => {
    expect(nukoAlwaysAllowOffer([], { ...approval, live: false })).toBeNull();
    expect(
      nukoAlwaysAllowOffer([], { ...approval, options: [{ decision: "decline" }] }),
    ).toBeNull();
  });

  it("hides at the rule limit unless the rule exists", () => {
    const full = Array.from({ length: NUKO_APPROVAL_RULES_MAX }, (_, index) =>
      rule(`r${index}`, `Rule ${index}`),
    );
    expect(nukoAlwaysAllowOffer(full, approval)).toBeNull();
    expect(nukoAlwaysAllowOffer([...full.slice(1), rule("a", text)], approval)?.exists).toBe(true);
  });
});

describe("nukoAlwaysAllow", () => {
  it("waits for delivery before it saves the rule", async () => {
    const approve = vi.fn(async () => true);
    const awaitDelivery = vi.fn(async () => true);
    const addRule = vi.fn(async (ruleText: string) => rule("new", ruleText));
    const outcome = await nukoAlwaysAllow(
      { ruleText: text, exists: false },
      { approve, awaitDelivery, addRule },
    );
    expect(outcome).toEqual({ kind: "saved", rule: rule("new", text) });
    expect(approve.mock.invocationCallOrder[0]).toBeLessThan(addRule.mock.invocationCallOrder[0]!);
    expect(awaitDelivery.mock.invocationCallOrder[0]).toBeLessThan(
      addRule.mock.invocationCallOrder[0]!,
    );
  });

  it("saves no rule when the answer was queued but not delivered", async () => {
    const addRule = vi.fn(async () => rule("new", text));
    expect(
      await nukoAlwaysAllow(
        { ruleText: text, exists: false },
        { approve: async () => true, awaitDelivery: async () => false, addRule },
      ),
    ).toEqual({ kind: "not-delivered" });
    expect(addRule).not.toHaveBeenCalled();
  });

  it("saves nothing when the approval is refused or the rule exists", async () => {
    const addRule = vi.fn(async () => rule("new", text));
    expect(
      await nukoAlwaysAllow(
        { ruleText: text, exists: false },
        { approve: async () => false, awaitDelivery: async () => true, addRule },
      ),
    ).toEqual({ kind: "not-approved" });
    expect(
      await nukoAlwaysAllow(
        { ruleText: text, exists: true },
        { approve: async () => true, awaitDelivery: async () => true, addRule },
      ),
    ).toEqual({ kind: "existing" });
    expect(addRule).not.toHaveBeenCalled();
  });

  it("says when the request was approved but the rule was not saved", async () => {
    expect(
      await nukoAlwaysAllow(
        { ruleText: text, exists: false },
        {
          approve: async () => true,
          awaitDelivery: async () => true,
          addRule: async () => null,
        },
      ),
    ).toEqual({ kind: "unsaved" });
  });
});

describe("nukoApprovalDeliveryStatus", () => {
  const requestId = RuntimeRequestId.make("req-delivery");
  const thread = (deliveryStatus?: "delivered" | "failed") => ({
    projection: {
      runtimeRequests: [{ id: requestId, ...(deliveryStatus ? { deliveryStatus } : {}) }],
    },
  });

  it("reads queued, delivered, and failed delivery outcomes from the thread projection", () => {
    expect(nukoApprovalDeliveryStatus(null, requestId)).toBe("queued");
    expect(nukoApprovalDeliveryStatus(thread(), requestId)).toBe("queued");
    expect(nukoApprovalDeliveryStatus(thread("delivered"), requestId)).toBe("delivered");
    expect(nukoApprovalDeliveryStatus(thread("failed"), requestId)).toBe("failed");
  });

  it("resolves only once the request is recorded as delivered", async () => {
    const requestId = RuntimeRequestId.make("req-wait");
    const atom = Atom.make<{
      readonly projection: {
        readonly runtimeRequests: ReadonlyArray<{
          readonly id: RuntimeRequestId;
          readonly deliveryStatus?: "delivered" | "failed";
        }>;
      };
    } | null>({
      projection: { runtimeRequests: [{ id: requestId }] },
    });
    const registry = AtomRegistry.make();
    const waiting = nukoWaitForApprovalDelivery({
      registry,
      atom,
      requestId,
      timeoutMs: 5_000,
    });
    await Promise.resolve();
    registry.set(atom, {
      projection: { runtimeRequests: [{ id: requestId, deliveryStatus: "failed" }] },
    });
    expect(await waiting).toBe(false);
    registry.dispose();

    const deliveredAtom = Atom.make({
      projection: { runtimeRequests: [{ id: requestId, deliveryStatus: "delivered" as const }] },
    });
    const deliveredRegistry = AtomRegistry.make();
    expect(
      await nukoWaitForApprovalDelivery({
        registry: deliveredRegistry,
        atom: deliveredAtom,
        requestId,
        timeoutMs: 5_000,
      }),
    ).toBe(true);
    deliveredRegistry.dispose();
  });
});
