import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import type { MemoryEngine } from "./engines.ts";
import { nukoPrepareTurnPrompt } from "./turnMemory.ts";

const recall = vi.hoisted(() => ({ queries: [] as string[] }));

vi.mock(import("./BotMemory.ts"), async (original) => {
  const { succeed } = await import("effect/Effect");
  const engine: MemoryEngine = {
    name: "hindsight",
    recall: (_scope, query) => {
      recall.queries.push(query);
      return succeed({
        groups: [[{ engine: "hindsight", memory: "own", text: "Acme ships on Fridays." }]],
        unavailable: [],
        down: false,
      });
    },
  };
  return { ...(await original()), memoryEngines: () => [engine] };
});

const bot = {
  id: ThreadId.make("bot-skill-mention"),
  lineage: { parentThreadId: null },
  botConfig: { enabled: true, muteChildren: false },
} as never;

const prepare = (text: string) =>
  nukoPrepareTurnPrompt(
    bot,
    false,
    {
      id: `msg-${text}` as never,
      role: "user",
      text,
      runId: null,
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: undefined,
      senderThreadId: undefined,
      linkedSender: undefined,
    },
    [],
    text,
    undefined,
    undefined,
    "claudeAgent",
  ).pipe(Effect.map((prepared) => prepared.text));

it.effect("recalls no memory into a Claude turn that names a `$skill`", () =>
  Effect.gen(function* () {
    const plain = "When does the Acme release go out this month?";
    expect(yield* prepare(plain)).toContain("Acme ships on Fridays.");
    expect(recall.queries).toHaveLength(1);

    for (const text of [
      "When does the Acme release go out this month? $release-notes",
      "When does the Acme release go out this month? $DEPLOY",
    ]) {
      expect(yield* prepare(text)).toBe(text);
    }
    expect(recall.queries).toHaveLength(1);
  }),
);
