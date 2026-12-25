/** Shared fixtures for botWakeBatch.test.ts and its moved regression tests. */
import { ThreadId } from "@t3tools/contracts/baseSchemas";

export const bot = ThreadId.make("bot");

export const wake = (key: string) => ({
  key,
  text: `Watch update ${key}.`,
  notification: {
    source: { kind: "system" as const },
    outcome: "completed" as const,
    summary: key,
  },
});
