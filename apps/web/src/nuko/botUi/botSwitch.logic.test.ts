import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  type NukoPendingSwitch,
  nukoAnswerSwitch,
  nukoDropSwitch,
  nukoHoldSwitch,
  nukoSwitchCheck,
} from "./botSwitch.logic";

const claude = ProviderInstanceId.make("claude");
const pick = (threadKey: string, id = 1): NukoPendingSwitch => ({
  threadKey,
  id,
  instanceId: claude,
  provider: "Claude",
  apply: () => {},
  answer: null,
});
const allReady = {
  environmentId: EnvironmentId.make("environment"),
  checkedAt: "2026-03-17T19:12:28.000Z",
  driver: "claudeAgent",
  providerInstanceId: claude,
  checks: [],
  refusal: null,
  choices: { skills: [], mcpServers: [] },
};

describe("a Bot's held model switch", () => {
  it("takes an answer only from the check made for it, so an earlier pick's all-ready answer never applies a later pick", () => {
    let held = nukoHoldSwitch(new Map(), pick("bot", 1));
    held = nukoHoldSwitch(held, pick("bot", 2));
    held = nukoAnswerSwitch(held, "bot", 1, { _tag: "checked", inspection: allReady });
    const later = held.get("bot")!;
    expect(later.answer).toBeNull();
    expect(nukoSwitchCheck(later)).toBeNull();
    held = nukoAnswerSwitch(held, "bot", 2, { _tag: "checked", inspection: allReady });
    expect(nukoSwitchCheck(held.get("bot")!)).toBe(allReady);
  });

  it("belongs to its own thread: another composer's pick and an older pick's end leave it held", () => {
    const bot = pick("bot");
    let held = nukoHoldSwitch(new Map(), bot);
    held = nukoDropSwitch(held, "side-chat");
    expect(held.get("bot")).toBe(bot);
    const newer = pick("bot", 2);
    held = nukoHoldSwitch(held, newer);
    expect(nukoDropSwitch(held, "bot", bot).get("bot")).toBe(newer);
    expect(nukoDropSwitch(held, "bot", newer).has("bot")).toBe(false);
  });
});
