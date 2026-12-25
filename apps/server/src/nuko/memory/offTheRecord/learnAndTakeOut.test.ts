// oxlint-disable effecttsgo/node-builtin-import -- Serve Honcho responses on a loopback socket.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, beforeEach, expect, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { withNukoOwner } from "../../owner.ts";
import { ensureRuleCopies } from "../../botChat/ruleCopies.ts";
import { ensureBotChatTables, findSave } from "../../botChat/store.ts";
import {
  botId,
  makeMessage,
  makeRun,
  seedProjectionTables,
} from "../../notifications/durableBotReplies.testkit.ts";
import { memoryEngines } from "../BotMemory.ts";
import {
  addMemoryControlRule,
  attachMemoryControlStore,
  detectIncognitoDirective,
  keepOffTheRecord,
  listActiveControlRules,
  resetMemoryControlStoreForTest,
} from "../controlRules.ts";
import { LIVE_RECALL_QUERY_CHARS, sanitizeLiveEvalText } from "../../rsi/liveReplay.ts";
import { ensureRsiTables, upsertLiveEvalCase } from "../../rsi/store.ts";
import { graphitiFixture } from "../graphiti.testkit.ts";
import { honchoEngine } from "../honcho.ts";
import { turnRecallQuery } from "../turnMemory.ts";
import { holdUntilDecided } from "./held.ts";
import { learners, swapLearners } from "./learners.ts";
import { nukoLearnTurn, ownerCorrectionSaveId } from "./learnTurn.ts";
import { botDecidesOffTheRecord } from "./switch.ts";
import { takeOutOfMemory } from "./takeOut.ts";
import { offTheRecordForPeer } from "./toldToPeers.ts";
import {
  couldDecideOffTheRecord,
  mayDecideOffTheRecord,
  noteOffTheRecordListing,
  OFF_THE_RECORD_TOOL,
  offerOffTheRecordToWorker,
  resetOffTheRecordOffersForTest,
  setOffTheRecordAnnouncer,
} from "./offered.ts";

const run = RunId.make("run:one");
const asked = MessageId.make("msg:asked");
const answered = MessageId.make("msg:answered");

beforeEach(() => {
  resetMemoryControlStoreForTest();
  resetOffTheRecordOffersForTest();
  return swapLearners(learners());
});

const chat = (text: string, status: "completed" | "running" = "completed") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* attachMemoryControlStore(sql);
    yield* ensureBotChatTables(sql);
    yield* ensureRuleCopies(sql, undefined);
    yield* seedProjectionTables(sql, {
      runs: [makeRun(run, 1, asked, { status })],
      messages: [
        makeMessage(asked, run, "user", text, 0, {
          createdAt: DateTime.makeUnsafe("2027-01-10T17:00:00.000Z"),
        }),
        makeMessage(answered, run, "assistant", "Understood, Railway from now on.", 1_000),
      ],
    });
    return sql;
  });

it.live("a correction is saved when its turn ends, under an id that lets it be taken back", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const settings = { graphiti: graphiti.config };
    swapLearners({ settings, engines: () => memoryEngines(settings) });
    const sql = yield* chat("Use Railway instead of Fly.io.");
    yield* nukoLearnTurn(sql, botId, run);
    yield* Effect.promise(() => expect.poll(() => graphiti.episodes.length).toBe(3));
    assert.isTrue(graphiti.episodes.some(({ id }) => id === asked));
    assert.isTrue(graphiti.episodes.some(({ id }) => id === answered));
    const save = yield* findSave(sql, ownerCorrectionSaveId(asked));
    assert.include(save?.text, "Railway");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("a correction about something the owner had asked to forget is not saved", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const settings = { graphiti: graphiti.config };
    swapLearners({ settings, engines: () => memoryEngines(settings) });
    const text = "Use Railway instead of Fly.io.";
    const sql = yield* chat(text);
    yield* addMemoryControlRule({ botThreadId: botId, mode: "forget", claim: text }, sql);
    yield* nukoLearnTurn(sql, botId, run);
    assert.isNull(yield* findSave(sql, ownerCorrectionSaveId(asked)));
    assert.lengthOf(
      listActiveControlRules(botId).filter(({ mode }) => mode === "forget"),
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("a correction takes no words from the answer to a private message", () =>
  Effect.gen(function* () {
    const settings = { graphiti: (yield* graphitiFixture).config };
    swapLearners({ settings, engines: () => memoryEngines(settings) });
    const before = RunId.make("run:zero");
    const earlier = MessageId.make("msg:earlier");
    const savedWhen = Effect.fnUntraced(function* (isPrivate: boolean) {
      resetMemoryControlStoreForTest();
      const sql = yield* SqlClient.SqlClient;
      yield* attachMemoryControlStore(sql);
      yield* ensureBotChatTables(sql);
      yield* ensureRuleCopies(sql, undefined);
      const reply = MessageId.make("msg:reply");
      const at = (time: string) => ({
        createdAt: DateTime.makeUnsafe(`2027-01-10T${time}:00.000Z`),
      });
      yield* seedProjectionTables(sql, {
        runs: [makeRun(before, 1, earlier), makeRun(run, 2, asked)],
        messages: [
          makeMessage(earlier, before, "user", "Which account is it?", 0, at("16:00")),
          makeMessage(reply, before, "assistant", "The ops account, on GitHub.", 0, at("16:01")),
          makeMessage(asked, run, "user", "why ops? use Ardia", 0, at("17:00")),
          makeMessage(answered, run, "assistant", "Ardia from now on.", 0, at("17:01")),
        ],
      });
      if (isPrivate) yield* keepOffTheRecord({ threadId: botId, id: earlier, sentAtMs: 0 }, sql);
      yield* nukoLearnTurn(sql, botId, run);
      return (yield* findSave(sql, ownerCorrectionSaveId(asked)))?.text ?? "";
    });
    const inItsOwnDatabase = (isPrivate: boolean) =>
      savedWhen(isPrivate).pipe(Effect.provide(SqlitePersistence.layerMemory));
    assert.match(yield* inItsOwnDatabase(false), /github/iu);
    const saved = yield* inItsOwnDatabase(true);
    assert.include(saved, "Ardia");
    assert.notMatch(saved, /github/iu);
  }).pipe(Effect.scoped),
);

it.live("Graphiti takes out what it learned from a message, by the message's id", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const [engine] = memoryEngines({ graphiti: graphiti.config });
    yield* engine!.observe!(botId, [{ id: asked, author: "owner", text: "I sold the cabin." }]);
    yield* Effect.promise(() => expect.poll(() => graphiti.episodes.length).toBe(1));
    assert.deepEqual(yield* engine!.unlearn!(botId, [asked, answered]), { removed: true });
    assert.lengthOf(graphiti.episodes, 0);
  }).pipe(Effect.scoped),
);

it.live("Honcho says so when it holds a message it cannot delete, or may still get it", () =>
  Effect.gen(function* () {
    let held: ReadonlyArray<object> = [];
    let writes = 0;
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const http = NodeHttp.createServer((request, response) => {
          request.resume();
          if (/\/messages$/u.test(request.url ?? "")) {
            writes += 1;
            return;
          }
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ items: held }));
        });
        http.listen(0, "127.0.0.1", () => resume(Effect.succeed(http)));
      }),
      (http) =>
        Effect.sync(() => {
          http.close();
          http.closeAllConnections();
        }),
    );
    const { port } = server.address() as NodeNet.AddressInfo;
    const { observe, unlearn } = honchoEngine({
      url: new URL(`http://127.0.0.1:${port}`),
      key: undefined,
      workspace: "nuko",
      userPeer: "owner",
    });
    assert.deepEqual(yield* unlearn!(botId, [asked]), { removed: true });
    held = [{ metadata: { nuko_message_id: asked } }];
    assert.propertyVal(yield* unlearn!(botId, [asked]), "removed", false);
    held = [];
    yield* observe!(botId, [{ id: answered, author: "owner", text: "I sold the cabin." }]).pipe(
      Effect.forkScoped,
    );
    yield* Effect.promise(() => expect.poll(() => writes).toBe(1));
    assert.propertyVal(yield* unlearn!(botId, [answered]), "removed", false);
  }).pipe(Effect.scoped),
);

it.live("the setting turns the old word pattern back on without a restart", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const asksWithWords = () => detectIncognitoDirective("Go incognito for a while.");
    assert.isTrue(botDecidesOffTheRecord());
    assert.isFalse(asksWithWords());
    yield* settings.updateSettings({ nukoBotDecidesOffTheRecord: false });
    yield* Effect.promise(() => expect.poll(asksWithWords).toBe(true));
    yield* settings.updateSettings({ nukoBotDecidesOffTheRecord: true });
    yield* Effect.promise(() => expect.poll(asksWithWords).toBe(false));
  }).pipe(Effect.provide(withNukoOwner(ServerSettingsService.layerTest()))),
);

it.effect("a recall test case that quotes a private message is never recorded", () =>
  Effect.gen(function* () {
    let recorded = 0;
    const record = Effect.sync(() => void (recorded += 1));
    const sql = yield* chat("Where did we put the cabin papers?");
    holdUntilDecided(asked, record);
    yield* keepOffTheRecord({ threadId: botId, id: asked, sentAtMs: 0 }, sql);
    yield* nukoLearnTurn(sql, botId, run);
    assert.equal(recorded, 0);
    resetMemoryControlStoreForTest();
    holdUntilDecided(asked, record);
    yield* nukoLearnTurn(sql, botId, run);
    assert.equal(recorded, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("a correction saved before saves were recorded is taken out, or named as still known", () =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    const settings = { graphiti: graphiti.config };
    const engines = memoryEngines(settings);
    swapLearners({ settings, engines: () => engines });
    const text = "Use Railway instead of Fly.io.";
    const sql = yield* chat(text);
    yield* ensureRsiTables(sql);
    const saveId = ownerCorrectionSaveId(asked);
    yield* engines[0]!.save!(botId, "own", text, "Guide", saveId);
    yield* Effect.promise(() => expect.poll(() => graphiti.episodes.length).toBe(1));
    assert.deepEqual(yield* takeOutOfMemory(sql, botId, [{ id: asked, text }]), []);
    assert.lengthOf(graphiti.episodes, 0);
    yield* sql`DROP TABLE nuko_memory_saves`;
    yield* sql`ALTER TABLE nuko_rsi_live_eval_cases RENAME COLUMN bot_thread_id TO gone`;
    assert.deepEqual(yield* takeOutOfMemory(sql, botId, [{ id: asked, text }]), [
      "a saved correction: it could not be confirmed as deleted",
      "a recall test case: it could not be confirmed as deleted",
    ]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a recall test case goes with its message, also when its search was shortened", () =>
  Effect.gen(function* () {
    const text = `Compare [the cabin papers](https://example.com/cabin) with ${"the offer and ".repeat(20)}the map.`;
    const sql = yield* chat(text);
    yield* ensureRsiTables(sql);
    const record = (id: string, query: string) =>
      upsertLiveEvalCase(sql, {
        id,
        botThreadId: botId,
        domain: "memory",
        source: "recall_miss",
        fingerprint: id,
        summary: id,
        payload: {
          kind: "memory_recall",
          query: sanitizeLiveEvalText(query, LIVE_RECALL_QUERY_CHARS)!,
          candidates: [
            { id: "m-0", text: "The workshop opens at nine.", engine: "hindsight", memory: "own" },
          ],
          expectedIncludedIds: ["m-0"],
          expectedExcludedIds: [],
          maxAllowedChars: 1_600,
        },
        nowIso: "2027-01-10T17:00:00.000Z",
      });
    yield* record("private", turnRecallQuery(text));
    yield* record("other", turnRecallQuery("When does the workshop open?"));
    yield* takeOutOfMemory(sql, botId, [{ id: asked, text }]);
    assert.deepEqual(yield* sql`SELECT id FROM nuko_rsi_live_eval_cases`, [{ id: "other" }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("another machine is told which messages stay out, and which are still undecided", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-10T18:00:00.000Z"));
    const told = (linked: boolean) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => offTheRecordForPeer(sql, linked, [asked]));
    yield* chat("Is the disk full?");
    assert.equal((yield* told(true)).get(asked), false);
    assert.equal((yield* told(false)).size, 0);
    const sql = yield* chat("Is the disk full?", "running");
    assert.equal((yield* told(true)).get(asked), true);
    yield* chat("Is the disk full?");
    yield* keepOffTheRecord({ threadId: botId, id: asked, sentAtMs: 0 }, sql);
    assert.equal((yield* told(true)).get(asked), true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a worker gets the tool once the owner writes there, and its session is told", () =>
  Effect.gen(function* () {
    let announced = 0;
    setOffTheRecordAnnouncer(Effect.sync(() => void (announced += 1)));
    const worker = { threadId: botId };
    assert.isFalse(mayDecideOffTheRecord(worker));
    yield* offerOffTheRecordToWorker(botId);
    yield* offerOffTheRecordToWorker(botId);
    assert.equal(announced, 1);
    assert.isTrue(mayDecideOffTheRecord(worker));
    assert.isFalse(mayDecideOffTheRecord({ ...worker, subagent: true }));
    assert.isFalse(couldDecideOffTheRecord(botId));
    noteOffTheRecordListing(worker, OFF_THE_RECORD_TOOL);
    assert.isTrue(couldDecideOffTheRecord(botId));
    setOffTheRecordAnnouncer(Effect.void);
  }),
);
