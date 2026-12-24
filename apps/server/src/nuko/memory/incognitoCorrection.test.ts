import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { setSettingsMachineNames } from "../machineNames.ts";
import { swapNukoOwner } from "../owner.ts";
import * as RsiService from "../rsi/RsiService.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { resetServiceAccountMappingsCacheForTest } from "../serviceAccounts.ts";
import * as BotMemory from "./BotMemory.ts";
import {
  addMemoryControlRule,
  attachMemoryControlStore,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";
import { clearRecentRecallsForTest, reconcileOwnerMemoryCorrection } from "./corrections.ts";
import { mirrorStructuredFactToKnowledge } from "./modalityRouter.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { TEST_KNOWN_MACHINES, TEST_SERVICE_ACCOUNTS_BODY } from "./serviceAccounts.testkit.ts";
import {
  nukoBeginDeferredSteerCommit,
  nukoFinishDeferredSteerOffer,
  nukoPrepareSteerPrompt,
  nukoPrepareTurnPrompt,
  nukoSettleSteerCommit,
} from "./turnMemory.ts";

const botId = ThreadId.make("bot-incognito-correction");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };
const thread = {
  id: botId,
  lineage: { rootThreadId: botId, parentThreadId: null, relationshipToParent: null },
  botConfig,
} as const;
const ownerMessage = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

beforeEach(() => {
  swapNukoOwner(TEST_OWNER);
  setSettingsMachineNames(TEST_KNOWN_MACHINES);
  resetServiceAccountMappingsCacheForTest(TEST_SERVICE_ACCOUNTS_BODY);
});

afterEach(() => {
  clearRecentRecallsForTest();
  resetMemoryControlStoreForTest();
});

it.live.each([
  { incognito: false, saved: true },
  { incognito: true, saved: false },
])("an owner correction is saved on acceptance only outside incognito ($incognito)", (c) =>
  Effect.gen(function* () {
    const graphiti = yield* graphitiFixture;
    graphiti.facts.set("nuko-shared", []);
    graphiti.facts.set(`nuko-bot-${botId}`, []);
    const memoryLayer = Layer.succeed(
      BotMemory.BotMemory,
      BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(botConfig), {
        background: (write) => write,
      }),
    );
    if (c.incognito) yield* addMemoryControlRule({ botThreadId: botId, mode: "incognito" });
    const message = ownerMessage("msg-correction", "why ops? Clerk uses Ardia");
    const prepared = yield* nukoPrepareTurnPrompt(thread, false, message, [], message.text).pipe(
      Effect.provide(memoryLayer),
    );
    yield* prepared.onTurnAccepted.pipe(Effect.provide(memoryLayer));
    expect(graphiti.episodes.some((episode) => episode.body.includes("Ardia"))).toBe(c.saved);
  }),
);

const rsi = RsiService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
it.effect("attaches the owner's confirmation even if the engine already has the Bot's note", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* attachMemoryControlStore(db);
    const text = "[Source: Alex] Use Meadow instead of Arctic.";
    yield* mirrorStructuredFactToKnowledge(db, {
      botThreadId: botId,
      memory: "own",
      text,
      evidenceRef: "bot-note",
    });
    const result = yield* reconcileOwnerMemoryCorrection({
      botThreadId: botId,
      messageText: "Use Meadow instead of Arctic for the reports.",
      messageId: "confirmed",
      memory: {
        recall: () => Effect.succeed({ matches: [{ engine: "graphiti", memory: "own", text }] }),
        remember: () => Effect.die("already saved"),
        forget: () => Effect.die("the note agrees"),
        share: () => Effect.die("private"),
      },
    });
    expect(result.saved).toEqual([]);
    const rows =
      yield* db`SELECT origin_class, evidence_json FROM nuko_rsi_knowledge WHERE bot_thread_id=${botId} AND status='active'`;
    expect(rows).toEqual([
      { origin_class: "owner", evidence_json: JSON.stringify(["owner-correction:confirmed"]) },
    ]);
  }).pipe(Effect.provide(rsi)),
);

it.effect("holds a steer that corrects a memory until it is read, and not other steers", () =>
  Effect.gen(function* () {
    const prepare = (text: string) =>
      nukoPrepareSteerPrompt(
        { findThread: () => Effect.succeed(thread) },
        botId,
        ownerMessage(text, text),
        text,
      );
    expect((yield* prepare("Use Meadow instead of Arctic.")).hasOwnerCorrection).toBe(true);
    expect((yield* prepare("> Use Meadow instead of Arctic.")).hasOwnerCorrection).toBe(false);
    expect((yield* prepare("I already approved the plan.")).hasOwnerCorrection).toBe(false);
  }).pipe(Effect.provide(rsi)),
);

it.effect("commits a held steer once the provider read it, and never a cancelled one", () =>
  Effect.gen(function* () {
    let commits = 0;
    const commit = Effect.sync(() => void (commits += 1));
    const offer = Effect.fnUntraced(function* (id: string, status: "completed" | "cancelled") {
      const messageId = MessageId.make(id);
      yield* nukoBeginDeferredSteerCommit(botId, messageId, commit);
      yield* nukoFinishDeferredSteerOffer(botId, messageId);
      yield* nukoSettleSteerCommit(botId, messageId, status);
    });
    yield* offer("steer-cancelled", "cancelled");
    expect(commits).toBe(0);
    yield* offer("steer-read", "completed");
    expect(commits).toBe(1);
  }),
);
