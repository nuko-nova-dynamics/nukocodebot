import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { MessageId, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { activeRsiCompilerStore } from "../constitution/rsiCompiler.ts";
import { setSettingsMachineNames } from "../machineNames.ts";
import { swapNukoOwner } from "../owner.ts";
import * as RsiService from "../rsi/RsiService.ts";
import { readTelemetryWindowMetrics } from "../rsi/store.ts";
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
import { nukoPrepareSteerPrompt, nukoPrepareTurnPrompt } from "./turnMemory.ts";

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
const metrics = (db: SqlClient.SqlClient) =>
  readTelemetryWindowMetrics(db, botId, { sinceIso: "1970-01-01T00:00:00.000Z" });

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

it.effect("counts an accepted correction once without turning feedback into a standing rule", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const compiler = activeRsiCompilerStore();
    const prior = compiler.correctionCount(botId, "no-unrequested-approvals");
    const messages = [
      "Use Meadow instead of Arctic for the reports.",
      "You're using outdated information again.",
      "I already asked you to have Pat rewrite the outline.",
      "Why are you asking me again? I already approved the plan.",
    ];
    for (const [i, text] of messages.entries()) {
      const message = ownerMessage(`correction-${i}`, text);
      const turn = yield* nukoPrepareTurnPrompt(thread, false, message, [], text, undefined, db);
      expect((yield* metrics(db)).corrections).toBe(i);
      yield* turn.onTurnAccepted;
      yield* turn.onTurnAccepted;
    }
    expect(yield* metrics(db)).toMatchObject({ corrections: messages.length, totalTurns: 0 });
    expect(compiler.correctionCount(botId, "no-unrequested-approvals")).toBe(prior);
    expect(yield* db`SELECT id FROM nuko_rsi_live_eval_cases WHERE bot_thread_id=${botId}`).toEqual(
      [],
    );
  }).pipe(Effect.provide(rsi)),
);

it.effect(
  "ignores quoted, automated and private feedback and defers steers until acknowledged",
  () =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const text = "I already told you to use the other outline.";
      const prepare = (id: string) =>
        nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          ownerMessage(id, text),
          text,
          db,
        );
      for (const message of [
        ownerMessage("quote", `> ${text}`),
        ownerMessage("status", "I already approved the plan."),
        { ...ownerMessage("auto", text), creationSource: "server" as const },
      ]) {
        const turn = yield* nukoPrepareTurnPrompt(
          thread,
          false,
          message,
          [],
          message.text,
          undefined,
          db,
        );
        yield* turn.onTurnAccepted;
      }
      const cancelled = yield* prepare("cancelled");
      yield* cancelled.onSteerCancelled;
      const accepted = yield* prepare("accepted");
      expect(accepted.hasOwnerCorrection).toBe(true);
      expect((yield* metrics(db)).corrections).toBe(0);
      yield* accepted.onSteerAccepted;
      expect((yield* metrics(db)).corrections).toBe(1);
      const pending = yield* prepare("pending");
      yield* addMemoryControlRule({ botThreadId: botId, mode: "incognito" });
      yield* pending.onSteerAccepted;
      const privateTurn = yield* nukoPrepareTurnPrompt(
        thread,
        false,
        ownerMessage("private", text),
        [],
        text,
        undefined,
        db,
      );
      yield* privateTurn.onTurnAccepted;
      expect((yield* metrics(db)).corrections).toBe(1);
    }).pipe(Effect.provide(rsi)),
);
