// oxlint-disable effecttsgo/node-builtin-import -- Serve Hindsight responses on a loopback socket.
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as NodeHttp from "node:http";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  activeConstitutionStore,
  attachConstitutionStore,
  resetConstitutionStoreForTest,
} from "../constitution/store.ts";
import { BankDenied } from "../memory/banks.ts";
import * as BotMemory from "../memory/BotMemory.ts";
import { readMemoryConfig, type MemorySettings } from "../memory/config.ts";
import {
  attachContentHashStore,
  resetMemoryContentHashesForTest,
} from "../memory/contentHashes.ts";
import { graphitiFixture } from "../memory/graphiti.testkit.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as NukoBotChat from "./BotChatService.ts";
import { nukoMemorySaved } from "./chatEvents.ts";
import { decideProposalRow, ensureBotChatTables, insertProposal, listProposals } from "./store.ts";
import { nukoClip } from "./clip.ts";
import { recordKnowledge } from "../rsi/knowledge.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import { nukoTestBotRun } from "../testing/botRun.ts";
import { attachOutboxStore, makeOutboxStore } from "../memory/outbox.ts";
import { swapNukoOwner } from "../owner.ts";
import { NUKO_DEFAULT_VOICE, nukoLegacyVoice } from "../voice/store.ts";

const botId = ThreadId.make("bot-acme");
const isChatEvent = Schema.is(NukoBotChatEvent);
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };

const withChat = (settings: MemorySettings = {}) =>
  Effect.provide(
    Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make(settings)).pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-chat-test-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

const preferences = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const file = path.join(baseDir, "bots", BotService.memoryFolderName(botId), "preferences.md");
  return {
    read: fileSystem.readFileString(file),
    write: (text: string) =>
      fileSystem
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fileSystem.writeFileString(file, text))),
  };
});

const before = "Look after acme/web.\nSend a summary every evening.\n";
const after = "Look after acme/web.\nSend a summary on Friday mornings.\n";

it.effect("changes the instructions only when Alex picks Update, and Not now keeps them", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const file = yield* preferences;
    yield* file.write(before);
    const reason = "You have not opened an evening summary in weeks.";

    const declined = yield* chat.propose({
      botThreadId: botId,
      base: before,
      proposed: after,
      reason,
    });
    assert.strictEqual(yield* file.read, before);
    const notNow = yield* chat.decide({
      threadId: botId,
      proposalId: declined,
      decision: "dismiss",
    });
    assert.strictEqual(notNow.status, "dismissed");
    assert.strictEqual(yield* file.read, before);

    const accepted = yield* chat.propose({
      botThreadId: botId,
      base: before,
      proposed: after,
      reason,
    });
    const updated = yield* chat.decide({
      threadId: botId,
      proposalId: accepted,
      decision: "update",
    });
    assert.strictEqual(updated.status, "applied");
    assert.deepStrictEqual(
      { removed: updated.removed, added: updated.added },
      { removed: ["Send a summary every evening."], added: ["Send a summary on Friday mornings."] },
    );
    assert.strictEqual(yield* file.read, after);
    // A decided card stays decided, from any device.
    const again = yield* chat.decide({ threadId: botId, proposalId: declined, decision: "update" });
    assert.strictEqual(again.status, "dismissed");
    assert.strictEqual(yield* file.read, after);
  }).pipe(withChat()),
);

it.effect("lists every Bot's open proposal for Needs you, until Alex decides it", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const file = yield* preferences;
    yield* file.write(before);
    const listed = (rows: ReadonlyArray<{ readonly botThreadId: string }>) =>
      rows.map((row) => row.botThreadId);
    // Two updates: the first read, then the one the proposal sends.
    const updates = yield* Stream.take(chat.proposalsWaiting, 2).pipe(
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    const proposalId = yield* chat.propose({
      botThreadId: botId,
      base: before,
      proposed: after,
      reason: "",
    });
    const [first, second] = yield* Fiber.join(updates);
    assert.deepStrictEqual(listed(first!), []);
    assert.deepStrictEqual(second, [
      { botThreadId: botId, proposalId, createdAt: second![0]!.createdAt },
    ]);

    yield* chat.decide({ threadId: botId, proposalId, decision: "dismiss" });
    assert.deepStrictEqual(
      listed(Option.getOrThrow(yield* Stream.runHead(chat.proposalsWaiting))),
      [],
    );
  }).pipe(withChat()),
);

it.effect("shows an open proposal that is older than the chat's newest cards", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const sql = yield* SqlClient.SqlClient;
    // The instructions every card was proposed against, so none is out of date.
    yield* (yield* preferences).write(before);
    const proposal = (proposalId: string, minute: number) =>
      insertProposal(sql, {
        proposal_id: proposalId,
        bot_thread_id: botId,
        created_at: DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, minute))),
        reason: "",
        base_text: before,
        proposed_text: after,
        forAllBots: false,
        removed: [],
        added: [],
      });
    yield* proposal("still-open", 0);
    // Sixty later cards, all decided: more than the chat lists.
    for (let minute = 1; minute <= 60; minute++) {
      yield* proposal(`decided-${minute}`, minute);
      yield* decideProposalRow(sql, `decided-${minute}`, "dismissed", "2026-01-02T00:00:00.000Z");
    }
    const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
    const cards = state._tag === "Some" ? state.value.proposals : [];
    assert.deepStrictEqual(
      cards.filter((card) => card.status === "open").map((card) => card.proposalId),
      ["still-open"],
    );
    assert.strictEqual(cards.length, 51);
  }).pipe(withChat()),
);

it.effect("does not apply a proposal after the instructions changed under it", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const file = yield* preferences;
    yield* file.write(before);
    const proposalId = yield* chat.propose({
      botThreadId: botId,
      base: before,
      proposed: after,
      reason: "",
    });
    const edited = `${before}Reply in Spanish.\n`;
    yield* file.write(edited);
    const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
    assert.strictEqual(state._tag === "Some" ? state.value.proposals[0]?.status : null, "outdated");
    const decided = yield* chat.decide({ threadId: botId, proposalId, decision: "update" });
    assert.strictEqual(decided.status, "outdated");
    assert.strictEqual(yield* file.read, edited);
  }).pipe(withChat()),
);

it.effect("refuses a proposal whose base is no longer the instructions", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const file = yield* preferences;
    yield* file.write(before);
    const valid = yield* chat.propose({
      botThreadId: botId,
      base: before,
      proposed: after,
      reason: "",
    });
    // Read before a save the Bot's other call made: it must not open, or close the valid card.
    const late = yield* Effect.flip(
      chat.propose({ botThreadId: botId, base: "Old text.\n", proposed: after, reason: "" }),
    );
    assert.include(late.message, "changed");
    const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
    const cards = state._tag === "Some" ? state.value.proposals : [];
    assert.deepStrictEqual(
      cards.map((card) => [card.proposalId, card.status]),
      [[valid, "open"]],
    );
  }).pipe(withChat()),
);

/** A stand-in for Hindsight that keeps documents by id and deletes them. */
async function startHindsight() {
  const retained: { bank: string; documentId: string }[] = [];
  const deleted: string[] = [];
  const server = NodeHttp.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    response.setHeader("content-type", "application/json");
    const path = request.url ?? "";
    const bank = path.split("/")[4] ?? "";
    if (request.method === "DELETE") {
      deleted.push(path);
      response.end(JSON.stringify({ success: true, memory_units_deleted: 1 }));
      return;
    }
    // A save without Undo looks for older copies to replace.
    if (path.endsWith("/recall")) {
      response.end(JSON.stringify({ results: [] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    retained.push({ bank, documentId: body.items[0].document_id });
    response.end(JSON.stringify({ success: true, bank_id: bank, items_count: 1, async: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP server.");
  const config = readMemoryConfig({
    NUKO_HINDSIGHT_URL: `http://127.0.0.1:${address.port}`,
    NUKO_HINDSIGHT_API_KEY: "test-fixture",
    NUKO_HINDSIGHT_SHARED_BANK: "team",
    NUKO_HINDSIGHT_BOT_BANKS: JSON.stringify({ [botId]: { own: "acme" } }),
  });
  if (config === undefined) throw new Error("Expected memory configuration.");
  return {
    config,
    retained,
    deleted,
    [Symbol.asyncDispose]: () => {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    },
  };
}

it.live("Undo removes a save from Hindsight and Graphiti", () =>
  Effect.gen(function* () {
    const hindsight = yield* Effect.acquireDisposable(Effect.promise(startHindsight));
    const graphiti = yield* graphitiFixture;
    const settings: MemorySettings = { hindsight: hindsight.config, graphiti: graphiti.config };
    const memory = BotMemory.make(settings, () => Effect.succeed(bot), {
      background: (write) => write,
    });
    const text = "Alex ships on Thursdays.";
    const { hindsightBank, destinations } = yield* memory.remember(botId, text, "save-1");
    assert.deepStrictEqual(
      graphiti.episodes.map(({ id }) => id),
      [`saved-${botId}-save-1`],
    );

    yield* Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      yield* chat.recordSave({
        saveId: "save-1",
        botThreadId: botId,
        memory: "own",
        text,
        hindsightBank,
        destinations,
      });
      const undone = yield* chat.undo({ threadId: botId, saveId: "save-1" });
      assert.deepStrictEqual(undone, {
        saveId: "save-1",
        status: "removed",
        removed: ["hindsight", "graphiti"],
        kept: [],
      });
    }).pipe(withChat(settings));
    assert.deepStrictEqual(hindsight.deleted, [
      "/v1/default/banks/acme/documents/nuko-save-save-1",
    ]);
    assert.deepStrictEqual(graphiti.episodes, []);
  }),
);

it.effect("offers Undo for a save only in a turn Alex started", () =>
  Effect.gen(function* () {
    const saved = (records: ReturnType<typeof nukoTestBotRun>) =>
      nukoMemorySaved(botId, "own", "Alex ships on Thursdays.", () =>
        Effect.succeed({ hindsightBank: undefined, destinations: [] }),
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed({ activeRunId: "run-1" } as never),
            getThreadRecords: () => Effect.succeed(records),
          }),
        ),
      );
    const run = (
      start?: Readonly<Record<string, unknown>> | "notification" | null,
      steer?: Readonly<Record<string, unknown>>,
    ) =>
      nukoTestBotRun({
        threadId: botId,
        runId: "run-1",
        ...(start === undefined ? {} : { start }),
        ...(steer === undefined ? {} : { steer }),
      });
    assert.isString((yield* saved(run())).saveId);
    const worker = { createdBy: "user", creationSource: "server", senderThreadId: "worker-1" };
    assert.isUndefined((yield* saved(run(worker))).saveId);
    // A wake the server dispatched is the agent's message, so Alex's steer into it is not his turn.
    assert.isUndefined((yield* saved(run("notification", { text: "Remember that." }))).saveId);
    // nuko: regression: every message in the run was Alex's, so a run he only steered passed as his
    // turn though his message did not start it.
    assert.isUndefined((yield* saved(run(null, { text: "Remember that." }))).saveId);
  }).pipe(withChat()),
);

it("clips chat text to the UTF-16 length the event schema counts, keeping emoji whole", () => {
  const clipped = nukoClip(`😀${"a".repeat(305)}`, 300);
  assert.strictEqual(clipped.length, 300);
  assert.isTrue(clipped.startsWith("😀a"));
  // A cut that would land inside a surrogate pair drops the whole character.
  const atPair = nukoClip(`${"a".repeat(298)}😀${"b".repeat(10)}`, 300);
  assert.strictEqual(atPair, `${"a".repeat(298)}…`);
  assert.isTrue(
    isChatEvent({
      kind: "memory",
      memory: "own",
      text: nukoClip(`😀${"a".repeat(2_000)}`, 1_000),
    }),
  );
});

it.effect("Undo with no engine configured removes nothing and says so", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    yield* chat.recordSave({
      saveId: "save-5",
      botThreadId: botId,
      memory: "shared",
      text: "Releases ship on Thursdays.",
      hindsightBank: "team",
      destinations: ["hindsight", "graphiti"],
    });
    const undone = yield* chat.undo({ threadId: botId, saveId: "save-5" });
    assert.strictEqual(undone.status, "saved");
    assert.deepStrictEqual(undone.removed, []);
    assert.deepStrictEqual(
      undone.kept.map(({ engine }) => engine),
      ["hindsight", "graphiti"],
    );
  }).pipe(withChat()),
);

it.effect("Undo of both sides of a contradiction leaves neither fact in knowledge", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    const save = (saveId: string, text: string) =>
      Effect.gen(function* () {
        const recorded = yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "shared",
          topic: "release day",
          claim: text,
          evidence: [saveId],
          sourceType: "owner",
          confidence: 0.9,
        });
        yield* chat.recordSave({
          saveId,
          botThreadId: botId,
          memory: "shared",
          text,
          hindsightBank: undefined,
          destinations: [],
          knowledgeId: recorded.entry.id,
        });
        return recorded.entry.id;
      });
    const older = yield* save("save-older", "Releases ship on the 3rd.");
    const newer = yield* save("save-newer", "Releases ship on the 5th.");
    yield* chat.undo({ threadId: botId, saveId: "save-older" });
    yield* chat.undo({ threadId: botId, saveId: "save-newer" });
    const statuses = yield* sql<{ readonly id: string; readonly status: string }>`
      SELECT id, status FROM nuko_rsi_knowledge ORDER BY claim
    `;
    assert.deepStrictEqual(statuses, [
      { id: older, status: "retracted" },
      { id: newer, status: "retracted" },
    ]);
  }).pipe(withChat()),
);

it.effect(
  "keeps the newest sidebar layout, so a late save from another device cannot undo it",
  () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const layout = (updatedAt: string, name: string) => ({
        updatedAt,
        sections: [{ id: "s1", name, bots: ["env-a:bot-1"] }],
        unassigned: [],
        hidden: [],
      });
      const newer = layout("2026-12-01T15:00:00.000Z", "Clients");
      assert.deepStrictEqual(yield* chat.setSidebarLayout(newer), newer);
      const stale = yield* chat.setSidebarLayout(layout("2026-12-01T14:00:00.000Z", "Old name"));
      assert.deepStrictEqual(stale, newer);
      const first = yield* chat.sidebarLayout.pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual([...first], [newer]);
    }).pipe(withChat()),
);

const shareSpy = () => {
  const shared: Array<{ caller: ThreadId; text: string }> = [];
  const layer = Layer.mock(BotMemory.BotMemory)({
    share: (caller, text) =>
      Effect.sync(() => {
        shared.push({ caller, text });
        return { hindsightBank: "shared", destinations: ["hindsight"] as const };
      }),
  });
  return { shared, layer };
};

const withChatAndMemory = (memory: Layer.Layer<BotMemory.BotMemory>) =>
  Effect.provide(
    Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
      Layer.provide(memory),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-chat-test-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

const rule = `${before}Keep replies to three lines.\n`;

describe("a rule for every Bot", () => {
  const spy = shareSpy();
  it.effect("shares the added lines once Alex picks Update, and not on Not now", () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const file = yield* preferences;
      yield* file.write(before);
      const dismissed = yield* chat.propose({
        botThreadId: botId,
        base: before,
        proposed: rule,
        reason: "",
        forAllBots: true,
      });
      yield* chat.decide({ threadId: botId, proposalId: dismissed, decision: "dismiss" });
      assert.deepStrictEqual(spy.shared, []);

      const accepted = yield* chat.propose({
        botThreadId: botId,
        base: before,
        proposed: rule,
        reason: "",
        forAllBots: true,
      });
      const refused = yield* Effect.flip(
        chat.decide({ threadId: botId, proposalId: accepted, decision: "update" }),
      );
      assert.include(refused.message, "Update the app");
      assert.strictEqual(yield* file.read, before);
      yield* chat.decide({
        threadId: botId,
        proposalId: accepted,
        decision: "update",
        sharedMemory: true,
      });
      assert.strictEqual(yield* file.read, rule);
      assert.deepStrictEqual(spy.shared, [{ caller: botId, text: "Keep replies to three lines." }]);
      const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
      const card =
        state._tag === "Some"
          ? state.value.proposals.find((proposal) => proposal.proposalId === accepted)
          : undefined;
      assert.deepStrictEqual(
        { status: card?.status, forAllBots: card?.forAllBots, shared: card?.shared },
        { status: "applied", forAllBots: true, shared: { saved: true } },
      );
    }).pipe(withChatAndMemory(spy.layer)),
  );
});

const earlierVersion = Effect.gen(function* () {
  const hindsight = yield* Effect.acquireDisposable(Effect.promise(startHindsight));
  const graphiti = yield* graphitiFixture;
  graphiti.facts.set("nuko-shared", []);
  const settings: MemorySettings = { hindsight: hindsight.config, graphiti: graphiti.config };
  const memory = BotMemory.make(settings, () => Effect.succeed(bot), {
    background: (write) => write,
  });
  const sql = yield* SqlClient.SqlClient;
  yield* attachOutboxStore(yield* makeOutboxStore());
  yield* attachContentHashStore(sql);
  yield* ensureBotChatTables(sql);
  yield* attachConstitutionStore(sql);

  const instructions = (added: ReadonlyArray<string>) => `${before}${added.join("\n")}\n`;
  const commit = (base: ReadonlyArray<string>, proposed: ReadonlyArray<string>) =>
    activeConstitutionStore().commitInstructionCardApproval({
      botThreadId: botId,
      baseText: instructions(base),
      proposedText: instructions(proposed),
      forAllBots: true,
    });
  const approved = Effect.fnUntraced(function* (id: string, added: ReadonlyArray<string>) {
    yield* insertProposal(sql, {
      proposal_id: id,
      bot_thread_id: botId,
      created_at: "2026-12-01T00:00:00.000Z",
      reason: "",
      base_text: instructions([]),
      proposed_text: instructions(added),
      forAllBots: true,
      removed: [],
      added,
    });
    yield* decideProposalRow(sql, id, "applied", "2026-12-01T00:01:00.000Z");
    yield* memory.share(botId, added.join(" "));
    yield* commit([], added);
  });
  const updated = <A, E, R>(
    use: Effect.Effect<A, E, R>,
    memoryLayer = Layer.succeed(BotMemory.BotMemory, memory),
  ) =>
    attachConstitutionStore(sql).pipe(
      Effect.andThen(use),
      Effect.provide(
        Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make(settings)).pipe(
          Layer.provide(memoryLayer),
        ),
      ),
    );
  const savedInGraphiti = () => graphiti.episodes.map(({ body }) => body.split(": ").at(-1)!);
  const untilSaved = (rule: string) =>
    Effect.promise(async () => {
      while (!savedInGraphiti().includes(rule)) await graphiti.nextEpisode();
    });
  return {
    hindsight,
    memory,
    settings,
    sql,
    commit,
    approved,
    updated,
    savedInGraphiti,
    untilSaved,
  };
});

const withEarlierVersion = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  test.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        resetMemoryContentHashesForTest();
        resetConstitutionStoreForTest();
      }),
    ),
    Effect.provide(
      SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-chat-test-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

it.live("a rule an earlier version shared loses its copy once Alex takes it back", () =>
  Effect.gen(function* () {
    const { hindsight, memory, commit, approved, updated, savedInGraphiti, untilSaved } =
      yield* earlierVersion;
    const deploys = ["Never deploy on Fridays.", "Always run the tests first."];
    const mails = ["## Mail", "Never mail on Sundays.", "Always sign the mails."];
    const ownSave = "Never deploy on Fridays without Marta.";
    yield* approved("deploys", deploys);
    yield* approved("mails", mails);
    yield* commit(mails, []);
    yield* memory.share(botId, ownSave, "bots-own-save");
    const [deploysCopy] = hindsight.retained;

    const found = yield* updated(
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        yield* chat.forgetRetiredRules;
        assert.deepStrictEqual(hindsight.deleted, []);
        yield* commit(deploys, deploys.slice(1));
        yield* chat.forgetRetiredRules;
        yield* chat.forgetRetiredRules;
        assert.deepStrictEqual(hindsight.deleted, [
          `/v1/default/banks/team/documents/${deploysCopy?.documentId}`,
        ]);
        yield* untilSaved(deploys[1]!);
        const { matches } = yield* memory.recall(botId, "What are the rules?");
        return matches.map(({ text }) => text).join("\n");
      }),
    );
    assert.strictEqual(hindsight.retained.length, 4);
    assert.deepStrictEqual(
      savedInGraphiti().toSorted(),
      [deploys[1]!, ownSave, mails.join(" ")].toSorted(),
    );
    assert.include(found, ownSave);
    assert.notInclude(found, mails[1]!);
  }).pipe(withEarlierVersion),
);

it.live("a Bot's own earlier save in the words of a rule stays when Alex takes the rule back", () =>
  Effect.gen(function* () {
    const { memory, sql, commit, approved, updated, savedInGraphiti } = yield* earlierVersion;
    const rule = "Never deploy on Fridays.";
    yield* memory.share(botId, rule, "bots-own-save");
    yield* sql`
      INSERT INTO nuko_memory_saves (save_id, bot_thread_id, created_at, memory, text)
      VALUES ('bots-own-save', ${botId}, '2026-12-01T00:00:00.000Z', 'shared', ${rule})
    `;
    yield* approved("first-card", [rule]);
    yield* approved("second-card", [rule]);
    yield* updated(
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        yield* commit([rule], []);
        yield* chat.forgetRetiredRules;
      }),
    );
    assert.deepStrictEqual(savedInGraphiti(), [rule]);
  }).pipe(withEarlierVersion),
);

it.live.each([
  { state: "archived", archivedAt: DateTime.makeUnsafe(0), deletedAt: null },
  { state: "deleted", archivedAt: null, deletedAt: DateTime.makeUnsafe(0) },
])(
  "a rule in force keeps a shared copy when the Bot that shared it is $state",
  ({ archivedAt, deletedAt }) =>
    Effect.gen(function* () {
      const { hindsight, settings, commit, approved, updated, savedInGraphiti, untilSaved } =
        yield* earlierVersion;
      const [retired, inForce] = ["Never deploy on Fridays.", "Always run the tests first."];
      yield* approved("deploys", [retired!, inForce!]);
      const chief = ThreadId.make("bot-chief");
      const projection = Layer.mock(ProjectionStore.ProjectionStoreV2)({
        listBots: () => Effect.succeed([{ threadId: chief, title: "Chief" }]),
        findThread: (id) =>
          Effect.succeed({
            ...McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id))
              .thread,
            ...(id === chief
              ? { botConfig: { ...bot, chief: true } }
              : { botConfig: bot, archivedAt, deletedAt }),
          }),
      });
      yield* updated(
        Effect.gen(function* () {
          const chat = yield* NukoBotChat.NukoBotChat;
          yield* commit([retired!, inForce!], [inForce!]);
          yield* chat.forgetRetiredRules;
          assert.strictEqual(hindsight.retained.length, 2);
          assert.strictEqual(hindsight.deleted.length, 1);
          yield* untilSaved(inForce!);
          assert.deepStrictEqual(savedInGraphiti(), [inForce]);

          yield* commit([inForce!], []);
          yield* chat.forgetRetiredRules;
          assert.deepStrictEqual(savedInGraphiti(), []);
          assert.strictEqual(hindsight.deleted.length, 2);
        }),
        BotMemory.layer(settings).pipe(Layer.provide(projection)),
      );
    }).pipe(withEarlierVersion),
);

it.live("an earlier copy stays until its rules in force could be saved again", () =>
  Effect.gen(function* () {
    const { hindsight, memory, commit, approved, updated, savedInGraphiti, untilSaved } =
      yield* earlierVersion;
    const [retired, inForce] = ["Never deploy on Fridays.", "Always run the tests first."];
    yield* approved("deploys", [retired!, inForce!]);
    let refuses = true;
    yield* updated(
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        yield* commit([retired!, inForce!], [inForce!]);
        yield* chat.forgetRetiredRules;
        assert.deepStrictEqual(savedInGraphiti(), [`${retired} ${inForce}`]);
        assert.deepStrictEqual(hindsight.deleted, []);

        refuses = false;
        yield* chat.forgetRetiredRules;
        yield* untilSaved(inForce!);
        assert.deepStrictEqual(savedInGraphiti(), [inForce]);
        assert.strictEqual(hindsight.deleted.length, 1);
      }),
      Layer.succeed(BotMemory.BotMemory, {
        ...memory,
        share: (...save) =>
          refuses
            ? Effect.fail(new BankDenied({ message: "No shared memory bank is configured." }))
            : memory.share(...save),
      }),
    );
  }).pipe(withEarlierVersion),
);

describe("a change to Alex's voice", () => {
  const voiceFile = Effect.gen(function* () {
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    return path.join(baseDir, "bots", "_shared", "voice.md");
  });

  it.effect(
    "starts from the default profile, writes it only on Update, and leaves instructions cards open",
    () =>
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        const file = yield* preferences;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* file.write(before);
        const rules = yield* chat.propose({
          botThreadId: botId,
          base: before,
          proposed: after,
          reason: "",
        });
        const proposed = `${NUKO_DEFAULT_VOICE}- No sign-off.\n`;
        const voice = yield* chat.propose({
          botThreadId: botId,
          base: NUKO_DEFAULT_VOICE,
          proposed,
          reason: "You cut every sign-off.",
          target: "voice",
        });
        assert.isFalse(yield* fileSystem.exists(yield* voiceFile));
        const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
        const cards = state._tag === "Some" ? state.value.proposals : [];
        const byId = (id: string) => cards.find((card) => card.proposalId === id);
        assert.deepStrictEqual([byId(voice)?.status, byId(voice)?.target], ["open", "voice"]);
        assert.deepStrictEqual([byId(rules)?.status, byId(rules)?.target], ["open", undefined]);
        const decided = yield* chat.decide({
          threadId: botId,
          proposalId: voice,
          decision: "update",
        });
        assert.strictEqual(decided.status, "applied");
        assert.strictEqual(yield* fileSystem.readFileString(yield* voiceFile), proposed);
        assert.strictEqual(yield* file.read, before);
      }).pipe(withChat()),
  );

  it.effect(
    "keeps a card built on the old profile open on an install from before the owner setting",
    () =>
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        const sql = yield* SqlClient.SqlClient;
        const fileSystem = yield* FileSystem.FileSystem;
        // A thread from before the owner setting: this install upgraded and never saved a voice.
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "bot-old",
          project_id: "project-1",
          title: "bot-old",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: "2026-11-20T00:00:00.000Z",
          updated_at: "2026-11-20T00:00:00.000Z",
          payload_json: JSON.stringify({ botConfig: { enabled: true } }),
        })}`;
        const oldProfile = nukoLegacyVoice();
        const proposed = `${oldProfile}- No sign-off.\n`;
        const voice = yield* chat.propose({
          botThreadId: botId,
          base: oldProfile,
          proposed,
          reason: "You cut every sign-off.",
          target: "voice",
        });
        // Opening Bot Chat before anything reads the voice must not mark the card outdated.
        const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
        const card = (state._tag === "Some" ? state.value.proposals : []).find(
          (proposal) => proposal.proposalId === voice,
        );
        assert.strictEqual(card?.status, "open");
        assert.isFalse(yield* fileSystem.exists(yield* voiceFile));
        const decided = yield* chat.decide({
          threadId: botId,
          proposalId: voice,
          decision: "update",
        });
        assert.strictEqual(decided.status, "applied");
        assert.strictEqual(yield* fileSystem.readFileString(yield* voiceFile), proposed);
      }).pipe(withChat()),
  );

  it.effect("names the owner when a voice card's base is out of date", () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const restore = swapNukoOwner({ name: "Alex", pronouns: "they" });
      const refused = yield* Effect.flip(
        chat.propose({
          botThreadId: botId,
          base: "# Voice\n\n- Old.\n",
          proposed: NUKO_DEFAULT_VOICE,
          reason: "",
          target: "voice",
        }),
      ).pipe(Effect.ensuring(Effect.sync(restore)));
      assert.strictEqual(
        refused.message,
        "Alex's voice profile changed while you were proposing. Read it again with t3_bot_memory_read and retry.",
      );
    }).pipe(withChat()),
  );

  it.effect("rolls back question creation and announcement when durable outbox staging fails", () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
          CREATE TRIGGER fail_outbox_stage
          BEFORE INSERT ON nuko_user_delivery_outbox
          BEGIN
            SELECT RAISE(ABORT, 'simulated outbox failure');
          END
        `;
      const askFailed = yield* chat
        .ask({
          botThreadId: botId,
          question: "Deploy now?",
          options: [{ label: "Yes" }, { label: "No" }],
          runId: "run-1",
        })
        .pipe(Effect.flip);
      assert.include(askFailed.message, "could not be saved");
      assert.deepStrictEqual(yield* chat.openQuestions(botId), []);

      // Held questions commit without staging, then announce rolls back if staging fails.
      const held = yield* chat.ask({
        botThreadId: botId,
        question: "Ship held card?",
        options: [{ label: "Yes" }, { label: "No" }],
        runId: "run-2",
        holdAnnounce: true,
      });
      const announceFailed = yield* chat.announce(held.questionId).pipe(Effect.flip);
      assert.isDefined(announceFailed);
      const stillHeld = yield* sql<{ readonly announcePending: number }>`
          SELECT announce_pending AS "announcePending"
          FROM nuko_bot_questions
          WHERE question_id = ${held.questionId}
        `;
      assert.strictEqual(stillHeld[0]?.announcePending, 1);

      // Once the trigger is removed, announce commits and stages the outbox row atomically.
      yield* sql`DROP TRIGGER fail_outbox_stage`;
      yield* chat.announce(held.questionId);
      const staged = yield* sql<{ readonly sourceId: string }>`
          SELECT source_id AS "sourceId"
          FROM nuko_user_delivery_outbox
          WHERE source_id = ${held.questionId}
        `;
      assert.lengthOf(staged, 1);
    }).pipe(withChat()),
  );
});

describe("bot chat open and proposal reads", () => {
  it.effect(
    "backfills legacy proposal removal counts and omits base/proposed blobs on subsequent reads",
    () =>
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        const sql = yield* SqlClient.SqlClient;
        const bigBase = Array.from(
          { length: 200 },
          (_, i) => `- Rule line ${i}: keep checks green.`,
        ).join("\n");
        const shortProposed = bigBase.split("\n").slice(0, 20).join("\n");

        yield* sql`
          INSERT INTO nuko_instruction_proposals
            (proposal_id, bot_thread_id, created_at, reason, base_text, proposed_text,
             removed_json, added_json, status, decided_at, for_all_bots, target,
             removal_lines, removal_of)
          VALUES
            ('legacy-1', ${botId}, '2026-12-01T00:00:00.000Z', 'Trim rules',
             ${bigBase}, ${shortProposed}, '["- Rule line 20: keep checks green."]', '[]',
             'dismissed', '2026-12-01T00:01:00.000Z', 0, 'instructions', NULL, NULL)
        `;

        const first = Option.getOrThrow(yield* chat.subscribe(botId).pipe(Stream.runHead));
        const firstCard = first.proposals.find((p) => p.proposalId === "legacy-1");
        assert.deepStrictEqual(firstCard?.removes, { lines: 180, of: 200 });

        const rowsAfter = yield* listProposals(sql, botId);
        const legacyRow = rowsAfter.find((row) => row.proposal_id === "legacy-1");
        assert.strictEqual(legacyRow?.removal_lines, 180);
        assert.strictEqual(legacyRow?.removal_of, 200);
        assert.isNull(legacyRow?.base_text);
        assert.isNull(legacyRow?.proposed_text);

        const second = Option.getOrThrow(yield* chat.subscribe(botId).pipe(Stream.runHead));
        assert.deepStrictEqual(second, first);
      }).pipe(withChat()),
  );

  it.effect(
    "skips disk reads on subscribe when no open proposals exist and reads only the open target",
    () => {
      const readPaths: Array<string> = [];
      const trackingFsLayer = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return {
            ...fs,
            readFileString: (filePath, encoding) => {
              readPaths.push(filePath);
              return fs.readFileString(filePath, encoding);
            },
          };
        }),
      );
      const chatLayer = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
        Layer.provide(trackingFsLayer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-chat-test-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      return Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        const file = yield* preferences;
        yield* file.write(before);

        readPaths.length = 0;
        yield* chat.subscribe(botId).pipe(Stream.runHead);
        assert.deepStrictEqual(readPaths, []);

        const proposalId = yield* chat.propose({
          botThreadId: botId,
          base: before,
          proposed: after,
          reason: "Update schedule",
        });
        readPaths.length = 0;
        yield* chat.subscribe(botId).pipe(Stream.runHead);
        assert.isTrue(readPaths.some((p) => p.endsWith("preferences.md")));
        assert.isFalse(readPaths.some((p) => p.endsWith("voice.md")));

        yield* chat.decide({ threadId: botId, proposalId, decision: "dismiss" });
        readPaths.length = 0;
        yield* chat.subscribe(botId).pipe(Stream.runHead);
        assert.deepStrictEqual(readPaths, []);
      }).pipe(Effect.provide(chatLayer));
    },
  );
});
