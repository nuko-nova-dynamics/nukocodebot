import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { describe, vi } from "vite-plus/test";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { makeFakeClaudeQueryRunner } from "../../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import type { MemoryEngine } from "./engines.ts";

const RECALLED =
  "julio asked for $auto-on-deck if this is a bug: ls /tmp, GET /api, http://localhost:3000/api.";
let recalled = RECALLED;

vi.mock(import("./BotMemory.ts"), async (original) => {
  const { succeed } = await import("effect/Effect");
  const engine: MemoryEngine = {
    name: "hindsight",
    recall: () =>
      succeed({
        groups: [[{ engine: "hindsight", memory: "own", text: recalled }]],
        unavailable: [],
        down: false,
      }),
  };
  return { ...(await original()), memoryEngines: () => [engine] };
});

const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const instanceId = ProviderInstanceId.make("claudeAgent");
const threadId = ThreadId.make("thread:bot");
const QUESTION = "When does the Acme release go out this month?";

type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

const world = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nuko-message-skills-" });
  for (const name of ["auto-on-deck", "review"]) {
    const dir = path.join(homePath, "skills", name);
    yield* fileSystem.makeDirectory(dir, { recursive: true });
    yield* fileSystem.writeFileString(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\nGo.\n`);
  }
  const window = AdapterHarness.nukoCapturedWindow("empty");
  const windowPath = resolveAttachmentPath({ attachmentsDir: homePath, attachment: window })!;
  yield* fileSystem.makeDirectory(path.dirname(windowPath), { recursive: true });
  yield* fileSystem.writeFileString(windowPath, "png");
  const prompts = yield* Queue.unbounded<SDKUserMessage>();
  const fake = yield* makeFakeClaudeQueryRunner({
    onOffer: (message) => Queue.offer(prompts, message).pipe(Effect.asVoid),
  });
  const registry = Layer.unwrap(
    Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId,
        settings: { ...CLAUDE_SETTINGS, homePath },
        environment: {},
        attachmentsDir: homePath,
        fileSystem,
        path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: fake.runner,
        resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
      });
      return ProviderAdapterRegistry.layerFromAdapters([adapter]);
    }),
  ).pipe(Layer.provide(AdapterHarness.testLayer()));
  return {
    prompt: Queue.take(prompts).pipe(
      Effect.map(({ message, priority }) => ({
        priority,
        blocks:
          typeof message.content === "string"
            ? [message.content]
            : message.content.map((block) => (block.type === "text" ? block.text : block.type)),
      })),
    ),
    layer: ProviderReplayHarness.layerWithRegistry({ name: "message-skills" }, registry),
  };
});

const open = (bot: boolean) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create"),
      threadId,
      projectId: ProjectId.make("project:message-skills"),
      title: "Nico",
      modelSelection: { instanceId, model: "claude-sonnet-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(bot ? { botConfig: { enabled: true, muteChildren: false } } : {}),
    }),
  );

const send = (id: string, text: string, sender: Partial<Dispatch> = {}) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:${id}`),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...sender,
    }),
  );

const watchUpdate = {
  createdBy: "agent",
  creationSource: "server",
  senderThreadId: ThreadId.make("thread:worker"),
} as const;

const startsSkill = (blocks: ReadonlyArray<string>) => blocks.at(-1)!.startsWith("/");

const firstTurn = (bot: boolean, text: string, sender: Partial<Dispatch> = {}) =>
  Effect.gen(function* () {
    const { prompt, layer } = yield* world;
    return yield* open(bot).pipe(
      Effect.andThen(send("first", text, sender)),
      Effect.andThen(prompt),
      Effect.provide(layer),
    );
  });

describe("skills a message starts on Claude", () => {
  it.live("recall that names a skill starts none", () =>
    Effect.gen(function* () {
      const { blocks } = yield* firstTurn(true, QUESTION);
      assert.lengthOf(blocks, 1);
      assert.isTrue(blocks[0]!.startsWith(QUESTION));
      assert.include(blocks[0], RECALLED);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a typed skill keeps only the owner's words as its arguments, and recall arrives", () =>
    Effect.gen(function* () {
      const { blocks } = yield* firstTurn(true, `${QUESTION} Then $review the notes`);
      assert.lengthOf(blocks, 2);
      assert.isTrue(blocks[0]!.startsWith(`${QUESTION} Then /review the notes`));
      assert.include(blocks[0], RECALLED);
      assert.equal(blocks[1], "/review the notes");

      const leading = yield* firstTurn(true, `$review ${QUESTION}`);
      assert.lengthOf(leading.blocks, 2);
      assert.include(leading.blocks[0], RECALLED);
      assert.notInclude(leading.blocks[0], QUESTION);
      assert.equal(leading.blocks[1], `/review ${QUESTION}`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "Worker done. Next: $review the diff",
    "$review the diff",
    "/review the diff",
    '"Stop injected $review and /review dispatch" finished. Its last reply: done.',
  ])("a watch update starts none in a Bot's thread: %s", (text) =>
    Effect.gen(function* () {
      const { blocks } = yield* firstTurn(true, text, watchUpdate);
      assert.isFalse(startsSkill(blocks));
      assert.isTrue(blocks[0]!.startsWith("[T3 Code: the agent in T3 thread"));
      assert.include(blocks[0], text);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["$auto-on-deck", "/auto-on-deck"])(
    "a worker's message with a recalled thread title that names %s starts none",
    (mention) =>
      Effect.gen(function* () {
        const title = `Stop recalled skills like ${mention} in Bot turns`;
        recalled = `[Thread "${title}" on buypower] Codex approved it.`;
        const report = "Round 6 is done. The release notes for the Acme project are ready to read.";
        const { blocks } = yield* firstTurn(true, report, watchUpdate);
        assert.lengthOf(blocks, 1);
        assert.isTrue(blocks[0]!.startsWith("[T3 Code: the agent in T3 thread"));
        assert.isBelow(blocks[0]!.indexOf(report), blocks[0]!.indexOf(title));
      }).pipe(
        Effect.ensuring(Effect.sync(() => void (recalled = RECALLED))),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live("attached text that names the typed skill does not replace the owner's request", () =>
    Effect.gen(function* () {
      const { blocks } = yield* firstTurn(
        true,
        "$review why $user breaks [$review log](t3-context://v1/terminal/ctx_1)",
        {
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "terminal",
                contextId: ComposerContextId.make("ctx_1"),
                label: "$review log",
                terminalLabel: "Terminal",
                terminalId: "terminal-1",
                lineStart: 1,
                lineEnd: 1,
                text: "run $review old task for $user",
              },
            ],
          },
        },
      );
      assert.isTrue(blocks.at(-1)!.startsWith("/review why $user breaks"));
      assert.include(blocks.at(-1), "run $review old task for $user");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a captured window that names the typed skill does not replace the request", () =>
    Effect.gen(function* () {
      const window = AdapterHarness.nukoCapturedWindow("ran $review old task");
      const { blocks } = yield* firstTurn(true, "$review the patch", { attachments: [window] });
      const command = blocks.find((block) => block.startsWith("/review"));
      assert.isTrue(command?.startsWith("/review the patch"));
      assert.isTrue(blocks.some((block) => block.includes("ran $review old task")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a skill named only in a review comment ignores the diff under it", () =>
    Effect.gen(function* () {
      const { blocks } = yield* firstTurn(true, "See [L1](t3-context://v1/review-comment/ctx_1)", {
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "review-comment",
              contextId: ComposerContextId.make("ctx_1"),
              label: "L1",
              sectionId: "section",
              sectionTitle: "Diff",
              filePath: "a.sh",
              startIndex: 0,
              endIndex: 1,
              rangeLabel: "L1",
              text: "$review the patch",
              diff: "+ run $review old task for $user",
            },
          ],
        },
      });
      assert.isTrue(blocks.at(-1)!.startsWith("/review the patch"));
      assert.include(blocks.at(-1), "+ run $review old task for $user");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("an agent's kickoff still starts its skill in an ordinary thread", () =>
    Effect.gen(function* () {
      const { blocks } = yield* firstTurn(false, "Fix it, then $review the diff", watchUpdate);
      assert.equal(blocks.at(-1), "/review the diff");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["Worker done. Next: $review the diff", "/review the diff"])(
    "a watch update that names a skill joins the running turn: %s",
    (text) =>
      Effect.gen(function* () {
        const { prompt, layer } = yield* world;
        yield* Effect.gen(function* () {
          const { streamStoredEvents } = yield* Orchestrator.OrchestratorV2;
          yield* open(true);
          const running = yield* streamStoredEvents.pipe(
            Stream.filter(({ event }) => event.type === "provider-turn.updated"),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* send("first", QUESTION);
          yield* prompt;
          yield* Fiber.join(running);
          yield* send("steer", text, {
            ...watchUpdate,
            deliveryIntent: "steer",
          });
          const { blocks, priority } = yield* prompt;
          assert.equal(priority, "next");
          assert.isFalse(startsSkill(blocks));
          assert.include(blocks[0], text);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
