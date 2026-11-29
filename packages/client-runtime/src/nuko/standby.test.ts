import { EnvironmentId, type PeerLinkSummary, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  homeName,
  standbyCandidates,
  standbyName,
  standbySetInput,
  standbyStatusLabel,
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
