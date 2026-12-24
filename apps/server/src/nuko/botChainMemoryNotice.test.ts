import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoMemoryReadChain, nukoNewBotNote } from "./botChain.ts";

// This machine may have a memory engine in its env; the test needs one without.
vi.mock("./memory/config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./memory/config.ts")>();
  return { ...actual, configuredSettings: {} };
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
    assert.match(read.sharedMemory ?? "", /^Off on this machine.*t3_bot_note_write/u);
    assert.isUndefined(read.name);
  }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
);

it.effect("tells a Bot without instructions what is left to do, and nobody else", () =>
  Effect.gen(function* () {
    const note = (
      preferences: string,
      reader: ThreadId | undefined,
      botConfig: Record<string, unknown> = {},
    ) =>
      nukoNewBotNote(threadId, preferences, {
        getThreadShell: () =>
          Effect.succeed({
            id: threadId,
            title: "Bot",
            lineage: { parentThreadId: null },
            botConfig: { enabled: true, muteChildren: false, ...botConfig },
          } as never),
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: reader === undefined ? undefined : ({ threadId: reader } as never),
        }),
        Effect.map(({ newBot }: { readonly newBot?: string }) => newBot),
      );
    const fresh = yield* note("\n", threadId);
    assert.include(fresh, "t3_bot_avatar_set");
    assert.include(fresh, "what to call you");
    const picked = yield* note("", threadId, { named: true, avatarPicked: true });
    assert.include(picked, "t3_bot_preferences_append");
    assert.notInclude(picked, "t3_bot_avatar_set");
    assert.notInclude(picked, "what to call you");
    assert.isUndefined(yield* note("Look after acme/web.", threadId));
    assert.isUndefined(yield* note("", ThreadId.make("thread:heartbeat-run")));
  }),
);
