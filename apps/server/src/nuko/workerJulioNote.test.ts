import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

import { nukoWorkerJulioLine } from "./workerJulioNote.ts";

const message = (fields: Partial<OrchestrationV2ConversationMessage>) =>
  ({
    createdBy: "user",
    creationSource: "web",
    text: "",
    ...fields,
  }) as OrchestrationV2ConversationMessage;

describe("nukoWorkerJulioLine", () => {
  it("quotes what Julio typed to the worker in that turn", () => {
    expect(nukoWorkerJulioLine([message({ text: "Too long.\nJust the titles." })])).toBe(
      '\n  Julio wrote to it in that turn: "Too long. Just the titles."',
    );
  });

  it("keeps a correction Julio steered in before a later message", () => {
    expect(
      nukoWorkerJulioLine([
        message({ text: "Too long again." }),
        message({ text: "Also check CI." }),
      ]),
    ).toBe('\n  Julio wrote to it in that turn: "Too long again." then "Also check CI."');
  });

  it("says nothing when the turn came from the Bot or the server", () => {
    expect(
      nukoWorkerJulioLine([
        message({ text: "Fix the build.", senderThreadId: "bot-1" as never }),
        message({ text: "Started.", creationSource: "server" }),
      ]),
    ).toBe("");
  });
});
