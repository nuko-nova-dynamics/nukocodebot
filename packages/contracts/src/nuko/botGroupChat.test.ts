import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
import {
  NUKO_BOT_GROUP_MAX_HOPS,
  NUKO_BOT_GROUP_NAME_MAX_LENGTH,
  nukoBotGroupId,
  nukoBotGroupMemberKey,
  nukoFindAddressedMemberKeys,
  nukoNormalizeGroupName,
  nukoSelectGroupRecipients,
  type NukoBotGroupMember,
} from "./botGroupChat.ts";

const envHome = EnvironmentId.make("env-home");
const envRemote = EnvironmentId.make("env-mac");
const nico: NukoBotGroupMember = {
  threadId: ThreadId.make("bot-nico"),
  environmentId: envHome,
  name: "Nico",
};
const jwc: NukoBotGroupMember = {
  threadId: ThreadId.make("bot-jwc"),
  environmentId: envHome,
  name: "JWC",
};
const miami: NukoBotGroupMember = {
  threadId: ThreadId.make("bot-miami"),
  environmentId: envRemote,
  name: "Miami Web AI",
};
const miamiShort: NukoBotGroupMember = {
  threadId: ThreadId.make("bot-miami-short"),
  environmentId: envHome,
  name: "Miami",
};

const nicoKey = nukoBotGroupMemberKey(nico.threadId, nico.environmentId);
const jwcKey = nukoBotGroupMemberKey(jwc.threadId, jwc.environmentId);
const miamiKey = nukoBotGroupMemberKey(miami.threadId, miami.environmentId);

describe("botGroupChat", () => {
  it("normalizes group names and produces Unicode-safe distinct group IDs", () => {
    expect(nukoBotGroupId("  Life chat ")).toBe("life-chat");
    expect(nukoBotGroupId("Life\nchat")).toBe("life-chat");
    // Names up to 120 chars differing only past 80 chars stay distinct.
    const prefix85 = "a".repeat(85);
    expect(nukoBotGroupId(`${prefix85}-alpha`)).not.toBe(nukoBotGroupId(`${prefix85}-beta`));
    expect(nukoBotGroupId("運用")).not.toBe(nukoBotGroupId("会計"));
    expect(nukoBotGroupId("運用")).toBe(nukoBotGroupId("運用"));

    expect(nukoNormalizeGroupName("  Life\n  chat \t")).toBe("Life chat");
    expect(nukoNormalizeGroupName("   ")).toBeNull();
    expect(nukoNormalizeGroupName("a".repeat(NUKO_BOT_GROUP_NAME_MAX_LENGTH + 1))).toBeNull();
  });

  it("resolves @mentions to the longest matching roster name without prefix collisions", () => {
    const members = [nico, miami, miamiShort];
    const addressed = nukoFindAddressedMemberKeys(
      "Hey @Miami Web AI, please verify the staging toggle.",
      members,
    );
    expect([...addressed]).toEqual([miamiKey]);

    const shortAddressed = nukoFindAddressedMemberKeys("Hey @Miami, check this.", members);
    expect([...shortAddressed]).toEqual([
      nukoBotGroupMemberKey(miamiShort.threadId, miamiShort.environmentId),
    ]);
    expect(nukoFindAddressedMemberKeys("email@Miami.com should not match", members).size).toBe(0);

    // When Miami Web AI quotes "@Miami Web AI", it must not fall through and wake "Miami".
    const selfQuote = nukoSelectGroupRecipients({
      callerKey: miamiKey,
      members,
      message: "Replying as @Miami Web AI: staging is green.",
      incoming: {
        lastSpeakerKey: nicoKey,
        hop: 0,
        recentSpeakers: [
          nicoKey,
          nukoBotGroupMemberKey(miamiShort.threadId, miamiShort.environmentId),
        ],
      },
    });
    expect(selfQuote.wake).toEqual([]);
    expect(selfQuote.recordOnly.map((m) => m.name)).toEqual(["Nico", "Miami"]);
  });

  it("wakes all other members on a fresh post and guards against 2-Bot and 3-Bot reply loops", () => {
    const members = [nico, jwc, miami];

    // Fresh post from Nico wakes both JWC and Miami Web AI at hop 0.
    const fresh = nukoSelectGroupRecipients({
      callerKey: nicoKey,
      members,
      message: "Let's plan the Sunday stream.",
      incoming: null,
    });
    expect(fresh.hop).toBe(0);
    expect(fresh.capReached).toBe(false);
    expect(fresh.wake.map((m) => m.name)).toEqual(["JWC", "Miami Web AI"]);
    expect(fresh.recordOnly).toEqual([]);

    // JWC replies without @-mentioning Nico: Nico gets a passive record only, Miami Web AI wakes.
    const hop1 = nukoSelectGroupRecipients({
      callerKey: jwcKey,
      members,
      message: "Sunday at 10am works on my side.",
      incoming: { lastSpeakerKey: nicoKey, hop: 0, recentSpeakers: fresh.recentSpeakers },
    });
    expect(hop1.hop).toBe(1);
    expect(hop1.wake.map((m) => m.name)).toEqual(["Miami Web AI"]);
    expect(hop1.recordOnly.map((m) => m.name)).toEqual(["Nico"]);

    // Miami Web AI replies without @-mentioning anyone: both Nico and JWC already spoke -> no wakes!
    const hop2 = nukoSelectGroupRecipients({
      callerKey: miamiKey,
      members,
      message: "Stream key is ready too.",
      incoming: { lastSpeakerKey: jwcKey, hop: 1, recentSpeakers: hop1.recentSpeakers },
    });
    expect(hop2.hop).toBe(2);
    expect(hop2.wake).toEqual([]);
    expect(hop2.recordOnly.map((m) => m.name)).toEqual(["Nico", "JWC"]);

    // Explicit @Nico follow-up wakes Nico (and records passively on JWC).
    const addressed = nukoSelectGroupRecipients({
      callerKey: miamiKey,
      members,
      message: "@Nico can you confirm the title?",
      incoming: { lastSpeakerKey: jwcKey, hop: 1, recentSpeakers: hop1.recentSpeakers },
    });
    expect(addressed.wake.map((m) => m.name)).toEqual(["Nico"]);
    expect(addressed.recordOnly.map((m) => m.name)).toEqual(["JWC"]);

    // Past the hard hop ceiling, even @Nico wakes nobody (record-only safety stop).
    const capped = nukoSelectGroupRecipients({
      callerKey: jwcKey,
      members,
      message: "@Nico one more thing!",
      incoming: {
        lastSpeakerKey: nicoKey,
        hop: NUKO_BOT_GROUP_MAX_HOPS,
        recentSpeakers: [nicoKey],
      },
    });
    expect(capped.capReached).toBe(true);
    expect(capped.wake).toEqual([]);
    expect(capped.recordOnly.map((m) => m.name)).toEqual(["Nico", "Miami Web AI"]);
  });
});
