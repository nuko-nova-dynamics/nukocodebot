import { describe, expect, it } from "vite-plus/test";

import * as DateTime from "effect/DateTime";

import { linkWarning } from "./linkHealth.ts";

const DAY = 86_400_000;
const now = Date.UTC(2026, 10, 29, 12);
const at = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));
const link = {
  environmentId: "env-builder",
  name: "builder",
  reachable: true,
  expiresAt: at(now + 20 * DAY),
};

describe("linkWarning", () => {
  it("stays quiet for a healthy link", () => {
    expect(linkWarning(link, now)).toBeNull();
  });

  it("warns once per expiry for a link that ends within three days", () => {
    const soon = { ...link, expiresAt: at(now + 2 * DAY) };
    const warning = linkWarning(soon, now);
    expect(warning?.key).toBe(`nuko-link-expiry:env-builder:${soon.expiresAt}`);
    expect(warning?.text).toContain("builder");
    // A renewal moves the expiry, so a later warning is a new one.
    const renewed = { ...soon, expiresAt: at(now + 2.5 * DAY) };
    expect(linkWarning(renewed, now)?.key).not.toBe(warning?.key);
  });

  it("warns once per outage for a machine unreachable for a day", () => {
    const since = at(now - DAY);
    const down = { ...link, reachable: false, unreachableSince: since };
    expect(linkWarning(down, now)?.key).toBe(`nuko-link-down:env-builder:${since}`);
    expect(linkWarning({ ...down, unreachableSince: at(now - DAY / 2) }, now)).toBeNull();
  });
});
