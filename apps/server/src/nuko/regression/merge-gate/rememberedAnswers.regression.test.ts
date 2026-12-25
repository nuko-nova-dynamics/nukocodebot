import * as SlowClock from "../../../../testkit/slowClock.ts";
import { assert, beforeEach, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import type { OwnerAnswer } from "../../pullRequests/ownerAnswers.ts";
import {
  ensureMergeAnswersTable,
  readMergeAnswers,
  saveMergeAnswers,
} from "../../pullRequests/rememberedAnswers.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm, quay, wharf } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;

const ORDER = "Redesign the menu page of the café.";
const REMARK = "The photos look better already.";
const NO = "Don't merge the prices yet.";

const play = <A, E>(
  story: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(story(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const ordered = Effect.fnUntraced(function* (world: World, ...later: ReadonlyArray<string>) {
  yield* world.says("owner", harbor, "turn-1", ORDER, pm(1));
  yield* world.messages(checkout, "Menu", pm(1, 1));
  yield* world.endTurn;
  for (const [n, words] of later.entries()) {
    yield* world.says("owner", harbor, `turn-2-${n}`, words, pm(2, n));
    yield* world.endTurn;
  }
});

const texts = ({ ownerSaid = [] }: { readonly ownerSaid?: ReadonlyArray<{ text?: string }> }) =>
  ownerSaid.map(({ text }) => text);

const answersTo = Effect.fnUntraced(function* (
  world: World,
  read: (text: string) => Omit<OwnerAnswer, "messageId">,
) {
  const { ownerSaid = [] } = yield* world.checkWith(checkout);
  return ownerSaid.map(({ messageId, text = "" }) => ({ messageId, ...read(text) }));
});
const nothing = () => ({ means: "nothing" }) as const;

describe("the answers a Bot gave in an earlier merge check", () => {
  // Regression for #524
  it.effect("#524 are kept, so a later check asks only about new messages", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        const first = yield* world.checkWith(checkout, yield* answersTo(world, nothing));
        assert.isTrue(first.autoMerge);
        const again = yield* world.checkWith(checkout);
        assert.isTrue(again.autoMerge);
        assert.deepStrictEqual(texts(again), []);
        assert.strictEqual(again.answersOnRecord, 2);
        yield* world.says("owner", harbor, "turn-3", "What about the terrace?", pm(3));
        yield* world.endTurn;
        const later = yield* world.checkWith(checkout);
        assert.isFalse(later.autoMerge);
        assert.deepStrictEqual(texts(later), ["What about the terrace?"]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 never cover a no, which every check asks about again", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK, NO);
        yield* world.checkWith(checkout, yield* answersTo(world, nothing));
        const again = yield* world.checkWith(checkout);
        assert.isFalse(again.autoMerge);
        assert.deepStrictEqual(texts(again), [NO]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 are refused for a message edited after the Bot read it", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        const read = yield* answersTo(world, nothing);
        const edited = "I would rather look at it on Friday.";
        yield* world.edits(REMARK, edited);
        const checked = yield* world.checkWith(checkout, read);
        assert.isFalse(checked.autoMerge);
        assert.deepStrictEqual(texts(checked), [edited]);
        assert.isFalse((yield* world.checkWith(checkout)).autoMerge);
        const holds = { messageId: checked.ownerSaid![0]!.messageId, means: "holds" } as const;
        assert.strictEqual((yield* world.checkWith(checkout, [holds])).grantStatus, "withheld");
        const free = yield* world.checkWith(checkout, [{ ...holds, means: "nothing" }]);
        assert.isTrue(free.autoMerge);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 never cover a message whose words changed since", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        const first = yield* world.checkWith(checkout, yield* answersTo(world, nothing));
        assert.isTrue(first.autoMerge);
        const edited = "I would rather look at it on Friday.";
        yield* world.edits(REMARK, edited);
        const again = yield* world.checkWith(checkout);
        assert.isFalse(again.autoMerge);
        assert.deepStrictEqual(texts(again), [edited]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 never cover a message the Bot could not place", () =>
    play((world) =>
      Effect.gen(function* () {
        const vague = "Give me a day for that.";
        yield* ordered(world, vague);
        const unclear = { means: "unclear", seemsAbout: "the menu or the prices" } as const;
        yield* world.checkWith(
          checkout,
          yield* answersTo(world, (text) => (text === vague ? unclear : nothing())),
        );
        const again = yield* world.checkWith(checkout);
        assert.isFalse(again.autoMerge);
        assert.deepStrictEqual(texts(again), [vague]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 do not count once the pull request belongs to another job", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        yield* world.checkWith(checkout, yield* answersTo(world, nothing));
        const service = yield* OpenWork;
        const sql = yield* SqlClient.SqlClient;
        const [open] = yield* sql<{ readonly id: string }>`SELECT id FROM nuko_open_work`;
        yield* service.close({ botThreadId: harbor, id: open!.id, reason: "Done.", by: "bot" });
        const next = "Now build the order form.";
        yield* world.says("owner", harbor, "turn-3", next, pm(3));
        yield* world.messages(checkout, "Order form", pm(3, 1));
        yield* world.endTurn;
        assert.includeMembers(texts(yield* world.checkWith(checkout)), [ORDER, REMARK, next]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 count like answers given now", () =>
    play((world) =>
      Effect.gen(function* () {
        const quiet = "I would rather look at it on Friday.";
        yield* ordered(world, quiet);
        const holds = { means: "holds" } as const;
        const read = (text: string) => (text === quiet ? holds : nothing());
        const first = yield* world.checkWith(checkout, yield* answersTo(world, read));
        const again = yield* world.checkWith(checkout);
        assert.strictEqual(first.grantStatus, "withheld");
        assert.strictEqual(again.grantStatus, "withheld");
        assert.isFalse(again.autoMerge);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 are not lost when one answer names a message of another list", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK, "Use the blue one.");
        const [first, second, third] = yield* answersTo(world, nothing);
        const stray = { messageId: "message-of-another-list", means: "nothing" } as const;
        const checked = yield* world.checkWith(checkout, [first!, second!, stray]);
        const reasons = checked.reasons.join(" ");
        assert.include(reasons, stray.messageId);
        assert.include(reasons, `Still without an answer: ${third!.messageId}.`);
        assert.deepStrictEqual(texts(checked), ["Use the blue one."]);
        const done = yield* world.checkWith(checkout, [third!, stray]);
        assert.isTrue(done.autoMerge);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 do not count for a second assignment to the same worker", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        yield* world.checkWith(checkout, yield* answersTo(world, nothing));
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE nuko_open_work SET assignment_generation = assignment_generation + 1`;
        assert.deepStrictEqual(texts(yield* world.checkWith(checkout)), [ORDER, REMARK]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 stop counting when a correction could not be kept", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        const answers = yield* answersTo(world, nothing);
        assert.isTrue((yield* world.checkWith(checkout, answers)).autoMerge);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER full_disk BEFORE INSERT ON nuko_merge_answers
          BEGIN SELECT RAISE(FAIL, 'disk full'); END
        `;
        const corrected = answers.map((answer) => ({ ...answer, means: "unclear" as const }));
        const failed = yield* Effect.flip(world.checkWith(checkout, corrected));
        assert.include(failed.message, "could not keep your answers");
        for (const { messageId } of corrected) assert.include(failed.message, messageId);
        const restarted = yield* world.restart(world.checkWith(checkout)).pipe(Effect.scoped);
        assert.isFalse(restarted.autoMerge);
        assert.deepStrictEqual(texts(restarted), [ORDER, REMARK]);
        const next = yield* world.checkWith(checkout);
        assert.isFalse(next.autoMerge);
        assert.deepStrictEqual(texts(next), [ORDER, REMARK]);
        yield* sql`DROP TRIGGER full_disk`;
        yield* world.checkWith(checkout, answers.slice(1));
        assert.deepStrictEqual(texts(yield* world.checkWith(checkout)), [ORDER]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 are all shown on request, long messages shortened", () =>
    play((world) =>
      Effect.gen(function* () {
        const long = Array.from({ length: 4 }, (_, n) => `Remark ${n}: ${"more ".repeat(2500)}`);
        yield* ordered(world, ...long);
        for (let round = 0; round < 3; round += 1)
          yield* world.checkWith(checkout, yield* answersTo(world, nothing));
        const { recordedAnswers = [] } = yield* world.checkWith(checkout);
        assert.lengthOf(recordedAnswers, 5);
        assert.isTrue(recordedAnswers.every(({ text = "" }) => text.length <= 301));
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 still lead to a no behind another worker with the same order", () =>
    play((world) =>
      Effect.gen(function* () {
        const handed = { text: `The owner wrote: "${ORDER}"` };
        yield* world.says("owner", harbor, "turn-1", ORDER, pm(1));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-2", "The build passed.", pm(2));
        yield* world.messages(checkout, "Menu", pm(2, 1), false, handed);
        yield* world.messages(menu, "Menu photos", pm(2, 2), false, handed);
        yield* world.endTurn;
        const isOrder = (text: string) =>
          ({ means: text === ORDER ? "orders" : "nothing" }) as const;
        const first = yield* world.checkWith(checkout, yield* answersTo(world, isOrder));
        assert.isTrue(first.autoMerge);
        assert.isTrue((yield* world.checkWith(checkout)).autoMerge);
        yield* world.says("owner", wharf, "wharf-1", NO, pm(3));
        yield* world.endTurn;
        yield* world.says("report", wharf, "wharf-2", "Still running.", pm(4));
        yield* world.sendsToAnothersWorker(menu, pm(4, 1), false, { text: "Go on." }, wharf);
        yield* world.endTurn;
        const again = yield* world.checkWith(checkout);
        assert.isFalse(again.autoMerge);
        assert.deepStrictEqual(texts(again), [NO]);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 for a message of another list do not widen the search", () =>
    play((world) =>
      Effect.gen(function* () {
        const handed = (words: string) => ({ text: `The owner wrote: "${words}"` });
        const other = "Repaint the terrace of the restaurant.";
        yield* world.says("owner", wharf, "wharf-1", NO, pm(0, 30));
        yield* world.says("owner", quay, "quay-1", other, pm(0, 40));
        yield* world.says("owner", harbor, "turn-1", ORDER, pm(1));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-2", "The build passed.", pm(2));
        yield* world.messages(checkout, "Menu", pm(2, 1), false, handed(ORDER));
        yield* world.endTurn;
        yield* world.says("report", quay, "quay-2", "The build passed.", pm(2, 10));
        yield* world.sendsToAnothersWorker(menu, pm(2, 11), false, handed(other));
        yield* world.says("report", wharf, "wharf-2", "Still running.", pm(2, 20));
        yield* world.sendsToAnothersWorker(menu, pm(2, 21), false, { text: "Go on." }, wharf);
        yield* world.endTurn;
        const sql = yield* SqlClient.SqlClient;
        const [stray] = yield* sql<{ readonly id: string }>`
          SELECT message_id AS id FROM orchestration_v2_projection_messages
          WHERE json_extract(payload_json, '$.text') = ${other}
        `;
        const isOrder = (text: string) =>
          ({ means: text === ORDER ? "orders" : "nothing" }) as const;
        const answers = yield* answersTo(world, isOrder);
        const checked = yield* world.checkWith(checkout, [
          ...answers,
          { messageId: stray!.id, means: "orders" },
        ]);
        assert.deepStrictEqual(texts(checked), []);
        assert.isTrue(checked.autoMerge);
        assert.include(checked.reasons.join(" "), stray!.id);
      }),
    ),
  );

  // Regression for #524
  it.effect.each(
    [false, true].flatMap((isLinked) =>
      (["told before", "told to another Bot", "already merged"] as const).map((when) => ({
        isLinked,
        when,
      })),
    ),
  )("#524 with the order of another pull request never merge this one (%j)", ({ isLinked, when }) =>
    play((world) =>
      Effect.gen(function* () {
        const other = "Repaint the terrace of the restaurant.";
        const bot = when === "told to another Bot" ? quay : harbor;
        const sends = (worker: ThreadId, from: ThreadId, atMs: number, words: string) => {
          const job = { text: `The owner wrote: "${words}"` };
          if (from !== harbor)
            return world.sendsToAnothersWorker(worker, atMs, isLinked, job, from);
          return isLinked
            ? world.messagesLinked(worker, "Work", atMs, "assignment", job)
            : world.messages(worker, "Work", atMs, false, job);
        };
        const sql = yield* SqlClient.SqlClient;
        yield* world.says("owner", bot, "other-1", other, pm(1));
        yield* world.endTurn;
        yield* world.says("report", bot, "other-2", "All green.", pm(1, 10));
        yield* sends(menu, bot, pm(1, 11), other);
        yield* world.endTurn;
        if (when === "already merged") {
          const service = yield* OpenWork;
          const [open] = yield* sql<{ readonly id: string }>`SELECT id FROM nuko_open_work`;
          yield* service.close({ botThreadId: harbor, id: open!.id, reason: "Merged.", by: "bot" });
        }
        yield* world.says("owner", harbor, "turn-1", ORDER, pm(2));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-2", "The build passed.", pm(3));
        yield* sends(checkout, harbor, pm(3, 1), ORDER);
        yield* world.endTurn;
        const said = yield* sql<{ readonly messageId: string; readonly text: string }>`
          SELECT message_id AS messageId, json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_messages
          WHERE json_extract(payload_json, '$.createdBy') = 'user'
        `;
        assert.lengthOf(said, 2);
        const answers = (order: string) =>
          said.map(({ messageId, text }) => ({
            messageId,
            means: text === order ? ("orders" as const) : ("nothing" as const),
          }));
        const wrong = yield* world.checkWith(checkout, answers(other), undefined, isLinked, pm(6));
        assert.isFalse(wrong.autoMerge);
        const later = yield* world.checkWith(checkout, undefined, undefined, isLinked, pm(6));
        assert.isFalse(later.autoMerge);
        const right = yield* world.checkWith(checkout, answers(ORDER), undefined, isLinked, pm(6));
        assert.isTrue(right.autoMerge);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 end after 30 days, also when nothing else is saved", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureMergeAnswersTable(sql);
      const of = { botThreadId: harbor, pullRequest: "https://example.test/pull/1", jobKey: "a" };
      const answer = { messageId: "message-1", means: "nothing" } as const;
      yield* saveMergeAnswers(sql, of, [answer]);
      yield* SlowClock.adjust("29 days");
      assert.deepStrictEqual(yield* readMergeAnswers(sql, of), [answer]);
      yield* SlowClock.adjust("2 days");
      assert.deepStrictEqual(yield* readMergeAnswers(sql, of), []);
    }).pipe(provideSql),
  );

  // Regression for #524
  it.effect("#524 of workers without an open work entry stay apart", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ordered(world, REMARK);
        const service = yield* OpenWork;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM nuko_open_work`;
        const keyOf = (worker: ThreadId, orderedAtMs: number) =>
          Effect.map(
            service.ownerMessagesOfJob!({
              botThreadId: harbor,
              workerThreadIds: [worker],
              pullRequestUrls: ["https://example.test/pull/1"],
              orderedAtMs,
              includeAllBots: false,
            }),
            (found) => found!.jobKey,
          );
        const keys = yield* Effect.all([
          keyOf(checkout, pm(1)),
          keyOf(menu, pm(1)),
          keyOf(checkout, pm(2)),
        ]);
        assert.strictEqual(new Set(keys).size, 3);
      }),
    ),
  );

  // Regression for #524
  it.effect("#524 never cover another pull request, Bot or job", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureMergeAnswersTable(sql);
      const of = { botThreadId: harbor, pullRequest: "https://example.test/pull/1", jobKey: "a" };
      const answer = { messageId: "message-1", means: "allows" } as const;
      yield* saveMergeAnswers(sql, of, [answer]);
      assert.deepStrictEqual(yield* readMergeAnswers(sql, of), [answer]);
      const others = [
        { ...of, pullRequest: "https://example.test/pull/2" },
        { ...of, botThreadId: quay },
        { ...of, jobKey: "b" },
      ];
      const found = yield* Effect.forEach(others, (other) => readMergeAnswers(sql, other));
      assert.deepStrictEqual(found.flat(), []);
    }).pipe(provideSql),
  );
});
