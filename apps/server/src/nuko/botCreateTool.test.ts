import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nukoIsJulioMessage } from "./botCreateTool.ts";

describe("t3_bot_create", () => {
  it("counts only a message Julio typed as one that may create a Bot", () => {
    expect(nukoIsJulioMessage({ createdBy: "user" })).toBe(true);
    expect(nukoIsJulioMessage({ createdBy: "agent" })).toBe(false);
    expect(
      nukoIsJulioMessage({ createdBy: "user", senderThreadId: ThreadId.make("bot-ada") }),
    ).toBe(false);
  });
});
