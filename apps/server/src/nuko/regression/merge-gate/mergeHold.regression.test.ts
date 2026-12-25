import { assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm, withHoldStore } from "./mergeHold.testkit.ts";
import { swapBotDecidesOffTheRecord } from "../../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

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

const ASKED = "Alex asked not to merge this automatically, so it waits for his Yes / No.";

// Regression for #281
it.effect("#281 the refusal shows the owner's words, when and where they were written", () =>
  Effect.forEach(
    [
      ["report", MENU_FIRST, "Show me first, wait for me."],
      ["owner", MENU_FIRST, "Show me first, wait for me."],
      [
        "owner",
        "Don't merge the menu design. Looks nice. Don't\nmerge anything yet.",
        "Don't merge the menu design. Don't merge anything yet.",
      ],
      [
        "owner",
        `${"so I was thinking about the colors and ".repeat(20)}don't merge the menu design yet`,
        `…${"so I was thinking about the colors and ".repeat(20).slice(-269)}don't merge the menu design yet`,
      ],
    ] as const,
    ([starter, words, quoted]) =>
      story((world) =>
        Effect.gen(function* () {
          yield* world.says(starter, harbor, "turn-2", "Checkout totals: tests pass.", pm(4, 40));
          yield* world.says("owner", harbor, "turn-2", words, pm(4, 45));
          yield* world.messages(checkout, "Checkout totals", pm(4, 46));
          yield* world.messages(menu, "Cafe menu design", pm(4, 47));
          for (const turn of ["during", "after"]) {
            for (const worker of [checkout, menu]) {
              const held = yield* world.check(worker);
              assert.strictEqual(held.grantStatus, "withheld", turn);
              assert.deepStrictEqual(held.reasons, [
                `${ASKED} He wrote on Dec 23, 4:45 PM ET, in the chat with Harbor: "${quoted}"`,
              ]);
            }
            yield* world.endTurn;
          }
        }),
      ),
  ),
);

// Regression for #281
it.effect("#281 a hold from a card shows the card's question and the owner's answer", () =>
  story((world) =>
    Effect.gen(function* () {
      const card =
        "> Which header photo should the cafe site use?\n>\n> C. No, keep the current one\n\nC";
      yield* world.says("owner", harbor, "turn-2", card, pm(4, 45));
      yield* world.says("owner", harbor, "turn-2", "Is the newsletter finished?", pm(4, 46));
      yield* world.messages(checkout, "Checkout totals", pm(4, 47));
      yield* world.endTurn;
      assert.deepStrictEqual((yield* world.check(checkout)).reasons, [
        `${ASKED} He answered a card on Dec 23, 4:45 PM ET, in the chat with Harbor: "Which header photo should the cafe site use?" with "No, keep the current one"`,
      ]);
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
          `${ASKED} He wrote that on Dec 23, 4:45 PM ET, in a private message.`,
        ]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

// Regression for #281
it.effect("#281 a newer hold does not hide an older one", () =>
  story((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-2", "Don't merge the checkout totals.", pm(4));
      yield* world.messages(checkout, "Checkout totals", pm(4, 1));
      yield* world.says("owner", harbor, "turn-3", MENU_FIRST, pm(4, 45));
      yield* world.messages(checkout, "Checkout totals", pm(4, 46));
      const both = [
        `${ASKED} He wrote on Dec 23, 4:45 PM ET, in the chat with Harbor: "Show me first, wait for me." He wrote on Dec 23, 4:00 PM ET, in the chat with Harbor: "Don't merge the checkout totals."`,
      ];
      assert.deepStrictEqual((yield* world.check(checkout)).reasons, both);
      yield* world.endTurn;
      assert.deepStrictEqual((yield* world.check(checkout)).reasons, both);
    }),
  ),
);

// Regression for #281
it.effect("#281 a Bot's yes never lifts a hold, and the owner's own newer yes does", () =>
  story((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-2", MENU_FIRST, pm(4, 45));
      yield* world.messages(menu, "Cafe menu design", pm(4, 47));
      yield* world.says("bot", harbor, "turn-3", "Yes, merge it.", pm(5));
      yield* world.messages(menu, "Cafe menu design", pm(5, 1));
      assert.strictEqual((yield* world.check(menu)).grantStatus, "withheld");
      yield* world.says("owner", harbor, "turn-4", "Yes, merge it.", pm(6));
      yield* world.messages(menu, "Cafe menu design", pm(6, 1));
      yield* world.endTurn;
      assert.deepStrictEqual((yield* world.check(menu)).reasons, []);
      assert.isFalse((yield* world.check(menu, "apps/server/src/nuko/botRules.ts")).autoMerge);
    }),
  ),
);
