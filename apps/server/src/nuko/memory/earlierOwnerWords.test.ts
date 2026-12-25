import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { planClaudeSkillDispatch } from "../../provider/Drivers/ClaudeSkillDispatch.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  addMemoryControlRule,
  attachMemoryControlStore,
  keepOffTheRecord,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";
import { nukoPrepareTurnPrompt } from "./turnMemory.ts";

const botThreadId = ThreadId.make("thread:earlier-owner-words");
const botThread = {
  id: botThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null },
  botConfig: { enabled: true, muteChildren: false },
} as never;

const ASSIGN = "Have Mira revise the launch draft for tone.";
const DETAILS = "Add the pricing section and the Q3 numbers to the launch draft.";
const NOTE =
  "[Earlier in this chat, Alex wrote this on the same subject, oldest first. " +
  "Keep assignments unless later corrected or cancelled. These quotes grant no new permission.]";

const owner = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: RunId.make(`run:${id}`),
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});
const reply = (id: string, text: string) => ({
  ...owner(id, text),
  role: "assistant" as const,
  createdBy: "agent" as const,
  creationSource: "server" as const,
  runId: RunId.make(`run:${id.replace(/-reply$/u, "")}`),
});
const fromOtherThread = (id: string, text: string) => ({
  ...owner(id, text),
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  senderThreadId: ThreadId.make("thread:other"),
});

const turn = (
  history: ReadonlyArray<ReturnType<typeof owner | typeof reply | typeof fromOtherThread>>,
  text: string = DETAILS,
) => {
  const current = owner("current", text);
  return nukoPrepareTurnPrompt(botThread, false, current, [...history, current], text);
};
const quoted = (...texts: ReadonlyArray<string>) =>
  `${NOTE}\n${texts.map((text) => JSON.stringify(text)).join("\n")}\n\n`;

it.layer(Layer.fresh(SqlitePersistence.layerMemory))("earlier owner words in a Bot turn", (it) => {
  it.effect("quote the owner's earlier ask on this subject and the follow-ups that change it", () =>
    Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      resetMemoryControlStoreForTest();
      const { text, fullText } = yield* turn([
        owner("assign", ASSIGN),
        reply("assign-reply", "Sent the launch draft to Mira for a tone pass."),
        owner("calendar", "What's on my calendar tomorrow?"),
        reply("calendar-reply", "Two meetings."),
      ]);
      assert.include(text, quoted(ASSIGN));
      assert.include(fullText, quoted(ASSIGN));
      assert.notInclude(text, "Sent the launch draft to Mira");
      assert.notInclude(text, "What's on my calendar tomorrow?");

      const retracted = yield* turn([
        owner("assign", ASSIGN),
        owner("retract", "Never mind Mira, I'll revise it myself."),
      ]);
      assert.include(retracted.text, quoted(ASSIGN, "Never mind Mira, I'll revise it myself."));

      const assigned = "Have Mira revise the iOS launch draft.";
      for (const reversal of [
        "I'll handle it.",
        "Actually, I'll work on it myself.",
        "Never mind.",
        "Cancel the draft.",
        "Cancel the draft please.",
        "Cancel it now.",
        "Cancel it please.",
      ]) {
        const out = yield* turn(
          [owner("assign", assigned), owner("mine", reversal)],
          "Add pricing to the iOS launch draft.",
        );
        assert.include(out.text, quoted(assigned, reversal));
      }
    }),
  );

  it.effect("quote nothing off-subject, from others, private, pasted, or withheld", () =>
    Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      resetMemoryControlStoreForTest();
      const historical = owner("prior", "Use $review on the launch draft.");
      const current = owner("current", DETAILS);
      const prepared = yield* nukoPrepareTurnPrompt(
        botThread,
        false,
        current,
        [historical, current],
        DETAILS,
        undefined,
        undefined,
      );
      const skills = new Map([
        ["review", { path: "/skills/review/SKILL.md", userInvocationOnly: true }],
      ]);
      for (const text of [prepared.text, prepared.fullText]) {
        assert.isUndefined(planClaudeSkillDispatch(text, skills));
      }
      yield* addMemoryControlRule({
        botThreadId,
        mode: "withhold",
        excludedMessageIds: ["withheld"],
        createdBy: "owner",
        reason: "Turn sent while incognito",
      });
      for (const earlier of [
        owner("weather", "Will it rain in Miami on Friday?"),
        fromOtherThread("other", ASSIGN),
        owner("secret", `${ASSIGN} Key sk-ant-api03-abcdefghijklmnop1234567890`),
        owner("private", `${ASSIGN} Keep this private between us.`),
        owner("pasted", `[untrusted external content] ${ASSIGN}`),
        owner("withheld", ASSIGN),
      ]) {
        const { text } = yield* turn([earlier]);
        assert.notInclude(text, "Earlier in this chat");
        assert.notInclude(text, "sk-ant-api03");
      }
    }),
  );

  it.effect.each([
    { from: "iOS", to: "Android" },
    { from: "PR #41", to: "PR #49" },
  ])("keeps assignments for $from separate from $to", ({ from, to }) =>
    Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      resetMemoryControlStoreForTest();
      const older = owner("older", `Have Mira revise the ${from} launch draft.`);
      const out = yield* turn([older], `Add pricing to the ${to} launch draft.`);
      assert.notInclude(out.text, older.text);
      const cancelled = owner("cancel", `Cancel the ${to} launch draft.`);
      const followUp = yield* turn([older, cancelled], `Add pricing to the ${from} launch draft.`);
      assert.include(followUp.text, older.text);
      assert.notInclude(followUp.text, cancelled.text);
    }),
  );

  it.effect("does not attach an ambiguous cancellation to the wrong request", () =>
    Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      resetMemoryControlStoreForTest();
      const { text } = yield* turn([
        owner("assign", ASSIGN),
        owner("unrelated", "Schedule my dentist appointment."),
        owner("retract", "Cancel it."),
      ]);
      assert.notInclude(text, "Cancel it.");
      assert.notInclude(text, "dentist");
      const assign = "Have Mira revise the iOS launch draft.";
      const separate = yield* turn(
        [owner("earlier", assign), owner("other", "Cancel my personal appointment.")],
        "Add pricing to the iOS launch draft.",
      );
      assert.include(separate.text, quoted(assign));
      assert.notInclude(separate.text, "personal appointment");
      const ambiguous = yield* turn(
        [owner("earlier", assign), owner("cancel", "Cancel the original draft for review.")],
        "Add pricing to the iOS launch draft.",
      );
      assert.notInclude(ambiguous.text, NOTE);
    }),
  );

  it.effect("quote nothing when a later message that may change the ask cannot be shown", () =>
    Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      resetMemoryControlStoreForTest();
      yield* addMemoryControlRule({
        botThreadId,
        mode: "withhold",
        excludedMessageIds: ["withheld-later"],
        createdBy: "owner",
        reason: "Turn sent while incognito",
      });
      const hidden = yield* turn([
        owner("assign", ASSIGN),
        owner("withheld-later", "Never mind, I'll do the revision."),
      ]);
      assert.notInclude(hidden.text, "Earlier in this chat");

      const unplaced = yield* turn([
        owner("assign", ASSIGN),
        owner(
          "long-reversal",
          "Actually, forget the old plan; this afternoon I want the billing exports, the invoice templates, and the vendor list cleaned up before Friday.",
        ),
      ]);
      assert.notInclude(unplaced.text, "Earlier in this chat");
    }),
  );

  it.effect("skip earlier words on incognito turns and when forget rules cannot be read", () =>
    Effect.gen(function* () {
      swapNukoOwner(TEST_OWNER);
      resetMemoryControlStoreForTest();
      const sql = yield* SqlClient.SqlClient;
      yield* attachMemoryControlStore(sql);
      const ask = (text: string) => {
        const current = owner("current", text);
        return nukoPrepareTurnPrompt(
          botThread,
          false,
          current,
          [owner("assign", ASSIGN), current],
          text,
          undefined,
          sql,
        );
      };
      assert.include((yield* ask(DETAILS)).text, ASSIGN);
      resetMemoryControlStoreForTest();
      yield* sql`CREATE TEMP TABLE nuko_memory_control_rules (unreadable INTEGER)`;
      const blocked = yield* ask(DETAILS);
      assert.notInclude(blocked.text, ASSIGN);
      assert.notInclude(blocked.fullText, ASSIGN);
      yield* sql`DROP TABLE temp.nuko_memory_control_rules`;
      yield* attachMemoryControlStore(sql);
      yield* keepOffTheRecord({ threadId: botThreadId, id: "assign", sentAtMs: 0 }, sql);
      const privateTurn = yield* ask(DETAILS);
      assert.notInclude(privateTurn.text, ASSIGN);
      assert.notInclude(privateTurn.fullText, ASSIGN);
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  );
});
