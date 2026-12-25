import { assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { ownerMessageWithholdsMerge } from "../../constitution/lineage.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { input } from "../../pullRequests/tools.testkit.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm, type Reading } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const WAIT = "We still have to go over it. Let me see the new version first, wait for me.";
const url = input.pullRequestUrl;
const card = (question: string, picked: string) => `> ${question}\n>\n> ${picked}\n\nA`;

const checkAfter = (
  said: ReadonlyArray<readonly [string, ReturnType<Reading>]>,
  subject?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-1", "Fix the totals and draw a new menu.", pm(3));
        yield* world.messages(checkout, "Checkout totals", pm(3, 1));
        yield* world.messages(menu, "Cafe menu design", pm(3, 2));
        for (const [index, [words]] of said.entries()) {
          yield* words.startsWith(">")
            ? world.taps(
                `card-${index}`,
                `turn-said-${index}`,
                words,
                pm(4 + index),
                pm(4 + index),
                subject,
              )
            : world.says("owner", harbor, `turn-said-${index}`, words, pm(4 + index));
          yield* world.messages(checkout, "Checkout totals", pm(4 + index, 1));
        }
        yield* world.says("report", harbor, "turn-watch", "All checks passed.", pm(9));
        const readings = Object.fromEntries(said);
        return yield* world.check(
          checkout,
          undefined,
          (text) => readings[text] ?? { means: "nothing" },
        );
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const holds = { means: "holds" } as const;
const allows = { means: "allows" } as const;
const ofTheMenu = { means: "otherJob", job: menu } as const;

// Regression for #413
it.effect("#413 a wait of an unknown job holds, and says what to ask the owner", () =>
  Effect.gen(function* () {
    const held = yield* checkAfter([[WAIT, { means: "unclear", seemsAbout: "the menu draft" }]]);
    assert.isFalse(held.autoMerge);
    assert.strictEqual(held.grantStatus, "withheld");
    const reasons = held.reasons.join(" ");
    assert.include(reasons, "He wrote on Dec 23, 4:00 PM ET, in the chat with Harbor");
    assert.include(reasons, WAIT);
    assert.include(reasons, "It seems to be about: the menu draft.");
    assert.include(held.next, "one question for every pull request that message holds");
  }),
);

// Regression for #413
it.effect("#413 a wait of another job is set aside with its quote and that job", () =>
  Effect.gen(function* () {
    const passed = yield* checkAfter([[WAIT, ofTheMenu]]);
    assert.isTrue(passed.autoMerge);
    assert.lengthOf(passed.setAside ?? [], 1);
    assert.strictEqual(passed.setAside![0]!.job, menu);
    assert.include(passed.setAside![0]!.quote, "wait for me");
  }),
);

// Regression for #413
it.effect("#413 a refusal that names the pull request is never another job's", () =>
  Effect.forEach([`Don't merge ${url} yet.`, "Don't merge #88 or the menu yet."], (refusal) =>
    Effect.gen(function* () {
      const checked = yield* checkAfter([[refusal, ofTheMenu]]);
      assert.strictEqual(checked.grantStatus, "withheld", refusal);
      assert.isUndefined(checked.setAside);
    }),
  ),
);

// Regression for #413
it.effect("#413 a refusal that names another pull request can be that one's", () =>
  Effect.gen(function* () {
    const other = "https://github.com/acme/web/pull/87";
    const ofTheOther = { means: "otherJob", job: other } as const;
    const passed = yield* checkAfter([["Don't merge #87 yet.", ofTheOther]]);
    assert.strictEqual(passed.grantStatus, "owner_task");
    assert.strictEqual(passed.setAside![0]!.job, other);
    const picked = card("Which should wait, #87 or #88?", "A. Hold #87");
    assert.strictEqual((yield* checkAfter([[picked, ofTheOther]])).grantStatus, "owner_task");
    for (const more of ["And don't merge #88 either.", "Actually, don't merge either."]) {
      const both = picked.concat("\n", more);
      assert.strictEqual((yield* checkAfter([[both, ofTheOther]])).grantStatus, "withheld", more);
    }
    const no = card(`Merge ${url}?`, "B. No\n> Finish #87 first.");
    assert.strictEqual((yield* checkAfter([[no, ofTheOther]])).grantStatus, "withheld");
    const unlinked = card("Merge the totals?", "B. No\n> Finish #87 first.");
    assert.strictEqual((yield* checkAfter([[unlinked, ofTheOther]])).grantStatus, "withheld");
    for (const question of [`Merge ${url}?`, "Merge #88?", "Merge the totals?"]) {
      const first = card(question, "B. Wait for #87 first");
      const checked = yield* checkAfter([[first, ofTheOther]]);
      assert.strictEqual(checked.grantStatus, "withheld", question);
    }
    const typed = "No, finish #87 first. Don't merge it.";
    assert.strictEqual((yield* checkAfter([[typed, ofTheOther]])).grantStatus, "withheld");
    const unnamed = yield* checkAfter([["Don't merge it yet.", ofTheOther]]);
    assert.strictEqual(unnamed.grantStatus, "withheld");
  }),
);

// Regression for #413
it.effect("#413 a card's yes ends a wait only for the pull requests it names", () =>
  Effect.gen(function* () {
    const yes = "A. Yes, merge it";
    const other = "https://github.com/acme/web/pull/87";
    const cases = [
      [[card(`Merge ${url}?`, yes)], "owner_task"],
      [[card("Merge acme/web#88?", yes)], "owner_task"],
      [[card("Merge acme/web PR #88?", "A. Yes, merge #88")], "owner_task"],
      [[card(`Merge ${other} and ${url}?`, yes)], "owner_task"],
      [[card(`Merge ${other}?`, yes)], "withheld"],
      [[card("Merge PR #88?", yes)], "withheld"],
      [[card("Put the new menu live?", yes)], "withheld"],
      [[card("Merge other/place#88?", yes)], "withheld"],
      [[card("Merge other/place PR #88?", "A. Yes, merge #88")], "withheld"],
      [[card(`Merge ${other} or ${url}?`, "A. Merge #87")], "withheld"],
      [[card(`Merge ${other} or ${url}?`, "A. Merge #88")], "owner_task"],
      [[card(`Merge ${other} or ${url}?`, "A. Merge #87\n> I show you #88 tomorrow.")], "withheld"],
      [[card(`Merge ${url}?`, yes), "Don't merge it after all."], "withheld"],
      [[card(`Merge ${other}?`, yes).concat("\nAnd show me #88 tomorrow.")], "withheld"],
      [[`> Merge ${other} or ${url}?\n\nYes, merge #87. Show me #88 tomorrow.`], "withheld"],
      [[`> Merge ${other} or ${url}?\n\nYes, merge #88.`], "owner_task"],
      [[card("Merge acme/web#88 or other/place#88?", "A. Merge other/place#88")], "withheld"],
      [[card("Merge acme/web#88 or other/place#88?", "A. Merge #88")], "withheld"],
      [[card("Merge acme/web#88 or other/place#88?", "A. Merge acme/web#88")], "owner_task"],
      [[card(`Merge ${other} and ${url}?`, yes).concat("\nMerge #87 only.")], "withheld"],
      [[card(`Merge ${other} and ${url}?`, yes).concat("\nMerge #88 only.")], "owner_task"],
      [[card(`Merge ${other} and ${url}?`, yes).concat("\nThanks!")], "owner_task"],
      [[card(`Merge ${other} and ${url}?`, "A. Merge all but #88")], "withheld"],
      [[card(`Merge everything except ${url}?`, yes)], "withheld"],
      [[card(`Add screenshots to ${url}?`, "A. Yes, add them")], "withheld"],
      [[card(`Put ${url} live?`, "A. Yes, tonight")], "withheld"],
      [[card(`Merge ${other} and ${url}?`, "A. Merge #87, hold #88")], "withheld"],
      [[card(`Merge ${other} and ${url}?`, "A. Merge #88, hold #87")], "owner_task"],
      [[card(`Merge ${other} and ${url}?`, "A. Merge #87 and #88")], "owner_task"],
      [[card(`Merge ${other} after ${url} passes?`, yes)], "withheld"],
      [[card("Merge acme/web#87 tonight?", "A. Yes, merge #87 and #88")], "owner_task"],
      [[card("Merge acme/web#87 and #88?", yes)], "owner_task"],
      [[card("Merge acme/web#87, but don't merge acme/web#88?", yes)], "withheld"],
      [[card("Merge acme/web#87 and hold #88?", yes)], "withheld"],
      [[card("Merge acme/web#87, but don't merge #88 and #89?", yes)], "withheld"],
      [[card("Merge acme/web#87 after the tests of #86 and #88?", yes)], "withheld"],
      [[card("Merge acme/api#87 and #88?", yes)], "withheld"],
      [[card("Merge these?", "A. Yes, merge #87 and #88")], "withheld"],
      [[card(`Merge the totals? They need ${url} first.`, yes)], "withheld"],
      [[`> Merge ${other} and ${url}?\n\nMerge #87 after #88 passes.`], "withheld"],
      [[`> Merge ${other} and ${url}?\n\nYes, merge #87 and #88.`], "owner_task"],
    ] as const;
    const results = yield* Effect.forEach(cases, ([said]) =>
      checkAfter([
        [WAIT, holds],
        ...said.map((text) => [text, text.startsWith(">") ? allows : holds] as const),
      ]),
    );
    assert.deepStrictEqual(
      results.map(({ grantStatus }, index) => [cases[index]![0], grantStatus]),
      cases.map(([said, status]) => [said, status]),
    );
    assert.include(results[4]!.reasons.join(" "), "This yes does not name this pull request");
  }),
);

// Regression for #413
it("#413 the small print under a picked yes to merge is not a refusal", () => {
  const answers = [
    [
      "A. Yes, merge all three once they pass\n> Recommended. If one fails, I don't merge it.",
      false,
    ],
    ["A. Yes, merge\n> No app update needed; it applies to the next publish", false],
    ["A. Yes, merge #87\n> If one fails, I don't merge it. Don't merge #88.", true],
    ["A. Yes, merge #87 but don't merge #88\n> If it fails, I don't merge it.", true],
    ["A. Yes, merge it\n> Ask me first before the next one.", true],
    ["C. Skip screenshots, ship it\n> I'll check it myself after the update", false],
    ["A. Stop-hook checks for workers\n> A worker cannot finish early.", false],
    ["B. On my phone later\n> Skip the screenshots for now", false],
    ["B. Tomorrow\n> Wait until I looked at it", true],
    ["C. Skip it", true],
    ["A. Yes, merge it\n> No, wait until tomorrow.", true],
    ["A. Yes, merge it\n> No need to wait for the app.", true],
    ["A. Yes, merge it\n> No client sees a change.", false],
    ["B. Stop", true],
    ["A. Yes, both\n> If one fails, I don't merge it.", true],
    ["B. No, leave it\n> If one fails, I don't merge it.", true],
  ] as const;
  assert.deepStrictEqual(
    answers.map(([picked]) => [picked, ownerMessageWithholdsMerge(card("Merge them?", picked))]),
    answers.map(([picked, holds]) => [picked, holds]),
  );
  const typed = card("Merge them?", "A. Yes, merge it").concat("\nBut don't merge it before noon.");
  assert.isTrue(ownerMessageWithholdsMerge(typed));
});

// Regression for #413
it.effect("#413 a no on a card about something else is set aside, and always listed", () =>
  Effect.gen(function* () {
    const no = (question: string, picked = "B. No, leave it") => card(question, picked);
    const cases = [
      [no("Someone may have given $500 twice. Should we ask the donor?"), "owner_task"],
      [no("Replace the 8 access tokens?"), "owner_task"],
      [no("Merge the new totals?"), "withheld"],
      [no("Put the new totals live tonight?"), "withheld"],
      [no("Is PR 88 fine as it is?"), "withheld"],
      [no("Install the new app version?"), "withheld"],
      [no("Ask the donor?").concat("\nHold this for now."), "withheld"],
      [no("Ask the donor?", "B. No, and don't merge anything today"), "withheld"],
      [no(`¿Lo publicamos? ${url}`), "withheld"],
      [no("¿Lo publicamos esta noche?"), "withheld"],
      [no("¿Lo lanzamos el lunes?"), "withheld"],
      ["No, leave it.", "owner_task"],
      ["Wait for me.", "withheld"],
    ] as const;
    const results = yield* Effect.forEach(cases, ([said]) =>
      checkAfter([[said, { means: "nothing" }]]),
    );
    assert.deepStrictEqual(
      results.map(({ grantStatus }, index) => [cases[index]![0], grantStatus]),
      cases.map(([said, status]) => [said, status]),
    );
    assert.include(results[0]!.setAside![0]!.quote, "Should we ask the donor?");
    assert.include(results[0]!.next, "Should we ask the donor?");
    const held = yield* checkAfter([[cases[0][0], holds]]);
    assert.strictEqual(held.grantStatus, "withheld");
  }),
);

// Regression for #413
it.effect("#413 the pull request a card was asked about decides before its words", () =>
  Effect.gen(function* () {
    const other = "https://github.com/acme/web/pull/87";
    const nothing = { means: "nothing" } as const;
    const cases = [
      [[["Good as it is?", "B. No", nothing]], url, "withheld"],
      [[["Ship it?", "B. No", nothing]], other, "owner_task"],
      [[["Ship it?", "B. No", nothing]], undefined, "withheld"],
      [[["Ship it?", "B. No\n> Nothing merges today, do not merge.", nothing]], other, "withheld"],
      [[["Ship it?", "A. Yes, merge it", allows]], url, "owner_task"],
      [[["Ship it?", "A. Yes, merge it", allows]], other, "withheld"],
      [
        [[`Merge the totals? They need ${url} first.`, "A. Yes, merge it", allows]],
        url,
        "withheld",
      ],
      [
        [[`Merge #87 after #88 passes? Dependency: ${url}`, "A. Yes, merge it", allows]],
        url,
        "withheld",
      ],
      [[[`Merge it before the service? ${url}`, "A. Yes, merge it", allows]], url, "owner_task"],
    ] as const;
    const statuses = yield* Effect.forEach(cases, ([steps, subject]) =>
      checkAfter(
        [
          ...(steps[0][2] === allows ? [[WAIT, holds] as const] : []),
          ...steps.map(([question, picked, read]) => [card(question, picked), read] as const),
        ],
        subject,
      ).pipe(Effect.map(({ grantStatus }) => grantStatus)),
    );
    assert.deepStrictEqual<ReadonlyArray<string | undefined>>(
      statuses,
      cases.map(([, , status]) => status),
    );
  }),
);

// Regression for #413
it.effect("#413 a yes that ordered the job stays its order when it says nothing of merging", () =>
  Effect.gen(function* () {
    const order = card("Fix the checkout totals?", "A. Yes, fix them");
    const checked = yield* checkAfter([[order, { means: "nothing" }]]);
    assert.isTrue(checked.autoMerge);
    assert.isUndefined(checked.setAside);
    const other = card("Merge https://github.com/acme/web/pull/87?", "A. Yes, merge it");
    const unrelated = yield* checkAfter([[other, allows]]);
    assert.include(unrelated.next, "Fix the totals and draw a new menu.");
    assert.notInclude(unrelated.next, "pull/87");
  }),
);

// Regression for #413
it.effect("#413 an answer that also holds this pull request holds it without an earlier wait", () =>
  Effect.gen(function* () {
    const both = "Merge acme/web#87 and acme/web#88?";
    const cases = [
      [card(both, "A. Merge #87, hold #88"), "withheld"],
      [card(both, "A. Merge #88, hold #87"), "owner_task"],
      [card(both, "A. Merge #87, #88 waits"), "withheld"],
      [card("#87 is the last one. Merge acme/web#87?", "A. Yes, merge #87 and #88"), "owner_task"],
      [card("Merge these?", "A. Yes, merge #87 and #88"), "owner_task"],
      ["Merge #87, hold #88.", "withheld"],
      ["Merge it, but merge only after the client signs off.", "withheld"],
      ["It is not merged until I say so. Merge it on Friday.", "withheld"],
      ["Merge it. Use squash merge only.", "owner_task"],
      ["Merge it. Use squash merge only, please.", "owner_task"],
      ["Yes, merge it. Squash merge only after the client signs off.", "withheld"],
      ["Yes, merge it. Squash merge only, once the client signs off.", "withheld"],
      ["Yes, merge it. Squash merge only, please, once the client signs off.", "withheld"],
    ] as const;
    const results = yield* Effect.forEach(cases, ([said]) => checkAfter([[said, allows]]));
    assert.deepStrictEqual<ReadonlyArray<string | undefined>>(
      results.map(({ grantStatus }) => grantStatus),
      cases.map(([, status]) => status),
    );
  }),
);

// Regression for #413
it.effect("#413 a yes to merge another pull request is not this job's order", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const statusFor = (question: string) =>
      Effect.gen(function* () {
        setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
        const world = makeHoldWorld();
        return yield* world.play(
          Effect.gen(function* () {
            const answer = card(question, "A. Yes, merge it");
            yield* world.taps("card-order", "turn-1", answer, pm(3), pm(3));
            yield* world.messages(checkout, "Checkout totals", pm(3, 1));
            yield* world.says("report", harbor, "turn-watch", "All checks passed.", pm(9));
            return yield* world.check(checkout, undefined, () => allows);
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        );
      });
    const other = yield* statusFor("Merge https://github.com/acme/web/pull/87?");
    assert.isFalse(other.autoMerge);
    assert.include(other.reasons.join(" "), "This yes does not name this pull request");
    assert.isUndefined(other.ownerSaid);
    assert.isTrue((yield* statusFor("Build the totals and merge them when green?")).autoMerge);
    assert.isTrue((yield* statusFor(`Merge ${url}?`)).autoMerge);
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql),
);
