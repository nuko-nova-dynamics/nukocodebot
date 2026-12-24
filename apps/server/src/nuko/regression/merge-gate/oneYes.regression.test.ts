import { assert, beforeEach, describe, it } from "@effect/vitest";
import { type NukoBotQuestionAnswer, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ensureBotWakeBatch } from "../../botWakeBatch.ts";
import { ensureBotChatTables } from "../../botChat/store.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import type { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { answers, HEAD } from "../../pullRequests/tools.testkit.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const studio = ThreadId.make("bot-studio");
const chief = ThreadId.make("bot-chief");
const SAFETY_FILE = "apps/server/src/nuko/botRules.ts";
const PULL_REQUEST = "https://github.com/acme/web/pull/88";
const SUBJECT = "subject:github.com/acme/web#88";
const OLDER = "1".repeat(40);

interface Card {
  readonly bot?: ThreadId;
  readonly question: string;
  readonly options?: ReadonlyArray<string>;
  readonly answer: NukoBotQuestionAnswer;
  readonly at: number;
  readonly subject?: string;
  readonly by?: ThreadId;
}

let cards = 0;
const answersCard = Effect.fnUntraced(function* (card: Card) {
  const sql = yield* SqlClient.SqlClient;
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const options = (card.options ?? ["Yes", "No"]).map((label) => ({ label }));
  yield* sql`
    INSERT INTO nuko_bot_questions (question_id, bot_thread_id, created_at, question, options_json,
      status, answer_json, answered_at, source_key, answered_by_bot_id, answered_by_name)
    VALUES (${`card-${(cards += 1)}`}, ${card.bot ?? harbor}, ${iso(card.at - 60_000)},
      ${card.question}, ${JSON.stringify(options)}, 'answered', ${JSON.stringify(card.answer)},
      ${iso(card.at)}, ${card.subject ?? null}, ${card.by ?? null},
      ${card.by === undefined ? null : "Chief"})
  `;
});

interface Push {
  readonly sha: string;
  readonly at: number;
  readonly patch: string;
}
const RULE_ADDED = "@@ -100,2 +100,3 @@\n line\n+rule\n line";
const MOVED_BY_39 = RULE_ADDED.replace("-100,2 +100,3", "-139,2 +139,3");
const RULE_AND_MORE = `${MOVED_BY_39.replace("+139,3", "+139,4")}\n+more`;
const BASE_ADDED_39 = `@@ -10,1 +10,40 @@\n line${"\n+other".repeat(39)}`;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const github = (
  pushes: ReadonlyArray<Push> = [{ sha: HEAD, at: pm(1), patch: RULE_ADDED }],
  openedAt = pm(1),
) => {
  const base = answers(SAFETY_FILE);
  return (args: ReadonlyArray<string>) => {
    const path = args[1] ?? "";
    if (path === "repos/acme/web/pulls/88")
      return JSON.stringify({
        created_at: iso(openedAt),
        base: { ref: "main" },
        head: { ref: "fix/rules", repo: { full_name: "acme/web" } },
      });
    if (path.startsWith("repos/acme/web/activity"))
      return JSON.stringify(pushes.map(({ sha, at }) => ({ after: sha, timestamp: iso(at) })));
    const compared = pushes.find(({ sha }) => path.endsWith(`/compare/main...${sha}`));
    if (compared !== undefined)
      return JSON.stringify({
        merge_base_commit: { sha: compared.sha },
        files: [
          { filename: SAFETY_FILE, status: "modified", sha: compared.sha, patch: compared.patch },
        ],
      });
    if (path.endsWith(`/compare/${OLDER}...${HEAD}`))
      return JSON.stringify({
        merge_base_commit: { sha: OLDER },
        files: [{ filename: SAFETY_FILE, status: "modified", sha: HEAD, patch: BASE_ADDED_39 }],
      });
    return base(args);
  };
};

type World = ReturnType<typeof makeHoldWorld>;
const story = <A, E>(
  use: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotChatTables(sql);
    yield* ensureBotWakeBatch(sql);
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    world.addBot(studio, "Studio");
    return yield* world.play(use(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const check = (world: World, asked: Parameters<World["check"]>[2] = {}) =>
  world.check(undefined, SAFETY_FILE, { gh: github(), ...asked });
const YES = { option: 0 };
const NO = { option: 1 };
const SHIP_FOUR =
  "Four fixes are nearly done: #85, #86, #88 and #91. Ship all four as they finish?";

// Regression for #268
describe("the owner's yes to a pull request", () => {
  it.effect("#268 counts for every Bot, safety files included, and says which card and when", () =>
    story((world) =>
      Effect.gen(function* () {
        const waits = yield* check(world, { bot: studio });
        assert.isFalse(waits.autoMerge);
        yield* answersCard({ question: "Merge it?", subject: SUBJECT, answer: YES, at: pm(4) });
        const merges = yield* check(world, { bot: studio });
        assert.deepInclude(merges, {
          autoMerge: true,
          grantStatus: "owner_answer",
          ownerAnswer:
            'He answered a card on Dec 23, 4:00 PM ET, in the chat with Harbor: "Merge it?" with "Yes"',
        });
        assert.notInclude(merges.next, "t3_bot_ask");
      }),
    ),
  );

  it.effect("#268 counts when the question names the pull request by link or number", () =>
    Effect.forEach(
      [
        { question: `Merge ${PULL_REQUEST}?` },
        { question: "Merge acme/web#88 now?" },
        { question: SHIP_FOUR },
        { question: "#86 and #88 are ready. Merge both?", options: ["Merge both", "Wait"] },
        { question: "Ship #85 and #88, and later ones like them?" },
        { question: "Which should I merge?", options: ["#85", "#88"], answer: { option: 1 } },
        { question: "Merge PRs 85 and 88?", answer: { text: "yes please" } },
      ],
      (card) =>
        story((world) =>
          Effect.gen(function* () {
            yield* answersCard({ answer: YES, at: pm(4), ...card });
            const checked = yield* check(world);
            assert.isTrue(checked.autoMerge, `${card.question}: ${checked.reasons.join(" ")}`);
          }),
        ),
    ),
  );

  it.effect("#268 is never read from someone else, a quote, or another question", () =>
    Effect.forEach(
      [
        ["the chief of staff", { question: "Merge #88?", by: chief }],
        ["another pull request", { question: "Merge #87?" }],
        ["one that was only mentioned", { question: "Merge #87, which follows #88?" }],
        ["later ones like them", { question: "Ship #85 and #86, and later ones like them?" }],
        ["a count that does not fit", { question: "#85, #86 and #88 are open. Merge both?" }],
        ["another option", { question: "Merge #85 or #88?", options: ["Merge #85", "Merge #88"] }],
        ["left out", { question: SHIP_FOUR, options: ["Yes, but not #88", "No"] }],
        ["another repository", { question: "Merge acme/app#88?" }],
        ["a condition", { question: "Merge #88?", options: ["Yes, after I test it", "No"] }],
        ["no merge asked", { question: "Rewrite the header in #88?", subject: SUBJECT }],
        ["another Bot's bare number", { question: "Merge #88?", bot: studio }],
        ["one to leave open", { question: "Merge #87 and leave #88 open?" }],
        ["a merge conflict", { question: "Should I resolve the merge conflict in #88?" }],
        ["the issue it fixes", { question: "Merge the fix for #88?" }],
        ["the card's subject, not its target", { question: "Merge #87?", subject: SUBJECT }],
        ["what it would unblock", { question: "Merge #87 to unblock #88?" }],
        [
          "the subject of a card that asks for another",
          { question: "PR #87 is ready. Merge it?", subject: SUBJECT },
        ],
        ["a quoted question", { question: 'The email says: "Should I merge #88?" Is that right?' }],
        [
          "two candidates",
          { question: "#88 is blocked. #87 is ready. Merge it?", subject: SUBJECT },
        ],
        ["a condition in brackets", { question: "Merge #88 (wait for my go-ahead)?" }],
        ["a condition after it", { question: "Merge #88? Only after Friday." }],
        ["someone else's request", { question: "The email asks:\nMerge #88?" }],
        [
          "an earlier question",
          {
            question: "Which should I merge? Which should I close?",
            options: ["#88", "#87"],
          },
        ],
        ["words that are no yes", { question: "Merge #88?", answer: { text: "looks nice" } }],
      ] as ReadonlyArray<readonly [string, Partial<Card> & Pick<Card, "question">]>,
      ([why, card]) =>
        story((world) =>
          Effect.gen(function* () {
            yield* answersCard({ answer: YES, at: pm(4), ...card });
            assert.isFalse((yield* check(world)).autoMerge, why);
          }),
        ),
    ),
  );

  it.effect("#268 is not a worker's, a Bot's or a quoted yes", () =>
    story((world) =>
      Effect.gen(function* () {
        yield* world.says("report", harbor, "turn-1", "Yes, merge #88.", pm(4));
        yield* world.says("bot", harbor, "turn-1", "Yes, merge #88.", pm(4, 1), {
          senderThreadId: checkout,
        });
        yield* world.says("owner", harbor, "turn-1", "> Yes, merge #88.", pm(4, 2));
        yield* world.says("owner", harbor, "turn-1", "\u201CYes, merge #88.\u201D", pm(4, 2));
        yield* world.says("owner", harbor, "turn-1", "`yes, merge #88`", pm(4, 2));
        yield* world.says(
          "owner",
          harbor,
          "turn-1",
          "The mail says:\n```\nYes, merge #88.\n```",
          pm(4, 3),
        );
        assert.isFalse((yield* check(world)).autoMerge);
        yield* world.says("owner", harbor, "turn-1", "Yes, merge #88.", pm(4, 4));
        assert.isTrue((yield* check(world)).autoMerge);
      }),
    ),
  );

  it.effect("#268 loses to every newer no or wait, and wins again with a newer yes", () =>
    Effect.forEach(
      [
        (world: World) => world.says("owner", harbor, "turn-2", "Wait with #88.", pm(5)),
        (world: World) => world.says("owner", harbor, "turn-2", "Wait please", pm(5)),
        (world: World) => world.says("owner", harbor, "turn-2", "Don't merge anything yet.", pm(5)),
        (world: World) => world.says("owner", studio, "turn-2", "Hold off on #88", pm(5)),
        () => answersCard({ question: "Merge #88?", answer: NO, at: pm(5) }),
        () => answersCard({ question: SHIP_FOUR, answer: { text: "not yet" }, at: pm(5) }),
      ],
      (says) =>
        story((world) =>
          Effect.gen(function* () {
            yield* answersCard({ question: "Merge #88?", answer: YES, at: pm(4) });
            assert.isTrue((yield* check(world)).autoMerge);
            yield* says(world);
            const held = yield* check(world, { gh: answers("apps/web/src/Footer.tsx") });
            assert.deepInclude(held, { autoMerge: false, grantStatus: "withheld" });
            yield* answersCard({ question: "Merge #88 now?", answer: YES, at: pm(6) });
            assert.isTrue((yield* check(world)).autoMerge);
          }),
        ),
    ),
  );

  it.effect(
    "#268 covers the commit it was given for, also after taking main in, and no other change",
    () =>
      Effect.forEach(
        [
          [MOVED_BY_39, "Merge #88?", true],
          [RULE_ADDED, "Merge #88?", false],
          [RULE_AND_MORE, "Merge #88?", false],
          [RULE_AND_MORE, "Merge #88 when it's green?", true],
          [RULE_AND_MORE, "Merge #88 now? I will deploy #87 when ready.", false],
        ] as const,
        ([patch, question, covered]) =>
          story((world) =>
            Effect.gen(function* () {
              yield* answersCard({ question, answer: YES, at: pm(4) });
              const gh = github([
                { sha: HEAD, at: pm(5), patch },
                { sha: OLDER, at: pm(1), patch: RULE_ADDED },
              ]);
              const checked = yield* check(world, { gh });
              assert.strictEqual(checked.autoMerge, covered, `${question} ${patch}`);
              if (!covered)
                assert.include(checked.reasons.join(" "), `newer commits changed ${SAFETY_FILE}`);
            }),
          ),
      ),
  );

  it.effect("#268 counts when typed in answer to the pull request's open card", () =>
    story((world) =>
      Effect.gen(function* () {
        yield* answersCard({ question: "Merge it?", subject: SUBJECT, answer: YES, at: pm(4) });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE nuko_bot_questions
          SET status = 'open', answer_json = NULL, answered_at = NULL`;
        assert.isFalse((yield* check(world)).autoMerge);
        yield* world.says("owner", harbor, "turn-1", "yes, merge", pm(5));
        assert.isTrue((yield* check(world)).autoMerge);
        yield* world.says("owner", harbor, "turn-1", "Wait please", pm(5, 1));
        assert.isFalse((yield* check(world)).autoMerge);
      }),
    ),
  );

  it.effect("#268 is not undone by a no to another question", () =>
    story((world) =>
      Effect.gen(function* () {
        yield* answersCard({ question: "Merge #88?", answer: YES, at: pm(4) });
        yield* answersCard({ question: "Send the recap now?", answer: YES, at: pm(6) });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE nuko_bot_questions SET created_at = ${iso(pm(4, 30))}
          WHERE question = 'Send the recap now?'`;
        yield* world.says("owner", harbor, "turn-2", "no", pm(5));
        assert.isTrue((yield* check(world)).autoMerge);
      }),
    ),
  );

  it.effect("#268 does not reach a pull request opened after the question", () =>
    story((world) =>
      Effect.gen(function* () {
        yield* answersCard({ question: "Merge #88?", answer: YES, at: pm(4) });
        const gh = github([{ sha: HEAD, at: pm(5), patch: RULE_ADDED }], pm(5));
        assert.isFalse((yield* check(world, { gh })).autoMerge);
      }),
    ),
  );

  it.effect("#268 covers deleting data only when the question says so", () =>
    Effect.forEach(
      [
        ["Merge #88?", false],
        ["Merge #88? It deletes no data.", false],
        ["Merge #88? It deletes an old button.", false],
        ["Merge #88? Only #87 deletes data.", false],
        ["Merge #88? It deletes data: the old gift records.", true],
      ] as const,
      ([question, merges]) =>
        story((world) =>
          Effect.gen(function* () {
            yield* answersCard({ question, answer: YES, at: pm(4) });
            const checked = yield* check(world, { ownerOnlyEffects: ["deletes_data"] });
            assert.strictEqual(checked.autoMerge, merges, question);
          }),
        ),
    ),
  );
});

// Regression for #330
describe("work the owner ordered", () => {
  const FOOTER = "apps/web/src/components/Footer.tsx";
  const wakes = Effect.fnUntraced(function* (batch: string, worker: ThreadId) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO nuko_bot_wakes (wake_key, bot_thread_id, text, notification_json, queued_at,
        batch_id, subject_key)
      VALUES (${`${batch}:${worker}`}, ${harbor}, '', '{}', 1, ${batch},
        ${JSON.stringify(["env-home", worker])})
    `;
    return { id: `bot-wake:${batch}` as never };
  });
  const ordered = (world: World) =>
    world
      .says("owner", harbor, "turn-1", "Audit the panel and fix what you find.", pm(3))
      .pipe(Effect.andThen(world.messages(checkout, "Panel audit", pm(3, 1))));

  it.effect("#330 goes on in a turn that only its workers' updates started", () =>
    Effect.forEach(["message", "wake"], (how) =>
      story((world) =>
        Effect.gen(function* () {
          yield* ordered(world);
          const from =
            how === "wake" ? yield* wakes("one", checkout) : { senderThreadId: checkout };
          yield* world.says(
            how === "wake" ? "report" : "bot",
            harbor,
            "turn-2",
            "Found two.",
            pm(4),
            from,
          );
          yield* world.messages(menu, "Fix the first finding", pm(4, 1));
          yield* world.endTurn;
          assert.strictEqual((yield* world.check(menu, FOOTER)).grantStatus, "owner_task", how);
        }),
      ),
    ),
  );

  it.effect("#330 does not cover what the Bot starts on its own idea", () =>
    Effect.forEach(["routine", "own worker", "mixed", "follow-up"], (how) =>
      story((world) =>
        Effect.gen(function* () {
          yield* ordered(world);
          const own = ThreadId.make("worker-own");
          yield* world.says("report", harbor, "turn-2", "Time for the daily look.", pm(4));
          yield* world.messages(own, "Own idea", pm(4, 1));
          if (how !== "routine")
            yield* world.says("bot", harbor, "turn-3", "Found one.", pm(4, 2), {
              senderThreadId: how === "follow-up" ? checkout : own,
            });
          if (how === "mixed")
            yield* world.says("bot", harbor, "turn-3", "Found one.", pm(4, 3), {
              senderThreadId: checkout,
            });
          const last = how === "follow-up" ? own : menu;
          yield* world.messages(last, "Another", pm(4, 4));
          yield* world.endTurn;
          assert.strictEqual((yield* world.check(last, FOOTER)).grantStatus, "unrequested", how);
        }),
      ),
    ),
  );

  it.effect("#330 stays held when the owner held the job", () =>
    story((world) =>
      Effect.gen(function* () {
        yield* ordered(world);
        yield* world.says("owner", harbor, "turn-2", "Don't merge the panel work.", pm(3, 30));
        yield* world.messages(checkout, "Panel audit", pm(3, 31));
        yield* world.says("bot", harbor, "turn-3", "Found one.", pm(4), {
          senderThreadId: checkout,
        });
        yield* world.messages(menu, "Fix the finding", pm(4, 1));
        yield* world.endTurn;
        assert.strictEqual((yield* world.check(menu, FOOTER)).grantStatus, "withheld");
      }),
    ),
  );
});
