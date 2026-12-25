import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { compareDays, savedDaysIn, whyNotComparable } from "../../testkit/days/compare.ts";
import { makeLedger, type Turn } from "../../testkit/days/owed.ts";
import { shorten } from "../../testkit/days/shorten.ts";

const BOT = "thread:bot-1";
const OTHER = "thread:bot-2";

describe("what the owner is owed", () => {
  it("owes him the turn he wrote in and the result of the work it launched", () => {
    const ledger = makeLedger();
    ledger.ownerWrote.set("OW1", BOT);
    const his = ledger.starts("run-1", BOT, "Owner asks OW1X");
    const work = ledger.launches(his);
    const result = ledger.starts("run-2", BOT, `BG${work}X finished`);
    assert.isTrue(ledger.isOwed(his.id));
    assert.isTrue(ledger.isOwed(result.id));
  });

  it("owes him nothing for a routine, or for his words quoted in another Bot's chat", () => {
    const ledger = makeLedger();
    ledger.ownerWrote.set("OW1", BOT);
    assert.isFalse(ledger.isOwed(ledger.starts("run-1", BOT, "Routine RT2X").id));
    assert.isFalse(ledger.isOwed(ledger.starts("run-2", OTHER, "He said: OW1X").id));
  });

  it("owes him the answer another Bot gave to a question from his turn, not from a routine", () => {
    const answered = (startsWith: string) => {
      const ledger = makeLedger();
      ledger.ownerWrote.set("OW1", BOT);
      const question = ledger.asks(ledger.starts("run-1", BOT, startsWith), OTHER);
      const answer = ledger.closes(ledger.starts("run-2", OTHER, `Question QU${question}X?`));
      return ledger.isOwed(ledger.starts("run-3", BOT, `Closing words RE${answer}X.`).id);
    };
    assert.isTrue(answered("Owner asks OW1X"));
    assert.isFalse(answered("Routine RT2X"));
  });

  it("still owes him a turn that a restart cut and the server resumed", () => {
    const ledger = makeLedger();
    ledger.ownerWrote.set("OW1", BOT);
    ledger.starts("run-1", BOT, "Owner asks OW1X");
    assert.isTrue(ledger.isOwed(ledger.starts("run-2", BOT, "Continue where you left off.").id));
    assert.isFalse(ledger.isOwed(ledger.starts("run-3", OTHER, "Continue where you left off.").id));
  });

  it("owes him nothing for a note that only lists the work a restart stopped", () => {
    const ledger = makeLedger();
    ledger.ownerWrote.set("OW1", BOT);
    const work = ledger.launches(ledger.starts("run-1", BOT, "Owner asks OW1X"));
    const lost = `Note: this background work was cancelled before it finished.\n- BG${work}X job`;
    const resumed = `${lost}\n\nContinue where you left off.`;
    assert.isFalse(ledger.isOwed(ledger.starts("run-2", BOT, lost).id));
    assert.isTrue(ledger.isOwed(ledger.starts("run-3", BOT, resumed).id));
    ledger.ownerWrote.set("OW9", OTHER);
    const before = ledger.starts("run-4", OTHER, `${lost}\n\nUser message:\nOwner asks OW9X`);
    assert.deepStrictEqual(before.startedWith, ["OW9"]);
  });
});

it("owes him more than stopped work when he or his other work is in that turn too", () => {
  const ledger = makeLedger();
  ledger.ownerWrote.set("OW1", BOT).set("OW2", BOT);
  const his = ledger.starts("run-1", BOT, "Owner asks OW1X");
  const [stopped, other] = [ledger.launches(his), ledger.launches(his)];
  const note = `Stopped:\n- BG${stopped}X job`;
  assert.isFalse(ledger.isOwedForMore(ledger.starts("run-2", BOT, note)));
  const joined = ledger.starts("run-3", BOT, note);
  ledger.joins(joined, "Owner asks OW2X");
  assert.isTrue(ledger.isOwedForMore(joined));
  const withNews = ledger.starts("run-4", BOT, note);
  ledger.joins(withNews, `BG${other}X finished`);
  assert.isTrue(ledger.isOwedForMore(withNews));
});

describe("what reaches a turn", () => {
  it("settles only the questions the other Bot had read, by its answer or by a notice", () => {
    const settledBy = (news: (ledger: ReturnType<typeof makeLedger>, turn: Turn) => string) => {
      const ledger = makeLedger();
      ledger.ownerWrote.set("OW1", BOT);
      const read = ledger.asks(ledger.starts("run-1", BOT, "Owner asks OW1X"), OTHER);
      const waiting = ledger.asks(ledger.starts("run-2", BOT, "Routine RT2X"), OTHER);
      const answering = ledger.starts("run-3", OTHER, `Question QU${read}X?`);
      const told = ledger.starts("run-4", BOT, news(ledger, answering));
      assert.isTrue(ledger.isOwed(told.id));
      assert.isTrue(ledger.questions.get(read)!.heard);
      assert.isFalse(ledger.questions.get(waiting)!.heard);
    };
    settledBy((ledger, turn) => `Own answer AN${ledger.answersItself(turn, BOT)}X.`);
    settledBy(() => `${OTHER} has not answered your message.`);
  });

  it("settles the questions to each Bot that a turn is told has not answered", () => {
    const ledger = makeLedger();
    const third = "thread:bot-3";
    const asking = ledger.starts("run-1", BOT, "Routine RT1X");
    const asked = [OTHER, third].map((to) => ledger.asks(asking, to));
    ledger.starts("run-2", OTHER, `Question QU${asked[0]}X?`);
    ledger.starts("run-3", third, `Question QU${asked[1]}X?`);
    const notices = [OTHER, third].map((bot) => `${bot} has not answered your message.`);
    ledger.starts("run-4", BOT, notices.join("\n\n"));
    assert.deepStrictEqual(
      asked.map((question) => ledger.questions.get(question)!.heard),
      [true, true],
    );
  });

  it("counts a message that comes again after its answer, not one a restart sends again", () => {
    const ledger = makeLedger();
    ledger.ownerWrote.set("OW1", BOT).set("OW2", BOT);
    ledger.closes(ledger.starts("run-1", BOT, "Owner asks OW1X"));
    ledger.starts("run-2", BOT, "Owner asks OW1X\n\nOwner asks OW2X");
    ledger.starts("run-3", BOT, "Continue where you left off. Owner asks OW2X");
    assert.isTrue(ledger.cameAgainAfterItsAnswer("OW1"));
    assert.isFalse(ledger.cameAgainAfterItsAnswer("OW2"));
  });

  it("counts an answer that one Bot gets twice, not one that two Bots each get once", () => {
    const ledger = makeLedger();
    const [first, second] = [BOT, "thread:bot-3"].map((asker) =>
      ledger.asks(ledger.starts(`asks-${asker}`, asker, "Routine RT1X"), OTHER),
    );
    const answering = ledger.starts("run-1", OTHER, `Question QU${first}X? Question QU${second}X?`);
    const answer = `Closing words RE${ledger.closes(answering)}X.`;
    ledger.closes(ledger.starts("run-2", BOT, answer));
    ledger.closes(ledger.starts("run-3", "thread:bot-3", answer));
    assert.isEmpty(ledger.answersGivenTwice());
    ledger.starts("run-4", BOT, answer);
    assert.deepStrictEqual(
      ledger.answersGivenTwice().map(({ thread }) => thread),
      [BOT],
    );
  });

  it("counts a message only where it was sent, and one that a note names as told", () => {
    const ledger = makeLedger();
    ledger.arrivals.set("QU1", BOT).set("PR2", BOT);
    ledger.closes(ledger.starts("run-1", OTHER, "Your message still waits: Question QU1X?"));
    const note = "Note: Stop also stopped watching these pull requests:\n- #2 (site-PR2X)";
    const deferred = `Another Bot answered while you worked.\n\n${note}`;
    ledger.starts("run-2", BOT, `${deferred}\n\nUser message:\nQuestion QU1X?`);
    assert.isFalse(ledger.cameAgainAfterItsAnswer("QU1"));
    assert.lengthOf(ledger.turnsReachedBy("QU1"), 1);
    assert.lengthOf(ledger.turnsReachedBy("PR2"), 0);
    assert.isTrue(ledger.namedInNote("PR2", BOT));
  });

  it("lets an answer settle only the questions that had reached the Bot", () => {
    const ledger = makeLedger();
    ledger.workerAsks("WK1", "worker", BOT);
    ledger.workerAsks("WK2", "worker", BOT);
    ledger.starts("run-1", BOT, "Report WK1X: which branch?");
    ledger.workerHears("worker", BOT);
    ledger.starts("run-2", BOT, "Report WK2X: which color?");
    assert.deepStrictEqual(
      ledger.unheardWorkers().map(({ mark }) => mark),
      ["WK2"],
    );
  });
});

it.effect("shortens a failing day to the steps the failure needs", () =>
  Effect.gen(function* () {
    const day = Array.from({ length: 32 }, (_, step) => step);
    const shortest = yield* shorten(day, (steps) =>
      Effect.succeed([3, 17, 30].every((step) => steps.includes(step))),
    );
    assert.deepStrictEqual(shortest, [3, 17, 30]);
  }),
);

it("finds a new fault of a kind the day already had", () => {
  const card = { check: "LOST", way: "a card" } as const;
  const message = { check: "LOST", way: "never reached a turn" } as const;
  const day = { seed: 1, stops: false };
  const compared = compareDays([{ ...day, found: [card] }], [{ ...day, found: [message] }]);
  assert.deepStrictEqual(compared.newlyFailing, [{ seed: 1, found: [message] }]);
  assert.deepStrictEqual(compared.noLongerFailing, []);
});

it("finds the days that fail now and did not before, and those it cannot compare", () => {
  const hidden = { check: "HIDDEN", way: "a card" } as const;
  const lost = { check: "LOST", way: "never reached a turn" } as const;
  assert.deepStrictEqual(
    compareDays(
      [
        { seed: 1, stops: false, found: [] },
        { seed: 2, stops: false, found: [hidden] },
        { seed: 3, stops: false, found: [lost] },
        { seed: 4, stops: false, found: [], unplayed: "a step did not finish" },
        { seed: 5, stops: false, found: [] },
      ],
      [
        { seed: 1, stops: false, found: [hidden] },
        { seed: 2, stops: false, found: [hidden] },
        { seed: 3, stops: false, found: [] },
        { seed: 4, stops: false, found: [lost] },
      ],
    ),
    {
      compared: 3,
      notCompared: [4, 5],
      newlyFailing: [{ seed: 1, found: [hidden] }],
      noLongerFailing: [3],
    },
  );
});

it("refuses to compare days that were not played the same way", () => {
  const day = (seed: number, stops: boolean) => ({ seed, stops, found: [] });
  assert.isUndefined(whyNotComparable([[day(1, false)], [day(1, false), day(2, false)]]));
  assert.isDefined(whyNotComparable([[day(1, false)], [day(1, true)]]));
  assert.isDefined(whyNotComparable([[day(1, false), day(1, false)], [day(1, false)]]));
  assert.isDefined(whyNotComparable([[], [day(1, false)]]));
  assert.lengthOf(savedDaysIn(`${JSON.stringify(day(1, false))}\n`) ?? [], 1);
  for (const line of [
    "null",
    "{",
    '{"seed":1,"stops":false,"found":[{}]}',
    '{"seed":1,"found":[]}',
  ])
    assert.isUndefined(savedDaysIn(line));
});
