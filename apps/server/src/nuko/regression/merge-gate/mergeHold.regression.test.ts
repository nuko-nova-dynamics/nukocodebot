import { assert, beforeEach, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import {
  checkout,
  chief,
  harbor,
  makeHoldWorld,
  menu,
  pm,
  studio,
  withHoldStore,
} from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const MENU_FIRST = "New menu design for the cafe site. Show me first, wait for me.";

const story = <A, E>(
  use: (
    world: ReturnType<typeof makeHoldWorld>,
  ) => Effect.Effect<A, E, OpenWork | ThreadManagementService.ThreadManagementService>,
) =>
  Effect.suspend(() => {
    const world = makeHoldWorld();
    return world.play(
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-1", "Fix the checkout totals.", pm(3));
        yield* world.messages(checkout, "Checkout totals", pm(3, 1));
        return yield* use(world);
      }),
    );
  }).pipe(withHoldStore, provideSql);

// Regression for #281
it.effect("#281 a hold about a new design leaves the worker that was already under way alone", () =>
  Effect.forEach(
    [
      ["report", MENU_FIRST, "Show me first, wait for me."],
      ["owner", MENU_FIRST, "Show me first, wait for me."],
      ["owner", "Don't merge the cafe menu design yet.", "Don't merge the cafe menu design yet."],
    ] as const,
    ([starter, words, quoted]) =>
      story((world) =>
        Effect.gen(function* () {
          yield* world.says(starter, harbor, "turn-2", "Checkout totals: tests pass.", pm(4, 40));
          yield* world.says("owner", harbor, "turn-2", words, pm(4, 45));
          yield* world.messages(checkout, "Checkout totals", pm(4, 46));
          yield* world.messages(menu, "Cafe menu design", pm(4, 47));
          for (const turn of ["during", "after"]) {
            const unrelated = yield* world.check(checkout);
            assert.deepStrictEqual(unrelated.reasons, [], `${starter}, ${turn} the turn`);
            assert.isTrue(unrelated.autoMerge);
            const held = yield* world.check(menu);
            assert.strictEqual(held.grantStatus, "withheld");
            assert.deepStrictEqual(held.reasons, [
              `Alex asked not to merge this automatically, so it waits for his Yes / No. He wrote on Dec 23, 4:45 PM ET, in the chat with Harbor: "${quoted}"`,
            ]);
            yield* world.endTurn;
          }
        }),
      ),
  ),
);

// Regression for #281
it.effect(
  "#281 a released worker the Bot started on its own still waits as work nobody asked for",
  () =>
    Effect.forEach(["report", "owner"] as const, (starter) =>
      story((world) =>
        Effect.gen(function* () {
          const own = ThreadId.make("worker-own-idea");
          yield* world.says("report", harbor, "turn-2", "Nightly report is ready.", pm(4));
          yield* world.messages(own, "Newsletter footer", pm(4, 1));
          yield* world.says(starter, harbor, "turn-3", "What is next?", pm(4, 40));
          yield* world.says("owner", harbor, "turn-3", MENU_FIRST, pm(4, 45));
          yield* world.messages(own, "Newsletter footer", pm(4, 46));
          yield* world.messages(menu, "Cafe menu design", pm(4, 47));
          yield* world.endTurn;
          const released = yield* world.check(own);
          assert.strictEqual(released.grantStatus, "unrequested", starter);
          assert.isFalse(released.autoMerge);
        }),
      ),
    ),
);

// Regression for #281
it.effect(
  "#281 an unclear hold covers what the turn touched after it, and says it is unclear",
  () =>
    story((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-2", "Start the menu board.", pm(4, 40));
        yield* world.messages(menu, "Menu board", pm(4, 41));
        yield* world.says("owner", harbor, "turn-3", "Show me first, wait for me.", pm(4, 45));
        yield* world.messages(checkout, "Checkout totals", pm(4, 46));
        yield* world.endTurn;
        assert.deepStrictEqual((yield* world.check(menu)).reasons, []);
        assert.strictEqual((yield* world.check(checkout)).grantStatus, "withheld");

        yield* world.says("owner", harbor, "turn-4", "Show me first, wait for me.", pm(5));
        yield* world.messages(checkout, "Checkout totals", pm(5, 1));
        yield* world.messages(menu, "Menu board", pm(5, 2));
        yield* world.endTurn;
        for (const worker of [checkout, menu])
          assert.include(
            (yield* world.check(worker)).reasons.join(" "),
            "It is unclear which work he meant",
          );
      }),
    ),
);

// Regression for #281
it.effect("#281 an existing worker given new work after the hold stays held", () =>
  story((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-2", MENU_FIRST, pm(4, 45));
      yield* world.messages(checkout, "Checkout totals", pm(4, 46), "new");
      yield* world.messages(menu, "Cafe menu design", pm(4, 47));
      yield* world.endTurn;
      assert.strictEqual((yield* world.check(checkout)).grantStatus, "withheld");
    }),
  ),
);

// Regression for #281
it.effect("#281 a private hold shows only that it is private and when", () =>
  Effect.forEach(["said", "incognito"] as const, (how) =>
    story((world) =>
      Effect.gen(function* () {
        const text = `${how === "said" ? "Off the record. " : ""}Don't merge the checkout totals.`;
        const messageId = yield* world.says("owner", harbor, "turn-2", text, pm(4, 45));
        if (how === "incognito")
          yield* addMemoryControlRule({
            botThreadId: harbor,
            mode: "withhold",
            excludedMessageIds: [messageId],
          });
        yield* world.messages(checkout, "Checkout totals", pm(4, 46));
        yield* world.endTurn;
        assert.deepStrictEqual((yield* world.check(checkout)).reasons, [
          "Alex asked not to merge this automatically, so it waits for his Yes / No. He wrote that on Dec 23, 4:45 PM ET, in a private message.",
        ]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

const PHOTO_CARD =
  "> Which header photo should the cafe site use?\n>\n> C. No, keep the current one\n\nC";

// Regression for #281
it.effect("#281 a no to a card about something else holds no merge", () =>
  story((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-2", PHOTO_CARD, pm(4, 45));
      yield* world.says("owner", harbor, "turn-2", "Is the newsletter finished?", pm(4, 46));
      yield* world.messages(checkout, "Checkout totals", pm(4, 47));
      yield* world.endTurn;
      const released = yield* world.check(checkout);
      assert.deepStrictEqual(released.reasons, []);
      assert.strictEqual(released.grantStatus, "owner_task");
    }),
  ),
);

// Regression for #281
it.effect("#281 a card answer that refuses this work or its merge still holds", () =>
  Effect.forEach(
    [
      "> Merge the pull request now?\n>\n> B. Not yet\n\nB",
      "> Keep going with the checkout totals?\n>\n> B. No\n\nB",
      "> Shall I continue with it?\n>\n> B. No, stop\n\nB",
      "> What should happen next?\n>\n> B. Open the PR, don't merge it\n\nB",
      "> Build the refactor?\n>\n> Nothing merges without your approval.\n>\n> A. Yes, build it\n\nA",
      `${PHOTO_CARD}\nDon't merge the checkout totals.`,
    ],
    (words) =>
      story((world) =>
        Effect.gen(function* () {
          yield* world.says("owner", harbor, "turn-2", words, pm(4, 45));
          yield* world.messages(checkout, "Checkout totals", pm(4, 46));
          yield* world.endTurn;
          const held = yield* world.check(checkout);
          assert.strictEqual(held.grantStatus, "withheld", words);
          assert.include(held.reasons.join(" "), "He answered a card on Dec 23, 4:45 PM ET", words);
        }),
      ),
  ),
);

// Regression for #281
it.effect("#281 a real don't merge still holds the work it means", () =>
  Effect.forEach(
    [
      "Don't merge the checkout totals until I look.",
      "Don't merge anything yet.",
      "Don't merge it yet, and start the menu design.",
      "Don't merge until the menu design is in.",
      "Menu design next. Don't merge yet.",
      "New menu design. Show me first. Don't merge anything yet.",
      "Don't merge the menu design. Wait for me on the other one.",
    ],
    (words) =>
      story((world) =>
        Effect.gen(function* () {
          yield* world.says("owner", harbor, "turn-2", words, pm(4, 45));
          yield* world.messages(checkout, "Checkout totals", pm(4, 46));
          yield* world.messages(menu, "Menu design", pm(4, 47));
          yield* world.endTurn;
          assert.strictEqual((yield* world.check(checkout)).grantStatus, "withheld", words);
        }),
      ),
  ),
);

// Regression for #281
it.effect("#281 a later hold about other work does not replace an earlier one", () =>
  story((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-2", "Don't merge the checkout totals.", pm(4));
      yield* world.messages(checkout, "Checkout totals", pm(4, 1));
      yield* world.says("owner", harbor, "turn-3", MENU_FIRST, pm(4, 45));
      yield* world.messages(checkout, "Checkout totals", pm(4, 46));
      yield* world.messages(menu, "Cafe menu design", pm(4, 47));
      yield* world.endTurn;
      const held = yield* world.check(checkout);
      assert.strictEqual(held.grantStatus, "withheld");
      assert.include(held.reasons.join(" "), "Don't merge the checkout totals.");
    }),
  ),
);

// Regression for #281
it.effect("#281 the chief lifts a hold only with the owner's own newer yes", () =>
  story((world) =>
    Effect.gen(function* () {
      const yes = "The menu design looks great, ship it.";
      const early = yield* world.says("owner", studio, "studio-1", yes, pm(4, 30));
      yield* world.says("owner", harbor, "turn-2", MENU_FIRST, pm(4, 45));
      const tied = yield* world.says("owner", studio, "studio-2", yes, pm(4, 45));
      yield* world.messages(menu, "Cafe menu design", pm(4, 47));
      const fromBot = yield* world.says("bot", studio, "studio-3", yes, pm(6));
      const wait = yield* world.says(
        "owner",
        studio,
        "studio-4",
        "Looks good, but hold off for now.",
        pm(6, 1),
      );
      const cannot = "Looks good. We can't lift the hold yet.";
      const refusals = yield* Effect.forEach(
        ["The menu design looks good. No, leave it open.", "Leave\nit open.", "Not\nyet"],
        (words, index) =>
          world.says("owner", studio, `studio-no-${index}`, words, pm(6, 4 + index)),
      );
      const notYet = yield* world.says("owner", studio, "studio-7", cannot, pm(6, 3));
      const card = "> Merge the menu design?\n>\n> B. Please wait\n\nB";
      const waitCard = yield* world.says("owner", studio, "studio-5", card, pm(6, 2));
      const lifts = "The menu design looks great. Lift the hold and merge it.";
      const approved = yield* world.says("owner", studio, "studio-6", lifts, pm(6, 30));
      yield* world.endTurn;
      const lift = (messageId: typeof approved, by = chief, path?: string) =>
        world.check(menu, {
          by,
          approval: { botThreadId: studio, messageId },
          ...(path === undefined ? {} : { path }),
        });
      for (const [messageId, why] of [
        [early, "does not lift it"],
        [tied, "does not lift it"],
        [fromBot, "Alex did not write the message"],
        [wait, "asks to wait"],
        [waitCard, "asks to wait"],
        [notYet, "asks to wait"],
        ...refusals.map((messageId) => [messageId, "asks to wait"] as const),
      ] as const) {
        const refused = yield* lift(messageId);
        assert.strictEqual(refused.grantStatus, "withheld", why);
        assert.include(refused.reasons.join(" "), why);
      }
      const notChief = yield* lift(approved, harbor);
      assert.strictEqual(notChief.grantStatus, "withheld");
      assert.include(notChief.reasons.join(" "), "Only the chief of staff");

      const lifted = yield* lift(approved);
      assert.deepStrictEqual(lifted.reasons, []);
      assert.isTrue(lifted.autoMerge);
      for (const path of ["convex/giving/donations.ts", "apps/server/src/auth/session.ts"]) {
        const kept = yield* lift(approved, chief, path);
        assert.isFalse(kept.autoMerge, path);
        assert.include(kept.reasons.join(" "), "It touches");
      }
    }),
  ),
);
