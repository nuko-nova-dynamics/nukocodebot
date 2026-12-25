import { assert, beforeEach, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import type { HandedJob } from "../../constitution/handedOrder.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import type { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import type { OwnerAnswer } from "../../pullRequests/ownerAnswers.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm, quay } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;
type Services = OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient;

const ORDER = "The menu page still has the old look.";

const play = <A, E>(story: (world: World) => Effect.Effect<A, E, Services>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(story(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

interface Way {
  readonly isPassedOn: boolean;
  readonly isLinked: boolean;
}

const WAYS: ReadonlyArray<Way> = [false, true].flatMap((isPassedOn) =>
  [false, true].map((isLinked) => ({ isPassedOn, isLinked })),
);

const orderAfter = Effect.fnUntraced(function* (
  world: World,
  { isPassedOn, isLinked }: Way,
  earlier: ReadonlyArray<string>,
  toldTo: ThreadId = harbor,
) {
  for (const [n, words] of earlier.entries()) {
    yield* world.says("owner", toldTo, `turn-early-${n}`, words, pm(1, n));
    yield* world.endTurn;
  }
  const sends = (atMs: number, job: HandedJob) =>
    isLinked
      ? world.messagesLinked(menu, "Menu", atMs, "assignment", job)
      : world.messages(menu, "Menu", atMs, false, job);
  yield* world.says("owner", harbor, "turn-order", ORDER, pm(3));
  if (isPassedOn) {
    yield* world.endTurn;
    yield* world.says("report", harbor, "turn-later", "The build passed.", pm(4));
  }
  yield* sends(pm(4, 1), { text: isPassedOn ? `The owner wrote: "${ORDER}"` : "Redo the menu." });
  yield* world.endTurn;
  if (toldTo !== harbor) {
    yield* world.says("report", toldTo, "turn-other", "Still running.", pm(5));
    yield* world.sendsToAnothersWorker(menu, pm(5, 1), isLinked, { text: "Go on." }, toldTo);
    yield* world.endTurn;
  }
});

const checks = (
  world: World,
  { isLinked }: Way,
  meanings: Readonly<Record<string, OwnerAnswer["means"]>> = {},
) =>
  world.answerAll(
    menu,
    (text) => ({ means: meanings[text] ?? (text === ORDER ? "orders" : "nothing") }),
    undefined,
    isLinked,
    pm(6),
  );

const WAIT = "Hold off on the menu.";

describe("an older wait in other words than Nuko's refusals", () => {
  // Regression for #538
  it.effect.each(
    [WAIT, "Not yet", "Let me see it first", "Todavía no", "Para"].flatMap((words) =>
      WAYS.map((way) => ({ words, ...way })),
    ),
  )("#538 is asked about, and holds when the Bot says so (%j)", ({ words, ...way }) =>
    play((world) =>
      Effect.gen(function* () {
        yield* orderAfter(world, way, [words]);
        const held = yield* checks(world, way, { [words]: "holds" });
        assert.include(held.listedTexts, words);
        assert.isFalse(held.autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each(WAYS)("#538 never holds by itself (%j)", (way) =>
    play((world) =>
      Effect.gen(function* () {
        yield* orderAfter(world, way, [WAIT]);
        const { listedTexts, autoMerge } = yield* checks(world, way);
        assert.include(listedTexts, WAIT);
        assert.isTrue(autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each(WAYS)("#538 is found in the chat of another Bot of this worker (%j)", (way) =>
    play((world) =>
      Effect.gen(function* () {
        yield* orderAfter(world, way, [WAIT], quay);
        const held = yield* checks(world, way, { [WAIT]: "holds" });
        assert.include(held.listedTexts, WAIT);
        assert.isFalse(held.autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each([false, true])(
    "#538 in Nuko's own refusal words holds a direct order only when the Bot says so (linked: %s)",
    (isLinked) =>
      play((world) =>
        Effect.gen(function* () {
          const refusal = "Don't merge anything before I have seen it.";
          const way = { isPassedOn: false, isLinked };
          yield* orderAfter(world, way, [refusal]);
          assert.isTrue((yield* checks(world, way)).autoMerge);
          const held = yield* checks(world, way, { [refusal]: "holds" });
          assert.include(held.listedTexts, refusal);
          assert.isFalse(held.autoMerge);
        }),
      ),
  );

  // Regression for #538
  it.effect.each(WAYS)("#538 ends with a later yes, which the check then lists (%j)", (way) =>
    play((world) =>
      Effect.gen(function* () {
        const yes = "You can publish the menu now.";
        yield* orderAfter(world, way, [WAIT, yes]);
        assert.notInclude((yield* checks(world, way)).listedTexts, yes);
        const lifted = yield* checks(world, way, { [WAIT]: "holds", [yes]: "allows" });
        assert.include(lifted.listedTexts, yes);
        assert.isTrue(lifted.autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each(
    ["Actually, cancel that.", "I don't like it after all."].flatMap((words) =>
      WAYS.map((way) => ({ words, ...way })),
    ),
  )("#538 after a yes on another Bot's card takes that yes back (%j)", ({ words, ...way }) =>
    play((world) =>
      Effect.gen(function* () {
        const refusal = "Don't merge the menu.";
        const yes = "> Merge it?\n>\n> A. Yes, merge it\n\nA";
        yield* orderAfter(world, way, [refusal], quay);
        const pullRequest = "https://github.com/acme/web/pull/88";
        yield* world.taps("merge", "turn-yes", yes, pm(7), pm(7), pullRequest, quay);
        yield* world.endTurn;
        const means = { [refusal]: "holds", [yes]: "allows" } as const;
        assert.isTrue((yield* checks(world, way, means)).autoMerge);
        yield* world.says("owner", quay, "turn-back", words, pm(8));
        yield* world.endTurn;
        const back = yield* checks(world, way, means);
        assert.include(back.listedTexts, words);
        assert.isFalse(back.autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect(
    "#538 about this very pull request holds a direct order only when the Bot says so",
    () =>
      play((world) =>
        Effect.gen(function* () {
          const way = { isPassedOn: false, isLinked: false };
          yield* orderAfter(world, way, ["Don't merge #88"]);
          const { listedTexts, autoMerge } = yield* checks(world, way);
          assert.include(listedTexts, "Don't merge #88");
          assert.isTrue(autoMerge);
          assert.isFalse((yield* checks(world, way, { "Don't merge #88": "holds" })).autoMerge);
        }),
      ),
  );

  // Regression for #538
  it.effect("#538 can be answered again after a yes that lifts it", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* orderAfter(world, { isPassedOn: false, isLinked: false }, [WAIT]);
        const { ownerSaid = [] } = yield* world.checkWith(menu);
        const given = ownerSaid.map(({ messageId, text }) => ({
          messageId,
          means: text === WAIT ? ("holds" as const) : ("orders" as const),
        }));
        assert.isFalse((yield* world.checkWith(menu, given)).autoMerge);
        yield* world.says("owner", harbor, "turn-yes", "Merge everything.", pm(7));
        yield* world.endTurn;
        const asked = (yield* world.checkWith(menu, given)).ownerSaid ?? [];
        assert.deepStrictEqual(
          asked.map(({ text }) => text),
          ["Merge everything."],
        );
        const yes = { messageId: asked[0]!.messageId, means: "allows" } as const;
        assert.isTrue((yield* world.checkWith(menu, [...given, yes])).autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each([false, true])("#538 is never the order itself (linked: %s)", (isLinked) =>
    play((world) =>
      Effect.gen(function* () {
        const way = { isPassedOn: true, isLinked };
        const other = "Redo the prices, but don't touch the photos.";
        yield* orderAfter(world, way, [other]);
        const named = yield* checks(world, way, { [other]: "orders", [ORDER]: "nothing" });
        assert.include(named.listedTexts, other);
        assert.isFalse(named.autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each(WAYS)(
    "#538 can be ended by an older yes, which never replaces the order (%j)",
    (way) =>
      play((world) =>
        Effect.gen(function* () {
          const yes = "Merge the prices.";
          yield* orderAfter(world, way, [WAIT, yes]);
          const means = { [WAIT]: "holds", [yes]: "allows" } as const;
          const read = { ...means, [ORDER]: way.isPassedOn ? "nothing" : "otherJob" } as const;
          const without = yield* checks(world, way, read);
          assert.include(without.listedTexts, yes);
          assert.isFalse(without.autoMerge);
          assert.isTrue((yield* checks(world, way, means)).autoMerge);
        }),
      ),
  );

  // Regression for #538
  it.effect.each([false, true])(
    "#538 leaves an older yes off the list when no wait came before it (linked: %s)",
    (isLinked) =>
      play((world) =>
        Effect.gen(function* () {
          const way = { isPassedOn: true, isLinked };
          yield* orderAfter(world, way, ["Merge the prices."]);
          const sql = yield* SqlClient.SqlClient;
          const said = yield* sql<{ readonly messageId: string; readonly text: string }>`
            SELECT message_id AS messageId, json_extract(payload_json, '$.text') AS text
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ${harbor} AND json_extract(payload_json, '$.createdBy') = 'user'
          `;
          assert.lengthOf(said, 2);
          const answers = said.map(({ messageId, text }) => ({
            messageId,
            means: text === ORDER ? ("nothing" as const) : ("allows" as const),
          }));
          const checked = yield* world.checkWith(menu, answers, undefined, isLinked, pm(6));
          assert.isFalse(checked.autoMerge);
          assert.deepStrictEqual(
            (checked.ownerSaid ?? []).map(({ text }) => text),
            [ORDER],
          );
        }),
      ),
  );

  // Regression for #538
  it.effect("#538 is not taken for the order of a job that has no stored turn", () =>
    play((world) =>
      Effect.gen(function* () {
        const way = { isPassedOn: false, isLinked: false };
        yield* orderAfter(world, way, [WAIT]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE nuko_open_work SET ordered_run_id = NULL`;
        assert.isTrue((yield* checks(world, way, { [WAIT]: "otherJob" })).autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect("#538 comes with what the Bot had written just before it", () =>
    play((world) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const said = [
          ["early", "The prices are done.", pm(0, 1)],
          ["just-before", "Should I open the invoice?", pm(0, 59)],
          ["later", "The menu is next.", pm(2)],
        ] as const;
        yield* Effect.forEach(said, ([id, text, atMs]) => {
          const at = DateTime.formatIso(DateTime.makeUnsafe(atMs));
          return sql`
            INSERT INTO orchestration_v2_projection_messages
              (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${id}, ${harbor}, 'run-bot', 'assistant', 0, ${at}, ${at},
              json_object('text', ${text}))
          `;
        });
        yield* orderAfter(world, WAYS[0]!, ["Hold on"]);
        const { ownerSaid = [] } = yield* world.checkWith(menu);
        assert.deepStrictEqual(
          ownerSaid.map(({ text, after }) => [text, after]),
          [
            ["Hold on", "Should I open the invoice?"],
            [ORDER, undefined],
          ],
        );
      }),
    ),
  );

  // Regression for #538
  it.effect("#538 told behind another worker with the same order reaches a direct order", () =>
    play((world) =>
      Effect.gen(function* () {
        const way = { isPassedOn: false, isLinked: false };
        yield* orderAfter(world, way, []);
        yield* world.says("bot", harbor, "turn-next", "The menu is ready.", pm(5), {
          senderThreadId: menu,
        });
        yield* world.messages(checkout, "Menu photos", pm(5, 1), false, { text: "Go on with it." });
        yield* world.endTurn;
        yield* world.says("owner", quay, "turn-wait", WAIT, pm(5, 10));
        yield* world.says("report", quay, "turn-quay", "Still running.", pm(5, 20));
        yield* world.sendsToAnothersWorker(checkout, pm(5, 21), false, { text: "Go on." });
        yield* world.endTurn;
        const { listedTexts, autoMerge } = yield* checks(world, way, { [WAIT]: "holds" });
        assert.include(listedTexts, WAIT);
        assert.isFalse(autoMerge);
      }),
    ),
  );

  // Regression for #538
  it.effect.each(WAYS)("#538 is left out only after a yes to the same work or to all (%j)", (way) =>
    Effect.gen(function* () {
      const isListedAfter = (wait: string, yes: string) =>
        play((world) =>
          Effect.gen(function* () {
            yield* orderAfter(world, way, [wait, yes]);
            return (yield* checks(world, way)).listedTexts.includes(wait);
          }),
        );
      assert.isFalse(yield* isListedAfter(WAIT, "Merge everything tonight."));
      assert.isFalse(yield* isListedAfter(WAIT, "Merge all the menu fixes."));
      assert.isTrue(yield* isListedAfter(WAIT, "Merge all the bakery fixes."));
      assert.isTrue(yield* isListedAfter("Not yet", "Deploy and merge all the bakery fixes."));
      assert.isTrue(yield* isListedAfter(WAIT, "Yes, merge the prices."));
    }),
  );
});
