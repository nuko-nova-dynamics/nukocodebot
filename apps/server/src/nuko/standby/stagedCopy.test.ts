import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { type CopyRequest } from "./peerCopy.ts";
import { assembleCopy, stageChunk } from "./stagedCopy.ts";

const chunk = (index: number, text: string, revision = 1) =>
  ({
    op: "chunk",
    home: EnvironmentId.make("home"),
    standby: EnvironmentId.make("standby"),
    bot: ThreadId.make("bot"),
    enrollmentId: "test-enrollment-0000000000",
    revision,
    total: 2,
    index,
    text,
  }) satisfies CopyRequest;

describe("standby copy staging", () => {
  it("applies only a complete revision, including a retried chunk", () => {
    const last = stageChunk(undefined, chunk(1, "world"), 1);
    expect(assembleCopy(last, 1, 2)).toBeUndefined();
    expect(stageChunk(last, chunk(1, "other"), 3)).toBeUndefined();
    expect(stageChunk(last, chunk(1, "world"), 4)).toBe(last);
    const complete = stageChunk(last, chunk(0, "hello "), 5);
    expect(assembleCopy(complete, 1, 5)).toBe("hello world");
  });

  it("keeps only the newer version in progress and expires incomplete transfers", () => {
    const first = stageChunk(undefined, chunk(0, "old"), 1);
    const second = stageChunk(first, chunk(0, "new", 2), 2);
    expect(stageChunk(second, chunk(1, "old"), 3)).toBeUndefined();
    expect(assembleCopy(second, 1, 3)).toBeUndefined();
    const complete = stageChunk(second, chunk(1, " text", 2), 4);
    expect(assembleCopy(complete, 2, 4)).toBe("new text");
    expect(assembleCopy(complete, 2, 300_002)).toBeUndefined();
  });
});
