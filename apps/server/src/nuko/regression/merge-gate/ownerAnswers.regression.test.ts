import { assert, beforeEach, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import type { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import {
  checkout,
  harbor,
  makeHoldWorld,
  menu,
  pm,
  type Reading,
  withHoldStore,
} from "./mergeHold.testkit.ts";
import { keepOffTheRecord, resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";

beforeEach(resetMemoryControlStoreForTest);

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;
type Needs =
  | OpenWork
  | ThreadManagementService.ThreadManagementService
  | SqlClient.SqlClient
  | Scope.Scope;

const ORDER = "Fix the checkout totals.";
const REFUSAL = "Don't merge the checkout totals yet.";

const inStore = <A, E>(use: (world: World) => Effect.Effect<A, E, Needs>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(
      use(world).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.scoped),
    );
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const ordered = <A, E>(use: (world: World) => Effect.Effect<A, E, Needs>) =>
  inStore((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-1", ORDER, pm(3));
      yield* world.messages(checkout, "Checkout totals", pm(3, 1));
      yield* world.says("owner", harbor, "turn-2", "New menu for the cafe site.", pm(3, 10));
      yield* world.messages(menu, "Cafe menu design", pm(3, 11));
      return yield* use(world);
    }),
  );

const wakes = (world: World, hour = 8) =>
  world.says("report", harbor, `turn-watch-${hour}`, "All checks passed.", pm(hour));

const reading =
  (readings: Readonly<Record<string, ReturnType<Reading>>>): Reading =>
  (text) =>
    readings[text] ?? { means: "nothing" };

const statusAfter = (
  said: ReadonlyArray<readonly [string, ReturnType<Reading>]>,
  isPassedOn = false,
) =>
  ordered((world) =>
    Effect.gen(function* () {
      for (const [index, [words]] of said.entries()) {
        yield* world.says("owner", harbor, `turn-said-${index}`, words, pm(4 + index));
        if (isPassedOn) yield* world.messages(checkout, "Checkout totals", pm(4 + index, 1));
      }
      yield* wakes(world);
      return yield* world.check(checkout, undefined, reading(Object.fromEntries(said)));
    }),
  );

// Regression for d991b7afd64
it.effect(
  "d991b7afd64 the check waits for an answer to everything the owner wrote since the job",
  () =>
    ordered((world) =>
      Effect.gen(function* () {
        yield* world.says("bot", harbor, "turn-3", "Don't merge it.", pm(4));
        const first = yield* world.checkWith(checkout);
        assert.isFalse(first.autoMerge);
        assert.include(first.next, "Do not ask Alex yet");
        assert.deepStrictEqual(
          first.ownerSaid?.map(({ text }) => text),
          [ORDER, "New menu for the cafe site."],
        );
        const answers = first.ownerSaid!.map(({ messageId }) => ({
          messageId,
          means: "nothing" as const,
        }));
        const oneShort = yield* world.checkWith(checkout, answers.slice(1));
        assert.isFalse(oneShort.autoMerge);
        assert.deepStrictEqual(
          oneShort.ownerSaid?.map(({ text }) => text),
          [ORDER],
        );
        const passed = yield* world.checkWith(checkout, answers);
        assert.isTrue(passed.autoMerge);
        assert.include(passed.next, `It rests on this: He wrote on Dec 23, 3:00 PM ET`);
        assert.include(passed.next, ORDER);

        const ofABot = { messageId: MessageId.make("message-3"), means: "nothing" as const };
        const strange = yield* world.checkWith(checkout, [...answers, ofABot]);
        assert.isTrue(strange.autoMerge);
        assert.include(strange.reasons.join(" "), ofABot.messageId);

        yield* world.says("owner", harbor, "turn-4", "Please hold off on merging.", pm(5));
        const late = yield* world.checkWith(checkout, answers);
        assert.isFalse(late.autoMerge);
        assert.deepStrictEqual(
          late.ownerSaid?.map(({ text }) => text),
          ["Please hold off on merging."],
        );
      }),
    ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 a refusal holds in every later turn, whatever the Bot did or answers", () =>
  Effect.forEach(["answered", "instructed", "restarted"] as const, (how) =>
    ordered((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-3", REFUSAL, pm(4));
        if (how === "instructed") {
          yield* world.says("owner", harbor, "turn-4", "Make the total bold.", pm(5));
          yield* world.messages(checkout, "Checkout totals", pm(5, 1));
        }
        for (let update = 0; update < 300; update += 1)
          yield* world.says("report", harbor, "turn-5", "Still running.", pm(6) + update);
        yield* wakes(world);
        for (const means of ["holds", "nothing", "allows"] as const) {
          const check = world.check(checkout, undefined, reading({ [REFUSAL]: { means } }));
          const held = yield* how === "restarted"
            ? world.restart(check).pipe(Effect.scoped)
            : check;
          assert.isFalse(held.autoMerge);
          assert.strictEqual(held.grantStatus, "withheld", `${how}, ${means}`);
          assert.include(held.reasons.join(" "), `in the chat with Harbor: "${REFUSAL}"`);
        }
      }),
    ),
  ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 the newest message that holds or allows this job decides", () =>
  Effect.gen(function* () {
    const holds = { means: "holds" } as const;
    const allows = { means: "allows" } as const;
    const aboutTheMenu = { means: "otherJob", job: menu } as const;
    const refusal = [REFUSAL, holds] as const;
    const cases = [
      [[["Please hold off on merging.", holds]], "withheld"],
      [[refusal, ["Fine now, go.", allows]], "owner_task"],
      [[["Fine, go.", allows], refusal], "withheld"],
      [[refusal, ["The menu looks great. Yes, merge it.", aboutTheMenu]], "withheld"],
      [[["Don't merge the menu yet.", aboutTheMenu]], "owner_task"],
      [[["Don't merge it yet.", { means: "otherJob", job: "worker-unknown" }]], "withheld"],
      [[["Don't merge it yet.", { means: "otherJob", job: checkout }]], "withheld"],
      [[["Don't merge it yet.", { means: "otherJob" }]], "withheld"],
      [[["Why is it not merged yet? Merge it.", allows]], "owner_task"],
      [[["Merge it. Use squash merge only.", allows]], "owner_task"],
      [[["Don't merge it yet. Merge it on Friday.", allows]], "withheld"],
      [[["Ask me before you merge it.", allows]], "withheld"],
      [[["Wait for my OK to merge. Then merge it.", allows]], "withheld"],
    ] as const;
    for (const isPassedOn of [false, true]) {
      const results = yield* Effect.forEach(cases, ([said]) => statusAfter(said, isPassedOn));
      assert.deepStrictEqual(
        results.map(({ grantStatus }, index) => [cases[index]![0].at(-1)![0], grantStatus]),
        cases.map(([said, status]) => [said.at(-1)![0], status]),
        isPassedOn ? "passed on to the worker" : "only answered",
      );
    }
  }),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 an approval quotes the yes it rests on and the refusal it set aside", () =>
  Effect.gen(function* () {
    const yes = yield* statusAfter([
      [REFUSAL, { means: "holds" }],
      ["Fine now, go.", { means: "allows" }],
    ]);
    assert.isTrue(yes.autoMerge);
    assert.include(yes.next, "It rests on this: He wrote on Dec 23, 5:00 PM ET");
    assert.include(yes.next, '"Fine now, go."');
    const aside = yield* statusAfter(
      [["Don't merge the menu yet.", { means: "otherJob", job: menu }]],
      true,
    );
    assert.isTrue(aside.autoMerge);
    assert.include(aside.next, "You read this as another job's: He wrote on Dec 23, 4:00 PM ET");
    assert.include(aside.next, "Don't merge the menu yet.");
    assert.include(aside.next, `in the chat with Harbor: "${ORDER}" You read this`);
  }),
);

// Regression for d991b7afd64
it.effect(
  "d991b7afd64 a message queued before the worker started counts, an older one does not",
  () =>
    inStore((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-0", "The old job went well.", pm(2));
        yield* world.says("owner", harbor, "turn-1", ORDER, pm(3));
        yield* world.says("owner", harbor, "turn-queued", "Don't merge it yet.", pm(3, 1));
        yield* world.whileStillRunning(
          "turn-1",
          world.messages(checkout, "Checkout totals", pm(3, 5)),
        );
        yield* wakes(world);
        const { ownerSaid } = yield* world.checkWith(checkout);
        assert.deepStrictEqual(
          ownerSaid?.map(({ text }) => text),
          [ORDER, "Don't merge it yet."],
        );
        const yes = "> Merge it?\n>\n> A. Yes, merge it\n\nA";
        yield* world.taps("undated", "turn-yes", yes, undefined, pm(9));
        const read = reading({
          [yes]: { means: "allows" },
          "Don't merge it yet.": { means: "holds" },
        });
        assert.strictEqual((yield* world.check(checkout, undefined, read)).grantStatus, "withheld");
      }),
    ),
);

// Regression for d991b7afd64
it.effect(
  "d991b7afd64 a fix that came out of the job waits with it, also after its own follow-up",
  () =>
    ordered((world) =>
      Effect.gen(function* () {
        const fix = ThreadId.make("worker-fix");
        yield* world.says("owner", harbor, "turn-3", REFUSAL, pm(4));
        yield* world.says("bot", harbor, "turn-4", "Found one more.", pm(5), {
          senderThreadId: checkout,
        });
        yield* world.messages(fix, "Round the tax line", pm(5, 1));
        yield* world.says("owner", harbor, "turn-5", "Round it up.", pm(6));
        yield* world.messages(fix, "Round the tax line", pm(6, 1));
        yield* wakes(world);
        const statusWhenAbout = (job: ThreadId) =>
          world
            .check(fix, undefined, reading({ [REFUSAL]: { means: "otherJob", job } }))
            .pipe(Effect.map(({ grantStatus }) => grantStatus));
        assert.strictEqual(yield* statusWhenAbout(checkout), "withheld");
        assert.strictEqual(yield* statusWhenAbout(menu), "owner_task");
      }),
    ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 setting a refusal aside never makes a Bot's own idea the owner's job", () =>
  ordered((world) =>
    Effect.gen(function* () {
      const idea = ThreadId.make("worker-idea");
      const steered = ThreadId.make("worker-steered");
      const refusal = "Don't merge the menu yet.";
      yield* world.says("report", harbor, "turn-3", "Time for the daily look.", pm(4));
      yield* world.says("owner", harbor, "turn-3", refusal, pm(4, 1));
      yield* world.messages(idea, "Own idea", pm(4, 2));
      yield* world.says("report", harbor, "turn-4", "Time for the weekly look.", pm(5));
      yield* world.messages(steered, "Another idea", pm(5, 1));
      yield* world.says("owner", harbor, "turn-5", refusal, pm(6));
      yield* world.messages(idea, "Own idea", pm(6, 1));
      yield* world.messages(steered, "Another idea", pm(6, 2), true);
      yield* wakes(world);
      const read = reading({ [refusal]: { means: "otherJob", job: menu } });
      for (const worker of [idea, steered])
        assert.strictEqual(
          (yield* world.check(worker, undefined, read)).grantStatus,
          "unrequested",
          worker,
        );
    }),
  ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 a private turn is listed without its words", () =>
  Effect.gen(function* () {
    const world = makeHoldWorld();
    yield* world.play(
      Effect.gen(function* () {
        const id = yield* world.says("owner", harbor, "turn-1", ORDER, pm(3));
        yield* keepOffTheRecord({ threadId: harbor, id, sentAtMs: pm(3) });
        yield* world.messages(checkout, "Checkout totals", pm(3, 1));
        yield* world.says("owner", harbor, "turn-1", "And don't merge it.", pm(3, 2));
        const { ownerSaid } = yield* world.checkWith(checkout);
        assert.deepStrictEqual(
          ownerSaid?.map((listed) => [listed.private, listed.text]),
          [
            [true, undefined],
            [true, undefined],
          ],
        );
      }),
    );
  }).pipe(withHoldStore, provideSql),
);

// Regression for d991b7afd64
it.effect(
  "d991b7afd64 a refusal in a turn that a restart cut before the worker started counts",
  () =>
    inStore((world) =>
      Effect.gen(function* () {
        const order = "Fix the checkout totals. Show me first.";
        yield* world.says("owner", harbor, "turn-1", order, pm(3));
        yield* world.restartsInto("turn-1", "turn-1b", pm(3, 1));
        yield* world.messages(checkout, "Checkout totals", pm(3, 2));
        yield* world.says("owner", harbor, "turn-1b", "Thanks.", pm(3, 3));
        yield* wakes(world);
        const { ownerSaid } = yield* world.checkWith(checkout);
        assert.deepStrictEqual(
          ownerSaid?.map(({ text }) => text),
          [order, "Thanks."],
        );
        const checked = yield* world.check(checkout, undefined, reading({}));
        assert.strictEqual(checked.grantStatus, "withheld");
      }),
    ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 a pull request of an unknown job never merges on standing approval", () =>
  ordered((world) =>
    Effect.gen(function* () {
      yield* wakes(world);
      const checked = yield* world.checkWith(undefined);
      assert.isFalse(checked.autoMerge);
      assert.include(checked.reasons.join(" "), "check again with its workerThreadId");
    }),
  ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 a private steer hides the stored refusal of its turn", () =>
  ordered((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-3", REFUSAL, pm(4));
      yield* world.messages(checkout, "Checkout totals", pm(4, 1));
      const id = yield* world.says("owner", harbor, "turn-3", "I am ill.", pm(4, 2));
      yield* keepOffTheRecord({ threadId: harbor, id, sentAtMs: pm(4, 2) });
      yield* wakes(world);
      const checked = yield* world.checkWith(checkout);
      assert.strictEqual(checked.grantStatus, "withheld");
      assert.notInclude(JSON.stringify(checked), REFUSAL);
    }),
  ),
);

// Regression for d991b7afd64
it.effect(
  "d991b7afd64 an approval of a job the owner took over quotes the words that took it over",
  () =>
    ordered((world) =>
      Effect.gen(function* () {
        const idea = ThreadId.make("worker-idea");
        const refusal = "Don't merge the menu yet.";
        const photos = "Any news on the menu photos?";
        yield* world.says("report", harbor, "turn-3", "Time for the daily look.", pm(4));
        yield* world.messages(idea, "Own idea", pm(4, 1));
        yield* world.says("owner", harbor, "turn-4", photos, pm(5));
        yield* world.says("owner", harbor, "turn-4", "Good idea, finish it.", pm(5) + 1);
        yield* world.messages(idea, "Own idea", pm(5, 1), true);
        yield* world.says("owner", harbor, "turn-5", refusal, pm(6));
        yield* world.messages(idea, "Own idea", pm(6, 1), true);
        yield* wakes(world);
        const checked = yield* world.check(
          idea,
          undefined,
          reading({
            [refusal]: { means: "otherJob", job: menu },
            [photos]: { means: "otherJob", job: menu },
          }),
        );
        assert.isTrue(checked.autoMerge);
        assert.match(checked.next, /It rests on this: [^"]*"Good idea, finish it\."/u);
        const disowned = yield* world.check(idea, undefined, () => ({
          means: "otherJob",
          job: menu,
        }));
        assert.isFalse(disowned.autoMerge);
        assert.deepStrictEqual(
          disowned.ownerSaid?.map(({ text }) => text),
          [photos, "Good idea, finish it."],
        );
      }),
    ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 an older message still in the queue is not taken for the order", () =>
  inStore((world) =>
    Effect.gen(function* () {
      const older = "Any news on the menu photos?";
      yield* world.says("owner", harbor, "turn-1", ORDER, pm(3));
      yield* world.says("owner", harbor, "turn-held", older, pm(2, 50));
      yield* world.whileStillRunning(
        "turn-1",
        world.messages(checkout, "Checkout totals", pm(3, 5)),
      );
      yield* wakes(world);
      const read = reading({ [older]: { means: "otherJob" } });
      const checked = yield* world.check(checkout, undefined, read);
      assert.isTrue(checked.autoMerge, checked.reasons.join(" "));
      assert.include(checked.next, ORDER);
    }),
  ),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 a card's yes counts from its tap, and its refusal from its arrival", () =>
  Effect.gen(function* () {
    type Step = readonly [words: string, tappedAtMs?: number | "unknown"];
    const yes = "> Merge acme/web#88, the checkout totals?\n>\n> A. Yes, merge it\n\nA";
    const squash = "> Merge acme/web#88, the checkout totals?\n\nMerge it. Use squash merge only.";
    const no = "> Merge the checkout totals?\n>\n> B. No, not yet\n\nB";
    const cancel = "Actually, cancel that.";
    const typedYes = "Fine now, go.";
    const read = reading({
      [REFUSAL]: { means: "holds" },
      [no]: { means: "holds" },
      [yes]: { means: "allows" },
      [squash]: { means: "allows" },
      [typedYes]: { means: "allows" },
    });
    const statusAfterSteps = (steps: ReadonlyArray<Step>) =>
      ordered((world) =>
        Effect.gen(function* () {
          for (const [index, [words, tap]] of steps.entries()) {
            const arrivesAtMs = pm(5 + index);
            yield* tap === undefined
              ? world.says("owner", harbor, `turn-step-${index}`, words, arrivesAtMs)
              : world.taps(
                  `card-${index}`,
                  `turn-step-${index}`,
                  words,
                  tap === "unknown" ? undefined : tap,
                  arrivesAtMs,
                );
          }
          yield* wakes(world, 10);
          return (yield* world.check(checkout, undefined, read)).grantStatus;
        }),
      );
    const cases: ReadonlyArray<readonly [ReadonlyArray<Step>, "owner_task" | "withheld"]> = [
      [[[REFUSAL], [yes, pm(5, 30)]], "owner_task"],
      [[[REFUSAL], [squash, pm(5, 30)]], "owner_task"],
      [[[REFUSAL], [yes, pm(4, 30)]], "withheld"],
      [[[REFUSAL], [squash, pm(4, 30)]], "withheld"],
      [[[REFUSAL], [yes, "unknown"]], "withheld"],
      [[[typedYes], [no, pm(4, 30)]], "withheld"],
      [[[REFUSAL], [yes, pm(5, 30)], [cancel]], "withheld"],
      [[[REFUSAL], [yes, pm(5, 30)], [yes, pm(6, 30)], [cancel]], "withheld"],
    ];
    assert.deepStrictEqual(
      yield* Effect.forEach(cases, ([steps]) => statusAfterSteps(steps)),
      cases.map(([, status]) => status),
    );
  }),
);

// Regression for d991b7afd64
it.effect("d991b7afd64 the owner's order to merge a pull request of no known job is enough", () =>
  ordered((world) =>
    Effect.gen(function* () {
      yield* world.says("owner", harbor, "turn-3", "Yes, merge PR #88.", pm(4));
      const checked = yield* world.checkWith(undefined);
      assert.isTrue(checked.autoMerge, checked.reasons.join(" "));
      assert.include(checked.next, 'It rests on this turn\'s words: "Yes, merge PR #88."');
    }),
  ),
);
