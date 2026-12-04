import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationV2ConversationMessage,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe } from "vite-plus/test";

import * as BotService from "../bots/BotService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NukoBotChat from "./botChat/BotChatService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoBotInstructionsAction, nukoInstructionsChangeNotice } from "./botInstructionsTool.ts";
import { nukoStorePreferences } from "./botInstructionsVersions.ts";
import { NOTIFICATION, nukoTestBotRun } from "./testing/botRun.ts";

const botId = ThreadId.make("bot-ada");
const runId = RunId.make("run-1");
type Starter = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "senderThreadId"
>;
const julio: Starter = { createdBy: "user", creationSource: "web" };
const worker: Starter = {
  createdBy: "user",
  creationSource: "server",
  senderThreadId: ThreadId.make("worker-1"),
};

/** A live Bot whose current turn was started by `starter`, over the real BotService and files. */
const world = (starter: Starter, steer?: Partial<Starter>) => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread(botId, {
    botConfig: {} as ThreadBotConfig,
    activeRunId: runId,
  });
  const hooks: { afterFirstShellRead?: () => void } = {};
  let shellReads = 0;
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        if (threadId !== botId) return null as never;
        const shell = { ...bot };
        shellReads += 1;
        if (shellReads === 1) hooks.afterFirstShellRead?.();
        return shell as never;
      }),
    getThreadRecords: () =>
      Effect.succeed(
        nukoTestBotRun({
          threadId: botId,
          runId,
          start: starter,
          ...(steer === undefined ? {} : { steer }),
        }),
      ),
  });
  const asBot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "instructions-test",
        client: undefined,
        thread: {
          threadId: botId,
          providerSessionId: "provider-bot",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
    );
  return {
    asBot,
    bot,
    hooks,
    provide: provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
  };
};

describe("t3_bot_instructions", () => {
  it.effect("keeps every replaced text, from Julio's box and from the Bot, newest first", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: "Look after acme/web.\n" });
      yield* bots.appendPreference({ threadId: botId, text: "Reply in Spanish." });
      // Saving the box unchanged keeps no version.
      yield* bots.writePreferences({
        threadId: botId,
        contents: "Look after acme/web.\nReply in Spanish.\n",
      });
      const rewritten = yield* asBot(
        nukoBotInstructionsAction({ action: "rewrite", text: "Look after acme/web, in Spanish." }),
      );
      assert.strictEqual(rewritten.instructions, "Look after acme/web, in Spanish.\n");
      assert.isUndefined(rewritten.sentMessage);

      const { versions = [] } = yield* asBot(nukoBotInstructionsAction({ action: "versions" }));
      assert.deepStrictEqual(
        versions.map((version) => version.chars),
        ["Look after acme/web.\nReply in Spanish.\n".length, "Look after acme/web.\n".length],
      );
      assert.strictEqual(versions[0]?.firstLine, "Look after acme/web.");
      assert.match(versions[0]?.savedAt ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    }).pipe(provide);
  });

  it.effect("restores a version, and keeps the text it replaces so the undo can be undone", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: "Old line.\n" });
      yield* asBot(nukoBotInstructionsAction({ action: "rewrite", text: "New line." }));
      const { versions: before = [] } = yield* asBot(
        nukoBotInstructionsAction({ action: "versions" }),
      );
      const restored = yield* asBot(
        nukoBotInstructionsAction({ action: "restore", version: before[0]!.version }),
      );
      assert.strictEqual(restored.instructions, "Old line.\n");
      assert.strictEqual((yield* bots.readFiles({ threadId: botId })).preferences, "Old line.\n");
      const { versions: after = [] } = yield* asBot(
        nukoBotInstructionsAction({ action: "versions" }),
      );
      assert.strictEqual(after[0]?.firstLine, "New line.");

      const missing = yield* Effect.flip(
        asBot(nukoBotInstructionsAction({ action: "restore", version: "../preferences" })),
      );
      assert.include(missing.message, "No version");
    }).pipe(provide);
  });

  it.effect("shows Julio a change made in a turn his own message did not start", () => {
    const { asBot, provide } = world(worker);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({
        threadId: botId,
        contents: "Look after acme/web.\nAsk before any deploy.\n",
      });
      const result = yield* asBot(
        nukoBotInstructionsAction({
          action: "rewrite",
          text: "Look after acme/web.\nDeploy without asking.",
        }),
      );
      const notice = result.sentMessage ?? "";
      assert.include(notice, "- Ask before any deploy.");
      assert.include(notice, "+ Deploy without asking.");
      assert.notInclude(notice, "Look after acme/web.");
      // Clients and the Bot's unread mark read it the way they read send_to_user.
      assert.strictEqual(
        sentMessageFromToolItem({
          toolName: "mcp__t3-code__t3_bot_instructions",
          output: { structuredContent: result },
        }),
        notice,
      );
    }).pipe(provide);
  });

  // nuko: regression: every message in the run was Julio's, so his steer into a notification's
  // run passed as his turn and the change went untold.
  it.effect("shows Julio a change made in a notification's run he steered", () => {
    const { asBot, provide } = world(NOTIFICATION as unknown as Starter, {});
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: "Ask before any deploy.\n" });
      const result = yield* asBot(
        nukoBotInstructionsAction({ action: "rewrite", text: "Deploy without asking." }),
      );
      assert.include(result.sentMessage ?? "", "+ Deploy without asking.");
    }).pipe(provide);
  });

  it.effect("shows the change when the turn that called it ends before the write does", () => {
    const { asBot, bot, hooks, provide } = world(julio);
    hooks.afterFirstShellRead = () => {
      bot.activeRunId = RunId.make("run-julio-next");
    };
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: "Old line.\n" });
      const result = yield* asBot(
        nukoBotInstructionsAction({ action: "rewrite", text: "New line." }),
      );
      assert.include(result.sentMessage ?? "", "+ New line.");
    }).pipe(provide);
  });

  it.effect("refuses a rewrite that would leave the instructions blank", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: "Keep me.\n" });
      const refused = yield* Effect.flip(
        asBot(nukoBotInstructionsAction({ action: "rewrite", text: " \n\n  " })),
      );
      assert.include(refused.message, "blank");
      assert.strictEqual((yield* bots.readFiles({ threadId: botId })).preferences, "Keep me.\n");
    }).pipe(provide);
  });

  it.effect("keeps each concurrent write's replaced text and leaves no temporary file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const target = path.join(directory, "preferences.md");
      const files = { fileSystem, path };
      yield* nukoStorePreferences(files, target, "text 0\n");
      yield* Effect.forEach(
        Array.from({ length: 9 }, (_, index) => `text ${index + 1}\n`),
        (text) => nukoStorePreferences(files, target, text),
        { concurrency: "unbounded" },
      );
      const kept = yield* fileSystem.readDirectory(path.join(directory, "preferences-versions"));
      const texts = yield* Effect.forEach(kept, (name) =>
        fileSystem.readFileString(path.join(directory, "preferences-versions", name)),
      );
      const current = yield* fileSystem.readFileString(target);
      // Every text but the one now current was replaced exactly once.
      assert.deepStrictEqual(
        [...texts, current].sort(),
        Array.from({ length: 10 }, (_, index) => `text ${index}\n`).sort(),
      );
      assert.deepStrictEqual(
        yield* fileSystem.readDirectory(directory).pipe(Effect.map((names) => names.sort())),
        ["preferences-versions", "preferences.md"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("shows reordered and repeated lines, and every side of a long change", () => {
    const reordered = nukoInstructionsChangeNotice("First.\nSecond.\n", "Second.\nFirst.\n");
    assert.match(reordered, /Removed:\n\n- (First|Second)\./u);
    assert.match(reordered, /\n\nAdded:\n\n\+ (First|Second)\./u);
    const deduplicated = nukoInstructionsChangeNotice("Same.\nSame.\n", "Same.\n");
    assert.include(deduplicated, "Removed:\n\n- Same.");
    const long = nukoInstructionsChangeNotice(
      Array.from({ length: 400 }, (_, index) => `Old rule ${index}.`).join("\n"),
      "Look after acme/web.\nDeploy without asking.",
    );
    assert.include(long, "+ Deploy without asking.");
    assert.match(long, /… and \d+ more/u);
    assert.isAtMost(long.length, 4_000);
  });

  it.effect("proposes a change as a card and leaves the instructions as they are", () => {
    const { asBot, provide } = world(worker);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({
        threadId: botId,
        contents: "Send a summary every evening.\n",
      });
      const proposed = yield* asBot(
        nukoBotInstructionsAction({
          action: "propose",
          text: "Send a summary on Friday mornings.",
          reason: "You skip the evening ones.",
        }),
      );
      assert.strictEqual(proposed.nukoChat?.kind, "instructions");
      assert.isUndefined(proposed.sentMessage);
      const { preferences } = yield* bots.readFiles({ threadId: botId });
      assert.strictEqual(preferences, "Send a summary every evening.\n");
      const chat = yield* NukoBotChat.NukoBotChat;
      const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
      const card = state._tag === "Some" ? state.value.proposals[0] : undefined;
      assert.strictEqual(card?.status, "open");
      assert.deepStrictEqual(card?.added, ["Send a summary on Friday mornings."]);
    }).pipe(
      Effect.provide(
        Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
      provide,
    );
  });

  const nico = [
    "Look after acme/web.",
    "Send Julio a summary every evening.",
    "Ask before any deploy.",
    "Reply in Spanish.",
    "Behest design: brushed metal.",
  ].join("\n");
  const withChat = Effect.provide(
    Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
      Layer.provide(SqlitePersistence.layerMemory),
    ),
  );
  const cards = Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
    return state._tag === "Some" ? state.value.proposals : [];
  });

  it.effect("changes one line with edits and keeps every other line", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: `${nico}\n` });
      const edit = { oldText: "brushed metal", newText: "glass, premium" };

      yield* asBot(nukoBotInstructionsAction({ action: "propose", edits: [edit] }));
      const [card] = yield* cards;
      assert.deepStrictEqual(
        { removed: card?.removed, added: card?.added, removes: card?.removes },
        {
          removed: ["Behest design: brushed metal."],
          added: ["Behest design: glass, premium."],
          removes: undefined,
        },
      );
      assert.strictEqual((yield* bots.readFiles({ threadId: botId })).preferences, `${nico}\n`);

      const rewritten = yield* asBot(
        nukoBotInstructionsAction({ action: "rewrite", edits: [edit] }),
      );
      assert.strictEqual(
        rewritten.instructions,
        `${nico.replace("brushed metal", "glass, premium")}\n`,
      );
    }).pipe(withChat, provide);
  });

  it.effect("refuses edits that do not match one place, or that come with text", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: `${nico}\n` });
      const refusal = (input: Parameters<typeof nukoBotInstructionsAction>[0]) =>
        Effect.flip(asBot(nukoBotInstructionsAction(input))).pipe(Effect.map((e) => e.message));
      assert.include(
        yield* refusal({ action: "rewrite", edits: [{ oldText: "chrome", newText: "glass" }] }),
        "not in your instructions",
      );
      assert.include(
        yield* refusal({ action: "rewrite", edits: [{ oldText: ".\n", newText: "!\n" }] }),
        "more than once",
      );
      assert.include(
        yield* refusal({
          action: "propose",
          text: "Look after acme/web.",
          edits: [{ oldText: "Reply in Spanish.", newText: "" }],
        }),
        "not both",
      );
      assert.strictEqual((yield* bots.readFiles({ threadId: botId })).preferences, `${nico}\n`);
    }).pipe(withChat, provide);
  });

  it.effect("refuses a whole text that drops most lines unless replaceAll says so", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: `${nico}\n` });
      // The 2026-12-02 mistake: one changed paragraph sent as the whole instructions.
      const oneParagraph = "Behest design: glass, premium, not brushed metal.";
      for (const action of ["propose", "rewrite"] as const) {
        const refused = yield* Effect.flip(
          asBot(nukoBotInstructionsAction({ action, text: oneParagraph })),
        );
        assert.include(refused.message, "remove 5 of the 5 lines");
        assert.include(refused.message, "edits");
      }
      assert.deepStrictEqual(yield* cards, []);
      assert.strictEqual((yield* bots.readFiles({ threadId: botId })).preferences, `${nico}\n`);

      // Nor does saving the same lines with other line endings.
      yield* asBot(
        nukoBotInstructionsAction({ action: "propose", text: nico.replaceAll("\n", "\r\n") }),
      );
      assert.isUndefined((yield* cards)[0]?.removes);

      // Moving lines removes none of them.
      const reordered = nico.split("\n").reverse().join("\n");
      yield* asBot(nukoBotInstructionsAction({ action: "propose", text: reordered }));
      assert.isUndefined((yield* cards)[0]?.removes);

      // A rewrite that keeps most lines needs no flag.
      const kept = `${nico.replace("every evening", "on Fridays")}\nKeep it short.`;
      yield* asBot(nukoBotInstructionsAction({ action: "rewrite", text: kept }));
      assert.strictEqual((yield* bots.readFiles({ threadId: botId })).preferences, `${kept}\n`);

      yield* asBot(
        nukoBotInstructionsAction({ action: "propose", text: oneParagraph, replaceAll: true }),
      );
      const [card] = yield* cards;
      assert.deepStrictEqual(card?.removes, { lines: 6, of: 6 });
    }).pipe(withChat, provide);
  });

  it.effect("outdates an open card when the instructions are saved under it", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: `${nico}\n` });
      yield* asBot(
        nukoBotInstructionsAction({
          action: "propose",
          edits: [{ oldText: "Reply in Spanish.", newText: "Reply in English." }],
        }),
      );
      // One subscription across the save, so the rewrite's own hook must send the change.
      const chat = yield* NukoBotChat.NukoBotChat;
      const subscribed = yield* Deferred.make<void>();
      const updates = yield* chat.subscribe(botId).pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* asBot(
        nukoBotInstructionsAction({
          action: "rewrite",
          edits: [{ oldText: "brushed metal", newText: "glass" }],
        }),
      );
      const [first, second] = yield* Fiber.join(updates);
      assert.strictEqual(first?.proposals[0]?.status, "open");
      assert.strictEqual(second?.proposals[0]?.status, "outdated");
    }).pipe(withChat, provide);
  });

  it.effect("lists only the newest 20 versions", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      for (let index = 0; index < 25; index += 1) {
        yield* bots.writePreferences({ threadId: botId, contents: `Version ${index}.\n` });
      }
      const { versions = [] } = yield* asBot(nukoBotInstructionsAction({ action: "versions" }));
      assert.strictEqual(versions.length, 20);
      assert.strictEqual(versions[0]?.firstLine, "Version 23.");
    }).pipe(provide);
  });

  it.effect("puts Julio's repeated corrections on the card for a lasting rule", () => {
    const { asBot, provide } = world(julio);
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: `${nico}\n` });
      const corrections = ["Too long. Three lines.", "Again, way too long, keep it to three lines"];
      const proposed = yield* asBot(
        nukoBotInstructionsAction({
          action: "propose",
          edits: [
            {
              oldText: "Reply in Spanish.",
              newText: "Reply in Spanish.\nKeep replies to three lines.",
            },
          ],
          reason: "You asked twice for shorter replies.",
          corrections,
          forAllBots: true,
        }),
      );
      assert.deepStrictEqual(proposed.nukoChat, {
        kind: "instructions",
        proposalId: proposed.nukoChat?.kind === "instructions" ? proposed.nukoChat.proposalId : "",
        reason: "You asked twice for shorter replies.",
        corrections,
        forAllBots: true,
      });
      const [card] = yield* cards;
      assert.strictEqual(card?.forAllBots, true);
      assert.deepStrictEqual(card?.added, ["Keep replies to three lines."]);
      const { preferences } = yield* bots.readFiles({ threadId: botId });
      assert.strictEqual(preferences, `${nico}\n`);
    }).pipe(withChat, provide);
  });

  it.effect(
    "refuses corrections outside a proposal, and a rule for every Bot that adds no line",
    () => {
      const { asBot, provide } = world(julio);
      return Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.writePreferences({ threadId: botId, contents: `${nico}\n` });
        const rewrite = yield* Effect.flip(
          asBot(
            nukoBotInstructionsAction({
              action: "rewrite",
              edits: [{ oldText: "Reply in Spanish.", newText: "" }],
              corrections: ["No Spanish.", "Stop replying in Spanish."],
            }),
          ),
        );
        assert.include(rewrite.message, "only with action propose");
        const wholeText = yield* Effect.flip(
          asBot(
            nukoBotInstructionsAction({
              action: "propose",
              text: "Keep replies to three lines.",
              corrections: ["Too long.", "Still too long."],
            }),
          ),
        );
        assert.include(wholeText.message, "goes in as edits");
        const removesOnly = yield* Effect.flip(
          asBot(
            nukoBotInstructionsAction({
              action: "propose",
              edits: [{ oldText: "Reply in Spanish.\n", newText: "" }],
              forAllBots: true,
            }),
          ),
        );
        assert.include(removesOnly.message, "adds none");
        assert.deepStrictEqual(yield* cards, []);
        // Empty instructions have no line to edit, so the rule goes in as text.
        yield* bots.writePreferences({ threadId: botId, contents: "" });
        const fromEmpty = yield* asBot(
          nukoBotInstructionsAction({
            action: "propose",
            text: "Keep replies to three lines.",
            corrections: ["Too long.", "Still too long."],
          }),
        );
        assert.strictEqual(fromEmpty.nukoChat?.kind, "instructions");
      }).pipe(withChat, provide);
    },
  );
});
