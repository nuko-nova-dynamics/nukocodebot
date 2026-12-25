import { assert, beforeEach, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import type { HandedJob } from "../../constitution/handedOrder.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm, quay } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;

const play = <A, E>(
  story: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
  role: { readonly chief?: true },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld(role);
    return yield* world.play(story(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const STARTS = ["owner", "report", "worker", "owner joins"] as const;
const WORKERS = ["new", "unordered", "ordered", "settled", "same run"] as const;
const MARKS = [
  "quotes",
  "guillemets",
  "code",
  "lines",
  "passed along",
  "wrapped quotes",
  "wrapped lines",
  "no marks",
  "flag only",
] as const;
const SAYINGS = [
  (n: number) => `Redesign page number ${n} of the menu.`,
  (n: number) => `Don't merge the change to page ${n}.`,
  (n: number) => `Keep page ${n} out of main until Friday.`,
  (n: number) => `What about the photo on page ${n}?`,
  (n: number) => `Wait with ${n}.`,
  (n: number) => `Release page ${n} into release/${n}.0 today.`,
] as const;

const randomFrom = (seed: number) => {
  let state = seed + 1;
  return (below: number) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5;
    state ^= state >>> 12;
    return (state >>> 0) % below;
  };
};

const caseOf = (seed: number) => {
  const pick = randomFrom(seed);
  const quotes = 1 + pick(12);
  const isLinked = pick(2) === 0;
  const mark = pick(4) === 0 ? "flag only" : MARKS[pick(MARKS.length)]!;
  const worker = WORKERS[Math.floor(seed / STARTS.length) % WORKERS.length]!;
  return {
    isLinked,
    starts: STARTS[seed % STARTS.length]!,
    worker,
    sender: worker !== "new" && pick(3) === 0 ? quay : harbor,
    isChief: pick(2) === 0,
    mark,
    said: Array.from({ length: quotes }, (_, n) => ({
      words: SAYINGS[pick(SAYINGS.length)]!(n + 1),
      hour: mark === "flag only" || pick(2) === 0 ? 1 : 5,
    })).toSorted((left, right) => left.hour - right.hour),
  };
};

const wrapped = (words: string, start: string) =>
  words
    .split(" ")
    .map((word, n) => (n === 2 ? `\n${start}${word}` : n === 0 ? word : ` ${word}`))
    .join("");

const marked = (words: string, mark: (typeof MARKS)[number]) => {
  switch (mark) {
    case "guillemets":
      return `The owner: «${words}»`;
    case "code":
      return `The owner: \`${words}\``;
    case "lines":
      return `> ${words}`;
    case "wrapped quotes":
      return `The owner: "${wrapped(words, "")}"`;
    case "wrapped lines":
      return `> ${wrapped(words, "> ")}`;
    case "no marks":
      return `The owner wrote: ${words}`;
    case "flag only":
      return "Please go on with the till.";
    default:
      return `The owner: "${words}"`;
  }
};

const settles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly id: string }>`
    SELECT id FROM nuko_open_work WHERE thread_id = ${checkout}
  `;
  const service = yield* OpenWork;
  yield* service.close({ botThreadId: harbor, id: row!.id, reason: "Done.", by: "bot" });
});

const missingIn = (seed: number) => {
  const { starts, worker, mark, said, isLinked, sender, isChief } = caseOf(seed);
  return play(
    (world) =>
      Effect.gen(function* () {
        const hands = (
          to: ThreadId,
          title: string,
          atMs: number,
          isNew: boolean,
          job?: HandedJob,
        ) =>
          isLinked
            ? world.messagesLinked(
                to,
                title,
                atMs,
                isNew ? "assignment" : "followUp",
                job,
                worker === "same run",
              )
            : world.messages(to, title, atMs, worker === "same run", job);
        const speak = Effect.fnUntraced(function* (hour: number) {
          for (const [n, one] of said.entries()) {
            if (one.hour !== hour) continue;
            yield* world.says("owner", sender, `turn-${hour}-${n}`, one.words, pm(hour, n));
            yield* world.endTurn;
          }
        });
        yield* speak(1);
        if (worker !== "new") {
          const by = worker === "ordered" ? "owner" : "report";
          yield* world.says(by, harbor, "turn-3", "Tidy the docs.", pm(3));
          yield* hands(checkout, "Docs", pm(3, 1), true);
          yield* world.endTurn;
          if (worker === "settled") yield* settles;
        }
        yield* speak(5);
        const now = "This one is for the till.";
        const by = starts === "worker" ? "bot" : starts === "owner" ? "owner" : "report";
        const from = by === "bot" ? { senderThreadId: checkout } : {};
        yield* world.says(by, sender, "turn-7", by === "owner" ? now : "It is ready.", pm(7), from);
        if (starts === "owner joins") yield* world.says("owner", sender, "turn-7", now, pm(7, 1));
        const isTheirs = starts.startsWith("owner");
        const isFlagged = mark === "flag only" || (mark === "passed along" && isTheirs);
        const text = said.map(({ words }) => marked(words, mark)).join("\n");
        const target: ThreadId = worker === "new" ? menu : checkout;
        const job = { text, includeOwnerMessage: isFlagged };
        yield* sender === quay
          ? world.sendsToAnothersWorker(target, pm(7, 2), isLinked, job)
          : hands(target, "Till", pm(7, 2), worker === "new", job);
        yield* world.endTurn;
        const { ownerSaid = [] } = yield* world.checkWith(target, undefined, undefined, isLinked);
        const listed = new Set(ownerSaid.map((one) => one.text));
        const quoted = said
          .map(({ words }) => words)
          .filter((words) => mark !== "no marks" || words.split(/\W+/u).length > 4);
        const isDocsNewest = sender === harbor && worker === "ordered" && said.at(-1)!.hour === 1;
        const latest = isDocsNewest ? "Tidy the docs." : said.at(-1)!.words;
        const passed = isTheirs ? now : latest;
        const expected = [...(mark === "flag only" ? [] : quoted), ...(isFlagged ? [passed] : [])];
        const missing = expected.filter((words) => !listed.has(words));
        const where = `${isLinked ? "linked" : "local"}${sender === quay ? ", second Bot" : ""}${isChief ? ", chief" : ""}`;
        return missing.length === 0
          ? []
          : [`${seed}: ${mark}, ${where}, ${starts}, ${worker}, ${said.length}: ${missing[0]}`];
      }),
    isChief ? { chief: true } : {},
  );
};

describe("the owner's words a Bot passes to a worker", () => {
  // Regression for #521
  it.effect.each([0, 1, 2, 3, 4, 5, 6, 7])(
    "#521 are never missing from what the check lists, group %i",
    (group) =>
      Effect.gen(function* () {
        const seeds = Array.from({ length: 14 }, (_, n) => group * 14 + n);
        const missing = yield* Effect.forEach(seeds, missingIn);
        assert.deepStrictEqual(missing.flat(), []);
      }),
  );
});
