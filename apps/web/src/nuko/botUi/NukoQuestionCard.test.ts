import { describe, expect, it, vi } from "vite-plus/test";

import { nukoSendAsAnswer } from "./NukoQuestionCard";

const draftTarget = { environmentId: "env", threadId: "bot" } as never;

const sendWith = (typedFor: boolean) => {
  const answer = vi.fn(async () => true);
  const send = vi.fn();
  const preventDefault = vi.fn();
  return {
    answer,
    send,
    preventDefault,
    run: nukoSendAsAnswer({
      questionId: "card-b",
      draftTarget,
      promptRef: { current: "Only after the release." },
      composerRef: { current: null } as never,
      answer,
      typedFor: () => typedFor,
      send,
      event: { preventDefault },
    }),
  };
};

describe("sending the composer's words while a card waits", () => {
  // Codex round 1 on the rework: words typed for card A answered card B once A closed elsewhere.
  it("goes out as an ordinary message when the words were typed for another card", async () => {
    const other = sendWith(false);
    await other.run;
    expect(other.answer).not.toHaveBeenCalled();
    expect(other.send).toHaveBeenCalledTimes(1);
    expect(other.preventDefault).not.toHaveBeenCalled();

    const same = sendWith(true);
    await same.run;
    expect(same.answer).toHaveBeenCalledWith("card-b", "Only after the release.");
    expect(same.send).not.toHaveBeenCalled();
  });
});
