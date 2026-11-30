import { EnvironmentId, type PeerLinkSummary, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  homeName,
  standbyCandidates,
  standbyName,
  standbySetInput,
  standbyOwnRequest,
  standbyStatusLabel,
  standbyStatusLine,
} from "./standby.ts";

const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");

function link(
  id: string,
  label: string,
  options: {
    readonly status?: PeerLinkSummary["status"];
    readonly expiresAt?: string;
    readonly lastError?: string;
  } = {},
): PeerLinkSummary {
  return {
    environmentId: EnvironmentId.make(id),
    label,
    urls: [],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe(options.expiresAt ?? "2026-12-28T00:00:00.000Z"),
    lastReachedAt: null,
    lastError: options.lastError ?? null,
    status: options.status ?? "reachable",
  };
}

describe("standbyCandidates", () => {
  it("offers only linked machines that answer, by name", () => {
    const links = [
      link("env-vps", "VPS"),
      link("env-down", "Down", { status: "unreachable" }),
      link("env-old", "Old", { status: "expired" }),
      link("env-lapsed", "Lapsed", { expiresAt: "2026-11-27T00:00:00.000Z" }),
      link("env-revoked", "Revoked", { lastError: "401" }),
      link("env-mac", "Mac mini"),
    ];
    expect(standbyCandidates(links, now).map((entry) => entry.label)).toEqual(["Mac mini", "VPS"]);
  });
});

describe("names", () => {
  it("names the standby from its link, else by its id", () => {
    const links = [link("env-vps", "VPS")];
    expect(standbyName(EnvironmentId.make("env-vps"), links)).toBe("VPS");
    expect(standbyName(EnvironmentId.make("env-gone"), links)).toBe("env-gone");
  });

  it("names home by the connection's label, else by its id", () => {
    const id = EnvironmentId.make("env-home");
    expect(homeName(id, "  Studio Mac ")).toBe("Studio Mac");
    expect(homeName(id, "   ")).toBe("env-home");
    expect(homeName(id, undefined)).toBe("env-home");
  });
});

describe("standbySetInput", () => {
  const botThreadId = ThreadId.make("bot-1");

  it("confirms the service only when choosing a standby", () => {
    expect(
      standbySetInput({
        botThreadId,
        standbyEnvironmentId: EnvironmentId.make("env-vps"),
        serviceInstalled: true,
      }),
    ).toEqual({
      botThreadId,
      standbyEnvironmentId: "env-vps",
      serviceInstalled: true,
    });
  });

  it("sends no confirmation when removing the standby", () => {
    expect(
      standbySetInput({ botThreadId, standbyEnvironmentId: null, serviceInstalled: true }),
    ).toEqual({ botThreadId, standbyEnvironmentId: null });
  });
});

describe("standbyStatusLabel", () => {
  it("says each state in English before any language starts", () => {
    expect(standbyStatusLabel("none")).toBe("No standby");
    expect(standbyStatusLabel("ready")).toBe("Standby ready");
    expect(standbyStatusLabel("not-ready")).toBe("Standby not ready");
  });
});

describe("standbyOwnRequest", () => {
  const entry = (enrollmentId: string, status: "pending" | "approved") => ({
    enrollmentId,
    status,
  });

  it("matches the standby's request by the enrollment home reports, never an older one", () => {
    const requests = [entry("old-enrollment", "approved"), entry("new-enrollment", "pending")];
    expect(standbyOwnRequest(requests, "new-enrollment")?.status).toBe("pending");
    expect(standbyOwnRequest([entry("old-enrollment", "approved")], "new-enrollment")).toBe(
      undefined,
    );
    expect(standbyOwnRequest(requests, undefined)).toBe(undefined);
  });
});

describe("standbyStatusLine", () => {
  const standbyName = "VPS";
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const minutesAgo = (minutes: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
  const home = (
    approval: "pending" | "approved" | "declined",
    extra: { reason?: string; copyReady?: boolean; checked?: number } = {},
  ) => ({
    status: (approval === "approved" && extra.reason === undefined && extra.copyReady !== false
      ? "ready"
      : "not-ready") as "ready" | "not-ready",
    reason: extra.reason ?? null,
    approval,
    approvalCheckedAt: minutesAgo(extra.checked ?? 0),
    copyReady: extra.copyReady ?? extra.reason === undefined,
  });
  const own = (
    status: "pending" | "approved" | "declined",
    options: { decided?: number; linksEnabled?: boolean } = {},
  ) => ({
    request: {
      status,
      ...(options.decided === undefined ? {} : { decidedAt: minutesAgo(options.decided) }),
    },
    linksEnabled: options.linksEnabled ?? true,
    canDecide: true,
  });
  const line = (
    status: Parameters<typeof standbyStatusLine>[0]["status"],
    ownView?: ReturnType<typeof own>,
  ) => standbyStatusLine({ status, standbyName, own: ownView, now });

  it("says the standby waits for approval and names where to give it", () => {
    expect(line(home("pending"))).toMatchObject({
      label: "Waiting for approval on VPS",
      ready: false,
      prompt: "hint",
      promptText: "Approve it in Settings, Environments on VPS.",
    });
    expect(line(home("declined")).label).toBe("Declined on VPS");
  });

  it("offers Approve only to a session on the standby", () => {
    expect(line(home("pending"), own("pending")).prompt).toBe("approve");
  });

  it("is ready only with a recent approval and a current copy", () => {
    expect(line(home("approved", { checked: 1 }))).toMatchObject({
      label: "Standby ready",
      ready: true,
      prompt: null,
    });
  });

  it("calls an approval not confirmed for a while the last one known", () => {
    expect(line(home("approved", { checked: 5 }))).toMatchObject({
      label: "Approved on VPS when last checked",
      ready: false,
      checkedAt: minutesAgo(5),
    });
  });

  it("lets the newer of home's and the standby's answers win", () => {
    // Approved on the standby after home last asked: the standby's answer is newer.
    expect(line(home("pending", { checked: 2 }), own("approved", { decided: 1 }))).toMatchObject({
      label: "Standby ready",
      ready: true,
    });
    // Home heard the revocation after the standby's cached approval: home's answer is newer.
    expect(line(home("declined", { checked: 1 }), own("approved", { decided: 4 }))).toMatchObject({
      label: "Declined on VPS",
      ready: false,
    });
  });

  it("needs a copy the standby acknowledged before its own approval makes it ready", () => {
    expect(
      line(home("pending", { copyReady: false, checked: 2 }), own("approved", { decided: 1 })),
    ).toMatchObject({ label: "Standby not ready", ready: false });
  });

  it("puts a failing copy ahead of the approval, and asks for the setting the standby needs", () => {
    expect(
      line(
        home("pending", { reason: "Turn on Linked environments on both machines." }),
        own("pending", { linksEnabled: false }),
      ),
    ).toMatchObject({
      label: "Standby not ready",
      prompt: "enable-links",
      promptText: "Turn on Linked environments on VPS to approve it.",
    });
  });

  it("does not call a copy ready when an older standby reports no approval", () => {
    expect(line({ status: "ready", reason: null, copyReady: true })).toMatchObject({
      label: "Copy ready, approval on VPS unknown",
      ready: false,
      prompt: null,
    });
  });

  it("reads an older home that sends neither copy readiness nor approval", () => {
    expect(line({ status: "ready", reason: null }, own("approved"))).toMatchObject({
      label: "Standby ready",
      ready: true,
    });
  });
});
