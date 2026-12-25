import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  activeConstitutionStore,
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../constitution/store.ts";
import * as BotMemory from "../memory/BotMemory.ts";
import { graphitiFixture } from "../memory/graphiti.testkit.ts";
import { makeTurnMemory } from "../memory/turnMemory.ts";
import * as NukoBotChat from "./BotChatService.ts";

const botId = ThreadId.make("bot-rule-owner");
const otherBot = ThreadId.make("bot-rule-reader");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const job = "Look after acme/web.\n";
const inForce = "Sign website replies with the team name.";
const lookalike = "Keep website replies to three lines plus a link.";
const question = "How should I write website replies?";

const sharedRules = Effect.gen(function* () {
  resetConstitutionStoreForTest();
  const graphiti = yield* graphitiFixture;
  graphiti.facts.set("nuko-shared", []);
  graphiti.facts.set(`nuko-bot-${otherBot}`, []);
  const settings = { graphiti: graphiti.config };
  const memory = BotMemory.make(settings, () => Effect.succeed(bot), {
    background: (write) => write,
  });
  const layer = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make(settings)).pipe(
    Layer.provide(Layer.succeed(BotMemory.BotMemory, memory)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rule-copies-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const approve = Effect.fnUntraced(function* (base: string, proposed: string) {
    const chat = yield* NukoBotChat.NukoBotChat;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const file = path.join(baseDir, "bots", BotService.memoryFolderName(botId), "preferences.md");
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, base);
    const proposalId = yield* chat.propose({
      botThreadId: botId,
      base,
      proposed,
      reason: "",
      forAllBots: true,
    });
    const card = yield* chat.decide({
      threadId: botId,
      proposalId,
      decision: "update",
      sharedMemory: true,
    });
    assert.deepInclude(card, { status: "applied" });
  });

  const recalled = Effect.gen(function* () {
    const turn = yield* makeTurnMemory(settings, { background: (write) => write })(
      otherBot,
      {
        id: MessageId.make("ask"),
        role: "user",
        text: question,
        runId: null,
        streaming: false,
        createdBy: "user",
        creationSource: "web",
      },
      [],
      question,
    );
    const { matches } = yield* memory.recall(otherBot, question);
    return { turn, found: matches.map(({ text }) => text).join("\n") };
  });
  const recalledOnLinkedMachine = Effect.suspend(() => {
    const here = activeConstitutionStore();
    setConstitutionStoreForTest(createConstitutionStore());
    return recalled.pipe(Effect.ensuring(Effect.sync(() => setConstitutionStoreForTest(here))));
  });
  const untilSaved = (rules: ReadonlyArray<string>) =>
    Effect.promise(async () => {
      const isSaved = (rule: string) => graphiti.episodes.some(({ body }) => body.includes(rule));
      while (!rules.every(isSaved)) await graphiti.nextEpisode();
    });

  return { graphiti, memory, layer, approve, recalled, recalledOnLinkedMachine, untilSaved };
});

it.live.each([
  { name: "one line", rules: ["Keep website replies to three lines."] },
  {
    name: "several lines",
    rules: ["Keep website replies to three lines.", "Never put prices in website replies."],
  },
])("a rule taken back for every Bot leaves every Bot's next turn ($name)", ({ rules }) =>
  Effect.gen(function* () {
    const { memory, layer, approve, recalled, recalledOnLinkedMachine, untilSaved } =
      yield* sharedRules;
    yield* Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      yield* memory.share(otherBot, lookalike, "bots-own-save");
      const kept = `${job}${inForce}\n`;
      const withRules = `${kept}${rules.join("\n")}\n`;
      yield* approve(job, withRules);
      yield* untilSaved([inForce, ...rules]);
      const before = yield* recalledOnLinkedMachine;
      for (const rule of rules) assert.include(before.turn, rule);

      yield* approve(withRules, kept);
      const onlyRulesGone = (bot: { readonly turn: string; readonly found: string }) => {
        for (const text of [bot.turn, bot.found]) {
          for (const rule of rules) assert.notInclude(text, rule);
          assert.include(text, lookalike);
        }
      };
      onlyRulesGone(yield* recalled);
      yield* chat.forgetRetiredRules;
      const linked = yield* recalledOnLinkedMachine;
      onlyRulesGone(linked);
      assert.include(linked.turn, inForce);
      assert.include(linked.found, inForce);
    }).pipe(Effect.provide(layer));
  }),
);

it.live("a rule taken back while the memory service is down is removed once it answers", () =>
  Effect.gen(function* () {
    const { graphiti, layer, approve, recalled, recalledOnLinkedMachine, untilSaved } =
      yield* sharedRules;
    const rule = "Keep website replies to three lines.";
    yield* Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const kept = `${job}${inForce}\n`;
      yield* approve(job, `${kept}${rule}\n`);
      yield* untilSaved([inForce, rule]);

      graphiti.setMode("down");
      yield* approve(`${kept}${rule}\n`, kept);
      yield* chat.forgetRetiredRules;
      graphiti.setMode("up");
      const beforeRetry = yield* recalled;
      assert.notInclude(beforeRetry.turn, rule);
      assert.notInclude(beforeRetry.found, rule);

      yield* chat.forgetRetiredRules;
      const linked = yield* recalledOnLinkedMachine;
      assert.notInclude(linked.turn, rule);
      assert.include(linked.turn, inForce);
    }).pipe(Effect.provide(layer));
  }),
);
