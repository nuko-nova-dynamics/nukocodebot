import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NukoBotChat from "./botChat/BotChatService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoBotInstructionsAction, nukoInstructionsChangeNotice } from "./botInstructionsTool.ts";
import {
  createConstitutionStore,
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "./constitution/store.ts";
import { swapNukoOwner } from "./owner.ts";
import { nukoSessionRulesFor } from "./sessionRules.ts";
import { nukoTestBotRun } from "./testing/botRun.ts";
import { TEST_OWNER } from "./testOwner.ts";

const botId = ThreadId.make("bot-ada");
const runId = RunId.make("run-1");
type Starter = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "senderThreadId"
>;
const owner: Starter = { createdBy: "user", creationSource: "web" };
const worker: Starter = {
  createdBy: "user",
  creationSource: "server",
  senderThreadId: ThreadId.make("worker-1"),
};

/** A live Bot whose current turn was started by `starter`, over the real BotService and files. */
const world = (starter: Starter | null, steer?: Partial<Starter>) => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread(botId, {
    botConfig: {} as ThreadBotConfig,
    activeRunId: runId,
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed((threadId === botId ? { ...bot } : null) as never),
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
    provide: provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
  };
};

describe("t3_bot_instructions", () => {
  it.effect("keeps every replaced text, from Alex's box and from the Bot, newest first", () => {
    const { asBot, provide } = world(owner);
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
    const { asBot, provide } = world(owner);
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

  it.effect("shows Alex a change made in a turn his own message did not start", () => {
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

  // nuko: regression: every message in the run was Alex's, so a run he only steered passed as his
  // turn and the change went untold.
  it.effect("shows Alex a change made in a run he only steered", () => {
    const { asBot, provide } = world(null, {});
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({ threadId: botId, contents: "Ask before any deploy.\n" });
      const result = yield* asBot(
        nukoBotInstructionsAction({ action: "rewrite", text: "Deploy without asking." }),
      );
      assert.include(result.sentMessage ?? "", "+ Deploy without asking.");
    }).pipe(provide);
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
    "Send Alex a summary every evening.",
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
    const { asBot, provide } = world(owner);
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

  it.effect("refuses a whole text that drops most lines unless replaceAll says so", () => {
    const { asBot, provide } = world(owner);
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
      assert.include(
        nukoInstructionsChangeNotice("First.\nSecond.\n", "Second.\nFirst.\n"),
        "I changed my instructions",
      );
    }).pipe(withChat, provide);
  });

  it.effect("a prompt shows the current file, each line marked as Alex's or the Bot's", () => {
    const { asBot, provide } = world(owner);
    const threadLineage = {
      rootThreadId: botId,
      parentThreadId: null,
      relationshipToParent: null,
    } as const;
    return Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const sql = yield* SqlClient.SqlClient;
      const start = Effect.gen(function* () {
        const store = yield* createHydratedConstitutionStore({ sql, baseDir });
        setConstitutionStoreForTest(store);
        return store;
      });
      const shown = nukoSessionRulesFor(botId, () =>
        Effect.succeed({
          id: botId,
          botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
          lineage: threadLineage,
          forkedFrom: null,
        }),
      ).pipe(
        Effect.map(
          (rules) =>
            rules?.split("## Bot Instructions (preferences.md)\n")[1]?.split("\n\n[End of")[0],
        ),
      );
      const store = yield* start;
      const bots = yield* BotService.BotService;
      yield* bots.writePreferences({
        threadId: botId,
        contents: "- Water the plants on Mondays.\n- Send the menu at noon.\n- Reply in French.\n",
      });

      yield* asBot(
        nukoBotInstructionsAction({
          action: "rewrite",
          edits: [{ oldText: "on Mondays", newText: "on Thursdays" }],
        }),
      );
      yield* bots.appendPreference({ threadId: botId, text: "- Sort receipts by date." });
      const afterBotEdits = [
        "- [Bot-saved] Water the plants on Thursdays.",
        "- [Alex] Send the menu at noon.",
        "- [Alex] Reply in French.",
        "- [Bot-saved] Sort receipts by date.",
      ].join("\n");
      assert.strictEqual(yield* shown, afterBotEdits);
      assert.isFalse(store.hasOwnerAttestedRule("Water the plants on Mondays.", botId));
      assert.isFalse(store.hasOwnerAttestedRule("Sort receipts by date.", botId));

      yield* start;
      assert.strictEqual(yield* shown, afterBotEdits);

      const { nukoChat } = yield* asBot(
        nukoBotInstructionsAction({
          action: "propose",
          edits: [
            { oldText: "Send the menu at noon.", newText: "Send the menu at eleven." },
            { oldText: "- Reply in French.\n", newText: "" },
          ],
        }),
      );
      assert(nukoChat?.kind === "instructions");
      yield* (yield* NukoBotChat.NukoBotChat).decide({
        threadId: botId,
        proposalId: nukoChat.proposalId,
        decision: "update",
      });
      assert.strictEqual(
        yield* shown,
        [
          "- [Bot-saved] Water the plants on Thursdays.",
          "- [Alex] Send the menu at eleven.",
          "- [Bot-saved] Sort receipts by date.",
        ].join("\n"),
      );
    }).pipe(Effect.ensuring(Effect.sync(() => resetConstitutionStoreForTest())), withChat, provide);
  });

  it.effect(
    "accepts a deletion-only forAllBots proposal that retires an attested shared rule",
    () => {
      const { asBot, provide } = world(owner);
      return Effect.gen(function* () {
        const store = createConstitutionStore();
        setConstitutionStoreForTest(store);
        yield* store.recordAttestedRule({
          scope: "shared",
          text: "Shared rule to retire",
          attestation: "owner_card_update",
        });
        const bots = yield* BotService.BotService;
        yield* bots.writePreferences({
          threadId: botId,
          contents: "Keep standing line A.\n- Shared rule to retire\n",
        });
        const result = yield* asBot(
          nukoBotInstructionsAction({
            action: "propose",
            text: "Keep standing line A.\n",
            forAllBots: true,
            reason: "Retire a shared rule",
          }),
        );
        assert.isTrue(
          result.nukoChat?.kind === "instructions" && result.nukoChat.forAllBots === true,
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => resetConstitutionStoreForTest())),
        withChat,
        provide,
      );
    },
  );
});
