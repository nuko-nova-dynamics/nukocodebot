import type { ThreadId } from "@t3tools/contracts/baseSchemas";

const escapeId = (threadId: ThreadId) =>
  threadId.replace(
    /[^A-Za-z0-9_-]/gu,
    (char) => `~${char.codePointAt(0)!.toString(16).padStart(2, "0")}`,
  );

export const memoryFolderName = (threadId: ThreadId) => `thread-${escapeId(threadId)}`;
