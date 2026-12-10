import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoMemoryReadChain } from "./botChain.ts";

// This machine may have a memory engine in its env; the test needs one without.
vi.mock("./memory/config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./memory/config.ts")>();
  return { ...actual, nukoSharedMemoryNotice: () => actual.nukoSharedMemoryNotice({}) };
});

const threadId = ThreadId.make("thread:bot");
const threads = {
  getThreadShell: () =>
    Effect.succeed({
      id: threadId,
      title: "Bot",
      lineage: { parentThreadId: null },
      botConfig: { enabled: true, muteChildren: false },
    }),
} as unknown as ThreadManagementService.ThreadManagementService["Service"];
const bots = {
  otherBots: () => Effect.succeed([]),
} as unknown as BotService.BotService["Service"];
const scope = {
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  thread: undefined,
  client: undefined,
} satisfies McpInvocationContext.McpInvocationContext["Service"];

it.effect("says shared memory is off on a notes-only memory read", () =>
  Effect.gen(function* () {
    const read = yield* nukoMemoryReadChain(threadId, bots, threads, new Set(["notes"]));
    assert.strictEqual(
      read.sharedMemory,
      "Off on this machine. Keep lasting facts in your notes (t3_bot_note_write).",
    );
    assert.isUndefined(read.name);
  }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
);
