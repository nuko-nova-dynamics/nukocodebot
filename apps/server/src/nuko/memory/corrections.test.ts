import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { swapNukoOwner } from "../owner.ts";
import { searchKnowledge } from "../rsi/knowledge.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import { resetServiceAccountMappingsCacheForTest } from "../serviceAccounts.ts";
import { TEST_OWNER } from "../testOwner.ts";
import * as BotMemory from "./BotMemory.ts";
import { attachMemoryControlStore, resetMemoryControlStoreForTest } from "./controlRules.ts";
import { parseMemoryCorrection } from "./corrections.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";
import { TEST_SERVICE_ACCOUNTS_BODY } from "./serviceAccounts.testkit.ts";
import { makeTurnMemory, nukoPrepareTurnPrompt } from "./turnMemory.ts";
import { swapBotDecidesOffTheRecord } from "./offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const botId = ThreadId.make("bot-corrections");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };
const thread = {
  id: botId,
  lineage: { rootThreadId: botId, parentThreadId: null, relationshipToParent: null },
  botConfig,
} as const;
const inline = (write: Effect.Effect<void>) => write;
const ownerMessage = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});
const fact = (uuid: string, text: string) => ({
  uuid,
  fact: text,
  valid_at: null,
  invalid_at: null,
  created_at: "2026-11-28T10:00:00+00:00",
});

beforeEach(() => {
  swapNukoOwner(TEST_OWNER);
  resetServiceAccountMappingsCacheForTest(TEST_SERVICE_ACCOUNTS_BODY);
});
afterEach(resetMemoryControlStoreForTest);

const setup = Effect.gen(function* () {
  const graphiti = yield* graphitiFixture;
  graphiti.facts.set("nuko-shared", [fact("trash", "Trash goes out every Tuesday night.")]);
  graphiti.facts.set(`nuko-bot-${botId}`, [
    fact("choir", "Choir practice is every Tuesday."),
    fact("old-host", "Deploy the website to Fly.io."),
  ]);
  const settings = { graphiti: graphiti.config };
  const layer = Layer.succeed(
    BotMemory.BotMemory,
    BotMemory.make(settings, () => Effect.succeed(botConfig), { background: inline }),
  );
  const acceptOwnerTurnTwice = Effect.fnUntraced(function* (text: string) {
    const message = ownerMessage("said", text);
    const prepared = yield* nukoPrepareTurnPrompt(thread, false, message, [], text);
    yield* prepared.onTurnAccepted;
    yield* prepared.onTurnAccepted;
  }, Effect.provide(layer));
  const promptAfterRestart = (text: string) =>
    makeTurnMemory(settings, { background: inline })(
      botId,
      ownerMessage("asked", text),
      [],
      "Prompt",
    );
  const saved = () => graphiti.episodes.filter(({ source }) => source === "text");
  const remember = (text: string) =>
    BotMemory.BotMemory.pipe(
      Effect.flatMap((memory) => memory.remember(botId, text)),
      Effect.provide(layer),
    );
  return { graphiti, acceptOwnerTurnTwice, promptAfterRestart, remember, saved };
});

it.live.each([
  { says: "The dentist appointment moved from Tuesday to Thursday." },
  { says: "We switched the website from Fly.io to Railway." },
  { says: "The dentist called. Use Thursday instead of Tuesday." },
])("news of a change ends no memory and saves no rule: $says", ({ says }) =>
  Effect.gen(function* () {
    const { graphiti, acceptOwnerTurnTwice, promptAfterRestart, saved } = yield* setup;
    yield* acceptOwnerTurnTwice(says);
    expect(graphiti.ends).toEqual([]);
    expect(saved()).toEqual([]);
    const prompt = yield* promptAfterRestart("What happens every Tuesday?");
    expect(prompt).toContain("Trash goes out every Tuesday night.");
    expect(prompt).toContain("Choir practice is every Tuesday.");
  }),
);

it.live.each([
  { says: "Use Railway instead of Fly.io." },
  { says: "We don't use Fly.io any more, we use Railway." },
])("a later turn follows the owner's correction, and no memory ends: $says", ({ says }) =>
  Effect.gen(function* () {
    const { graphiti, acceptOwnerTurnTwice, promptAfterRestart, saved } = yield* setup;
    yield* acceptOwnerTurnTwice(says);
    expect(saved()).toHaveLength(1);
    expect(yield* promptAfterRestart("Where does the website deploy?")).toContain(
      `[Source: Alex] ${says}`,
    );
    expect(graphiti.ends).toEqual([]);
  }),
);

it.live("the turn that corrects a memory still shows it, so the Bot can forget it", () =>
  Effect.gen(function* () {
    const { promptAfterRestart } = yield* setup;
    expect(yield* promptAfterRestart("Use Railway instead of Fly.io for the website.")).toContain(
      "Deploy the website to Fly.io.",
    );
  }),
);

it("keeps the correction when it cuts a long message down", () => {
  const says = `${"The site was slow. ".repeat(60)}Use Railway instead of Fly.io. ${"Thank you. ".repeat(60)}`;
  const text = parseMemoryCorrection(says)?.text;
  expect(text).toContain("Use Railway instead of Fly.io.");
  expect(text?.length).toBeLessThan(says.length / 2);
});

it.live("a correction leaves a like-worded fact about something else in use", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* attachMemoryControlStore(sql);
    const { acceptOwnerTurnTwice, remember } = yield* setup;
    const payouts = "[Scope: service=Stripe] For Stripe, use 7d instead of 3d for payouts.";
    yield* remember(payouts);
    yield* acceptOwnerTurnTwice("For Stripe, use 30d instead of 14d for trials.");
    const facts = yield* searchKnowledge(sql, {
      botThreadId: botId,
      allowedProjectIds: [],
      query: "Stripe payouts",
    });
    expect(facts.map(({ claim, status }) => ({ claim, status }))).toContainEqual({
      claim: payouts,
      status: "active",
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("a correction that names services takes no scope from the Bot's last reply", () => {
  const reply = "The GitHub pull request is open.";
  expect(parseMemoryCorrection("Use Railway instead of Vercel.", reply)?.scope).toBeUndefined();
  expect(parseMemoryCorrection("why ops? use Ardia", reply)?.scope).toEqual({ service: "GitHub" });
});
