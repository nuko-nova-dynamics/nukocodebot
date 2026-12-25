import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  standbyCandidates,
  standbyCopyKey,
  standbyLinkKey,
  standbyName,
  standbyOwnRequest,
  standbyStatusLabel,
  standbyStatusLine,
} from "./standby.ts";

const nowDt = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");

const link = (
  id: string,
  label: string,
  options: { status?: PeerLinkSummary["status"]; expiresAt?: string; lastError?: string } = {},
): PeerLinkSummary => ({
  environmentId: EnvironmentId.make(id),
  label,
  urls: [],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe(options.expiresAt ?? "2026-12-28T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: options.lastError ?? null,
  status: options.status ?? "reachable",
});

describe("standbyCandidates & standbyOwnRequest", () => {
  it("offers only reachable non-expired links sorted by name", () => {
    const links = [
      link("env-vps", "VPS"),
      link("env-down", "Down", { status: "unreachable" }),
      link("env-old", "Old", { status: "expired" }),
      link("env-lapsed", "Lapsed", { expiresAt: "2026-11-27T00:00:00.000Z" }),
      link("env-revoked", "Revoked", { lastError: "401" }),
      link("env-mac", "Mac mini"),
    ];
    expect(standbyCandidates(links, nowDt).map((e) => e.label)).toEqual(["Mac mini", "VPS"]);
  });

  it("matches only the current enrollment id", () => {
    const requests = [
      { enrollmentId: "old", status: "approved" as const },
      { enrollmentId: "new", status: "pending" as const },
    ];
    expect(standbyOwnRequest(requests, "new")?.status).toBe("pending");
    expect(standbyOwnRequest(requests.slice(0, 1), "new")).toBeUndefined();
    expect(standbyOwnRequest(requests, undefined)).toBeUndefined();
    expect(standbyName(EnvironmentId.make("vps"), [link("vps", "VPS")])).toBe("VPS");
    expect(standbyName(EnvironmentId.make("missing"), [])).toBe("missing");
    expect(standbyStatusLabel("ready")).toBe("Standby ready");
    expect(standbyStatusLabel("none")).toBe("No standby");
  });
});

describe("standbyStatusLine", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
  const home = (
    approval: "pending" | "approved" | "declined",
    extra: { reason?: string; copyReady?: boolean; checked?: number } = {},
  ) => ({
    status: (approval === "approved" && extra.reason === undefined && extra.copyReady !== false
      ? "ready"
      : "not-ready") as "ready" | "not-ready",
    reason: extra.reason ?? null,
    approval,
    approvalCheckedAt: ago(extra.checked ?? 0),
    copyReady: extra.copyReady ?? extra.reason === undefined,
  });
  const own = (
    status: "pending" | "approved" | "declined",
    opts: { decided?: number; linksEnabled?: boolean } = {},
  ) => ({
    request: { status, ...(opts.decided === undefined ? {} : { decidedAt: ago(opts.decided) }) },
    linksEnabled: opts.linksEnabled ?? true,
    canDecide: true,
  });

  it.each([
    [
      "pending remote",
      home("pending"),
      undefined,
      { label: "Waiting for approval on VPS", ready: false, prompt: "hint" },
    ],
    ["declined", home("declined"), undefined, { label: "Declined on VPS", ready: false }],
    [
      "pending on standby offers Approve",
      home("pending"),
      own("pending"),
      { prompt: "approve", ready: false },
    ],
    [
      "fresh approval + copy ready",
      home("approved", { checked: 1 }),
      undefined,
      { label: "Standby ready", ready: true, prompt: null },
    ],
    [
      "stale approval",
      home("approved", { checked: 5 }),
      undefined,
      { label: "Approved on VPS when last checked", ready: false, checkedAt: ago(5) },
    ],
    [
      "newer standby approval wins",
      home("pending", { checked: 2 }),
      own("approved", { decided: 1 }),
      { label: "Standby ready", ready: true },
    ],
    [
      "newer home revocation wins",
      home("declined", { checked: 1 }),
      own("approved", { decided: 4 }),
      { label: "Declined on VPS", ready: false },
    ],
    [
      "copy not ready blocks readiness",
      home("pending", { copyReady: false, checked: 2 }),
      own("approved", { decided: 1 }),
      { label: "Standby not ready", ready: false },
    ],
    [
      "links disabled asks to enable links",
      home("pending", { reason: "Turn on Linked environments on both machines." }),
      own("pending", { linksEnabled: false }),
      { label: "Standby not ready", prompt: "enable-links" },
    ],
    [
      "older standby without approval",
      { status: "ready" as const, reason: null, copyReady: true },
      undefined,
      { label: "Copy ready, approval on VPS unknown", ready: false, prompt: null },
    ],
    [
      "older home with own approval",
      { status: "ready" as const, reason: null },
      own("approved"),
      { label: "Standby ready", ready: true },
    ],
  ] as const)("%s", (_name, status, ownView, expected) => {
    expect(standbyStatusLine({ status, standbyName: "VPS", own: ownView, now })).toMatchObject(
      expected,
    );
  });
});

describe("standbyCopyKey & standbyLinkKey", () => {
  it("tracks copy/approval changes separately from link/enrollment changes", () => {
    const pending = {
      homeEnvironmentId: EnvironmentId.make("home"),
      standbyEnvironmentId: EnvironmentId.make("vps"),
      status: "not-ready",
      lastCopiedAt: "2026-12-02T08:00:00.000Z",
      reason: null,
      enrollmentId: "enrollment-a",
      approval: "pending",
    } as const;
    const approved = { ...pending, status: "ready", approval: "approved" } as const;
    const copied = { ...approved, lastCopiedAt: "2026-12-02T08:05:00.000Z" } as const;
    expect(standbyCopyKey(null)).toBeNull();
    expect(standbyCopyKey(approved)).not.toBe(standbyCopyKey(pending));
    expect(standbyCopyKey(copied)).not.toBe(standbyCopyKey(approved));
    expect(standbyCopyKey({ ...copied, reason: "Copying…" })).toBe(standbyCopyKey(copied));

    expect(standbyLinkKey(null)).toBeNull();
    expect(
      standbyLinkKey({ ...approved, status: "not-ready", reason: "vps did not answer." }),
    ).toBe(standbyLinkKey(approved));
    expect(standbyLinkKey({ ...approved, enrollmentId: "enrollment-b" })).not.toBe(
      standbyLinkKey(approved),
    );
    expect(
      standbyLinkKey({
        homeEnvironmentId: approved.homeEnvironmentId,
        standbyEnvironmentId: null,
        status: "none",
        lastCopiedAt: null,
        reason: null,
      }),
    ).not.toBe(standbyLinkKey(approved));
    expect(standbyName(EnvironmentId.make("vps"), [link("vps", "VPS")])).toBe("VPS");
    expect(standbyName(EnvironmentId.make("missing"), [])).toBe("missing");
    expect(standbyStatusLabel("ready")).toBe("Standby ready");
    expect(standbyStatusLabel("none")).toBe("No standby");
  });
});
