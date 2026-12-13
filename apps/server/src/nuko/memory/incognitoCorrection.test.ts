import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { MessageId, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { setSettingsMachineNames } from "../machineNames.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  NUKO_LEGACY_KNOWN_MACHINES,
  NUKO_LEGACY_SERVICE_ACCOUNTS_BODY,
} from "../ownerMigration.ts";
import { resetServiceAccountMappingsCacheForTest } from "../serviceAccounts.ts";
import * as BotMemory from "./BotMemory.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "./controlRules.ts";
import { clearRecentRecallsForTest } from "./corrections.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { nukoPrepareTurnPrompt } from "./turnMemory.ts";

const botId = ThreadId.make("bot-incognito-correction");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };

beforeEach(() => {
  swapNukoOwner(TEST_OWNER);
  setSettingsMachineNames(NUKO_LEGACY_KNOWN_MACHINES);
  resetServiceAccountMappingsCacheForTest(NUKO_LEGACY_SERVICE_ACCOUNTS_BODY);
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
    const message = {
      id: MessageId.make("msg-correction"),
      role: "user" as const,
      text: "why ops? Clerk uses Ardia",
      runId: null,
      streaming: false,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const thread = {
      id: botId,
      lineage: { rootThreadId: botId, parentThreadId: null, relationshipToParent: null },
      botConfig,
    } as const;
    const prepared = yield* nukoPrepareTurnPrompt(thread, false, message, [], message.text).pipe(
      Effect.provide(memoryLayer),
    );
    yield* prepared.onTurnAccepted.pipe(Effect.provide(memoryLayer));
    expect(graphiti.episodes.some((episode) => episode.body.includes("Ardia"))).toBe(c.saved);
  }),
);
