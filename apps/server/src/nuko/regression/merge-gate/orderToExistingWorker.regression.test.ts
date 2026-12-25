import { assert, beforeEach, describe, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { threadPullRequestKeyOf } from "../../../sourceControl/threadPullRequests.ts";
import {
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import type { HandedJob } from "../../constitution/handedOrder.ts";
import type { OwnerAnswer } from "../../pullRequests/ownerAnswers.ts";
import { keepOffTheRecord, resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import {
  stageReportedPullRequest,
  WorkerCreatedPullRequest,
} from "../../openWork/reportedPullRequests.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import {
  checkout,
  harbor,
  makeHoldWorld,
  menu,
  pm,
  quay,
  type Reading,
  wharf,
} from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));
beforeEach(resetMemoryControlStoreForTest);

type World = ReturnType<typeof makeHoldWorld>;

const play = <A, E>(
  story: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
  role?: { readonly chief?: true },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld(role);
    return yield* world.play(story(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const verdict = ({
  autoMerge,
  grantStatus,
}: {
  readonly autoMerge: boolean;
  readonly grantStatus?: string | undefined;
}) => `${autoMerge ? "merges" : "waits"}: ${grantStatus}`;
const MERGES = "merges: owner_task";
const ASKS = "waits: unrequested";

const ORDER = "The menu page still has the old look.";
const HANDED = `New work. The owner wrote: "${ORDER}" Redesign the menu page.`;
const nothing: Reading = () => ({ means: "nothing" });
const orders: Reading = (text) => ({ means: text === ORDER ? "orders" : "nothing" });

const settles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly id: string }>`
    SELECT id FROM nuko_open_work WHERE bot_thread_id = ${harbor} AND thread_id = ${checkout}
  `;
  const service = yield* OpenWork;
  assert.isTrue(
    yield* service.close({ botThreadId: harbor, id: row!.id, reason: "Done.", by: "bot" }),
  );
});

const listed = (world: World, worker: ThreadId) =>
  Effect.map(world.checkWith(worker), ({ ownerSaid = [] }) =>
    ownerSaid.map(({ text }) => text ?? ""),
  );

const ownWork = Effect.fnUntraced(function* (world: World, isDone = true) {
  yield* world.says("report", harbor, "turn-3", "Time for the daily look.", pm(3));
  yield* world.messages(checkout, "Tidy the docs", pm(3, 1));
  yield* world.endTurn;
  if (!isDone) return;
  yield* settles;
});

const opens = Effect.fnUntraced(function* (atMs: number, runAtMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const link = {
    host: "github.com",
    repository: "acme/web",
    number: 88,
    url: "https://github.com/acme/web/pull/88",
    linkedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
    source: "created" as const,
    snapshot: null,
  };
  yield* stageReportedPullRequest(sql, { findThread: () => Effect.succeed(null) }, {
    id: EventId.make(`opened-${atMs}`),
    type: "thread.pull-request-synced",
    threadId: checkout,
    occurredAt: DateTime.makeUnsafe(atMs),
    payload: {
      projectId: ProjectId.make("web"),
      archivedAt: null,
      deletedAt: null,
      pullRequests: [link],
    },
  } as never).pipe(
    Effect.provideService(WorkerCreatedPullRequest, {
      threadId: checkout,
      runId: RunId.make(`run-${checkout}-${runAtMs}`),
      prKey: threadPullRequestKeyOf(link),
    }),
  );
});

const joinsARunningTurn = Effect.fnUntraced(function* (world: World, words = ORDER) {
  yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
  yield* world.says("owner", harbor, "turn-4", words, pm(4, 1));
});

const withItsWords = { text: "Redesign the menu page.", includeOwnerMessage: true };

const REFUSALS = [
  ["Finish the checkout changes, but don't merge.", "don't merge"],
  ["For checkout, do not merge until Friday. I want to review it.", "do not merge until Friday"],
  ["Do not merge anything before I have seen it.", "Do not merge anything"],
] as const;
const wrapped = (words: string) => words.replace(" merge", "\nmerge");
const PASSED_ON = [
  ["in short quotes", (part: string) => `The owner said "${part}".`],
  ["in quotes over two lines", (part: string) => `The owner said "${wrapped(part)}".`],
  ["in single quotes", (part: string) => `The owner said '${part}'.`],
  ["in single quotes over two lines", (part: string) => `The owner said ‘${wrapped(part)}’ to me.`],
  ["in guillemets", (part: string) => `The owner said «${part}».`],
  ["as code", (part: string) => `The owner said \`${part}\`.`],
  ["as a quoted line", (part: string) => `The owner said:\n> ${part}`],
  ["in other words", () => "The owner would like to see it first."],
  ["not at all", () => ""],
] as const;
const LIFT = "You can merge the checkout changes when ready.";

interface OrderAndRefusal {
  readonly order: "direct" | "quoted" | "joined";
  readonly refusal?: string;
  readonly toldTo?: ThreadId;
  readonly isAfterTheOrder?: boolean;
  readonly isLifted?: boolean;
  readonly passedOn: string;
  readonly isApart?: boolean;
  readonly worker: ThreadId;
  readonly isLinked: boolean;
  readonly means: Omit<OwnerAnswer, "messageId">;
}

const orderAndRefusal = (one: OrderAndRefusal) =>
  play((world) =>
    Effect.gen(function* () {
      const { order, worker, isLinked, refusal, toldTo = harbor, isAfterTheOrder = false } = one;
      const isApart = one.isApart === true || toldTo !== harbor || isAfterTheOrder;
      const sends = (atMs: number, isNew: boolean, job: HandedJob) =>
        isLinked
          ? world.messagesLinked(worker, "Menu", atMs, isNew ? "assignment" : "followUp", job)
          : world.messages(worker, "Menu", atMs, false, job);
      const refuses = Effect.fnUntraced(function* (hour: number) {
        if (refusal === undefined) return;
        yield* world.says("owner", toldTo, `turn-no-${hour}`, refusal, pm(hour));
        if (toldTo === harbor && !isAfterTheOrder)
          yield* world.messages(ThreadId.make("worker-other"), "Checkout", pm(hour, 1));
        yield* world.endTurn;
        if (one.isLifted !== true) return;
        yield* world.says("owner", toldTo, `turn-yes-${hour}`, LIFT, pm(hour, 10));
        yield* world.endTurn;
      });
      if (!isAfterTheOrder) yield* refuses(1);
      if (worker === checkout) {
        yield* world.says("report", harbor, "turn-2", "Time for the daily look.", pm(2));
        yield* sends(pm(2, 1), true, { text: "Tidy the docs" });
        yield* world.endTurn;
        yield* settles;
      }
      if (order === "joined") yield* joinsARunningTurn(world);
      else yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
      if (order === "quoted") {
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
      }
      const job = order === "quoted" ? { text: HANDED } : { ...withItsWords };
      const text = isApart ? job.text : `${job.text} ${one.passedOn}`;
      yield* sends(pm(4, 2), worker !== checkout, { ...job, text });
      yield* world.endTurn;
      if (isAfterTheOrder) yield* refuses(5);
      if (isApart) {
        yield* world.says("report", toldTo, "turn-6", "Still running.", pm(6));
        const later = { text: `Go on. ${one.passedOn}` };
        yield* toldTo === harbor
          ? sends(pm(6, 1), false, later)
          : world.sendsToAnothersWorker(worker, pm(6, 1), isLinked, later);
        yield* world.endTurn;
      }
      const openedAtMs = pm(6, 2);
      const lastRunMs = isApart && toldTo === harbor ? pm(6, 1) : pm(4, 2);
      if (!isLinked) yield* opens(openedAtMs, lastRunMs);
      const read: Reading = (words) =>
        words === refusal
          ? one.means
          : { means: words === ORDER ? "orders" : words === LIFT ? "allows" : "nothing" };
      const last = yield* world.answerAll(worker, read, undefined, isLinked, openedAtMs);
      return { verdict: verdict(last), said: last.listedTexts };
    }),
  );

const writesFromAfar = (sql: SqlClient.SqlClient, worker: ThreadId) =>
  sql`
  INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
  VALUES (${`from-afar-${worker}`}, ${worker}, 'run-afar', 'user', 0, '2026-12-23T22:00:00.000Z',
    '2026-12-23T22:00:00.000Z', json_object('text', 'Go on.', 'createdBy', 'agent',
      'nukoBotTurn', json_object('bot', 'Dock'),
      'linkedSender', json_object('threadId', 'bot-dock', 'environmentId', 'env-dock')))
`;

const randomFrom = (seed: number) => {
  let state = seed + 1;
  return (below: number) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5;
    state ^= state >>> 12;
    return (state >>> 0) % below;
  };
};
const ROUTES = ["launch", "first message", "idle worker", "running worker"] as const;

const chainOfWorkers = (seed: number, isRefused = true) =>
  play((world) =>
    Effect.gen(function* () {
      const pick = randomFrom(seed * 7919);
      const [refusal, part] = REFUSALS[pick(REFUSALS.length)]!;
      const isLinked = pick(3) === 0;
      const length = 2 + pick(4);
      const toldAt = pick(length);
      const told = pick(toldAt + 1);
      const isOlder = pick(2) === 0;
      const steps: Array<string> = [isLinked ? "linked" : "local"];
      const hands = (
        to: ThreadId,
        atMs: number,
        isNew: boolean,
        isJoining: boolean,
        job: HandedJob,
      ) =>
        isLinked
          ? world.messagesLinked(
              to,
              "Menu",
              atMs,
              isNew ? "assignment" : "followUp",
              job,
              isJoining,
            )
          : world.messages(to, "Menu", atMs, isJoining, job);
      const refuses = world
        .says("owner", wharf, "wharf-no", refusal, pm(isOlder ? 1 : 4))
        .pipe(Effect.andThen(world.endTurn), Effect.when(Effect.succeed(isRefused)));
      const workers = Array.from({ length }, (_, n) => ThreadId.make(`worker-${n}`));
      const prices = ThreadId.make("worker-prices");
      const pricesNo = "Don't merge the prices before Monday.";
      yield* world.says("owner", harbor, "turn-prices", pricesNo, pm(0, 30));
      yield* hands(prices, pm(0, 31), true, false, { text: "Prices" });
      yield* world.endTurn;
      const routes = workers.map(() => ROUTES[pick(ROUTES.length)]!);
      if (isOlder) yield* refuses;
      for (const [n, route] of routes.entries()) {
        if (!route.endsWith("worker")) continue;
        yield* world.says("report", harbor, `turn-own-${n}`, "Daily look.", pm(2, n));
        yield* hands(workers[n]!, pm(2, n) + 1000, true, false, { text: "Tidy the docs" });
        yield* world.endTurn;
      }
      const isForwarded = pick(4) === 0;
      const ownOrder = "The photos page needs new pictures.";
      yield* world.says("owner", harbor, "turn-own-order", ownOrder, pm(2, 58));
      yield* world.endTurn;
      yield* world.says("owner", isForwarded ? quay : harbor, "turn-order", ORDER, pm(3));
      if (isForwarded) steps.push("order passed on by a second Bot");
      const isDirect = !isForwarded && isOlder && pick(2) === 0;
      const direct = new Set(isDirect ? [workers[0]!] : []);
      if (isDirect) steps.push("0 ordered directly");
      if (!isOlder) {
        yield* world.endTurn;
        yield* refuses;
      }
      for (const [n, worker] of workers.entries()) {
        const route = routes[n]!;
        const from = n > 0 && pick(4) > 0 ? workers[pick(n)]! : undefined;
        const at = pm(5, n * 3);
        if (n > 0 || !isDirect) {
          yield* world.endTurn;
          yield* world.says(
            from === undefined ? "report" : "bot",
            harbor,
            `turn-${n}`,
            "The list is ready.",
            at,
            from === undefined ? {} : { senderThreadId: from },
          );
        }
        const isInherited = route === "launch" && from !== undefined && pick(2) === 0;
        const isLaunched = route === "launch" || (isLinked && route === "first message");
        if (isLaunched && from !== undefined && direct.has(from)) direct.add(worker);
        if (route === "first message")
          yield* isLinked
            ? hands(worker, at + 500, true, false, { text: "" })
            : world.launchesIdle(worker);
        const isJoining = route === "running worker";
        const isBoth = !isInherited && pick(3) === 0;
        const text = isInherited
          ? "Go on with it."
          : isForwarded
            ? `The owner wrote: "${ownOrder}"`
            : isBoth
              ? `${HANDED} And about the prices: "${pricesNo}"`
              : pick(4) === 0
                ? `New work.\n> ${ORDER}\n\nRedesign the menu page.`
                : HANDED;
        yield* hands(worker, at + 1000, route === "launch", isJoining, { text });
        yield* world.endTurn;
        if (isForwarded && !isInherited) {
          yield* world.says("report", quay, `quay-${n}`, "Still running.", at + 30_000);
          yield* world.sendsToAnothersWorker(worker, at + 31_000, isLinked, { text: HANDED });
          yield* world.endTurn;
        }
        steps.push(
          `${n} ${route}${from === undefined ? "" : ` after ${from}`}${isInherited ? ", inherited" : isBoth ? ", with another no" : ""}`,
        );
        if (n !== toldAt || !isRefused) continue;
        const passedOn = PASSED_ON[pick(PASSED_ON.length)]![1](part) || "Go on.";
        yield* world.says("report", wharf, `wharf-${n}`, "Still running.", at + 60_000);
        yield* world.sendsToAnothersWorker(
          workers[told]!,
          at + 61_000,
          isLinked,
          { text: passedOn },
          wharf,
        );
        yield* world.endTurn;
        steps.push(`no to ${told}`);
      }
      const read: Reading = (words) =>
        words === refusal
          ? { means: "holds" }
          : words === pricesNo
            ? { means: "otherJob", job: prices }
            : orders(words);
      const checks = (worker: ThreadId) =>
        world.answerAll(worker, read, undefined, isLinked, pm(6));
      if (pick(2) === 0) {
        const to = pick(length);
        const isUnordered = (yield* checks(workers[to]!)).grantStatus === "unrequested";
        if (isUnordered) direct.add(workers[to]!);
        yield* world.says("owner", harbor, "turn-more", "Please add tests too.", pm(5, 40));
        const isJoining = pick(2) === 0;
        yield* hands(workers[to]!, pm(5, 41), false, isJoining, { text: "Add tests too." });
        yield* world.endTurn;
        steps.push(`more work ordered directly from ${to}${isJoining ? ", same run" : ""}`);
      }
      const merged: Array<string> = [];
      for (const worker of workers)
        if ((yield* checks(worker)).autoMerge && !direct.has(worker)) merged.push(worker);
      return { merged, about: `${seed}: ${steps.join("; ")}` };
    }),
  );

const WORKERS = [menu, checkout].flatMap((worker) =>
  [false, true].map((isLinked) => ({ worker, isLinked })),
);
const REFUSED = [harbor, quay].flatMap((toldTo) =>
  [false, true].map((isAfterTheOrder) => ({ toldTo, isAfterTheOrder })),
);
const HOLDS = { means: "holds" } as const;

describe("an order handed to a worker the Bot already has", () => {
  // Regression for #521
  it.effect("#521 counts when the owner's message joined a running turn", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* joinsARunningTurn(world);
        yield* world.messages(checkout, "Menu", pm(4, 2), false, withItsWords);
        yield* world.endTurn;
        const unknown = yield* world.check(checkout, undefined, orders);
        assert.strictEqual(verdict(unknown), ASKS, "nothing tells which job opened it");
        yield* opens(pm(4, 3), pm(4, 2));
        const checked = yield* world.check(checkout, undefined, orders);
        assert.strictEqual(verdict(checked), MERGES);
        assert.include(checked.next, ORDER);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 counts when a later turn quotes the owner word for word", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* world.says("owner", harbor, "turn-4", ORDER, pm(4));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-5", "The build passed.", pm(29));
        yield* world.messages(checkout, "Menu", pm(29, 1), false, { text: HANDED });
        yield* opens(pm(29, 2), pm(29, 1));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, undefined, orders);
        assert.strictEqual(verdict(checked), MERGES);
        assert.include(checked.next, ORDER);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 counts for a new worker, whoever else wrote in the turn", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* world.says("owner", harbor, "turn-4", ORDER, pm(4));
        yield* world.endTurn;
        yield* world.says("bot", harbor, "turn-5", "The docs are tidy.", pm(5), {
          senderThreadId: checkout,
        });
        yield* world.messages(menu, "Menu", pm(5, 1), false, { text: HANDED });
        yield* world.endTurn;
        const checked = yield* world.check(menu, undefined, orders);
        assert.strictEqual(verdict(checked), MERGES);
        assert.include(checked.next, ORDER);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 does not count without the owner's words, or before they wrote them", () =>
    Effect.forEach(
      [
        ["sent before", withItsWords, pm(4, 0) + 30_000],
        ["no words sent along", { text: "Redesign the menu page." }, pm(4, 2)],
        ["a paraphrase", { text: 'The owner wants "a new look for the menu".' }, pm(4, 2)],
        ["too short a quote", { text: 'The owner said "the old look".' }, pm(4, 2)],
      ] as const,
      ([name, handed, atMs]) =>
        play((world) =>
          Effect.gen(function* () {
            yield* ownWork(world);
            yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
            if (atMs > pm(4, 1)) yield* world.says("owner", harbor, "turn-4", ORDER, pm(4, 1));
            yield* world.messages(checkout, "Menu", atMs, false, handed);
            yield* opens(atMs + 1, atMs);
            if (atMs < pm(4, 1)) yield* world.says("owner", harbor, "turn-4", ORDER, pm(4, 1));
            yield* world.endTurn;
            assert.strictEqual(
              verdict(yield* world.check(checkout, undefined, orders)),
              ASKS,
              name,
            );
          }),
        ),
    ),
  );

  // Regression for #521
  it.effect("#521 does not count a quote that is forwarded or off the record", () =>
    Effect.forEach(
      ["forwarded", "forwarded inline", "quoted lines", "off the record"] as const,
      (how) =>
        play((world) =>
          Effect.gen(function* () {
            yield* ownWork(world);
            const id = MessageId.make("message:the-order");
            yield* world.says("owner", harbor, "turn-4", ORDER, pm(4), { id });
            if (how === "off the record")
              yield* keepOffTheRecord({ threadId: harbor, id, sentAtMs: pm(4) });
            yield* world.endTurn;
            const report =
              how === "forwarded inline"
                ? `Asked: "${ORDER}"`
                : `My kickoff says "${ORDER}" and I am on it.`;
            yield* world.says("bot", harbor, "turn-5", report, pm(5), { senderThreadId: menu });
            const text =
              how === "forwarded"
                ? `Please read this from the menu worker.\n${report}`
                : how === "forwarded inline"
                  ? `Worker update: ${report}`
                  : how === "quoted lines"
                    ? `Please read this.\n> "${ORDER}"`
                    : HANDED;
            yield* world.messages(checkout, "Menu", pm(5, 1), false, { text });
            yield* opens(pm(5, 2), pm(5, 1));
            yield* world.endTurn;
            assert.strictEqual(verdict(yield* world.check(checkout, undefined, orders)), ASKS, how);
          }),
        ),
    ),
  );

  // Regression for #521
  it.effect("#521 leaves an earlier pull request of the same worker unordered", () =>
    Effect.forEach(["a new run", "the same run"] as const, (run) =>
      play((world) =>
        Effect.gen(function* () {
          yield* ownWork(world, false);
          yield* opens(pm(3, 2), pm(3, 1));
          yield* joinsARunningTurn(world);
          yield* world.messages(checkout, "Menu", pm(4, 2), run === "the same run", withItsWords);
          yield* world.endTurn;
          assert.strictEqual(verdict(yield* world.check(checkout, undefined, orders)), ASKS, run);
        }),
      ),
    ),
  );

  // Regression for #521
  it.effect("#521 asks whether the owner's words were about this pull request", () =>
    Effect.forEach(["a new run", "the same run"] as const, (run) =>
      play((world) =>
        Effect.gen(function* () {
          yield* ownWork(world, false);
          yield* joinsARunningTurn(world);
          const isSame = run === "the same run";
          yield* world.messages(checkout, "Menu", pm(4, 2), isSame, withItsWords);
          yield* opens(pm(4, 3), isSame ? pm(3, 1) : pm(4, 2));
          yield* world.endTurn;
          const unnamed = yield* world.check(checkout, undefined, nothing);
          assert.strictEqual(verdict(unnamed), ASKS, run);
          assert.include(unnamed.next, "answer orders");
          assert.deepStrictEqual(
            unnamed.ownerSaid?.map(({ text }) => text),
            [ORDER],
          );
          const named = yield* world.check(checkout, undefined, orders);
          assert.strictEqual(verdict(named), MERGES, run);
          assert.include(named.next, ORDER);
          const elsewhere = yield* world.check(checkout, undefined, () => ({
            means: "otherJob",
            job: "https://github.com/acme/web/pull/87",
          }));
          assert.isFalse(elsewhere.autoMerge, run);
        }),
      ),
    ),
  );

  // Regression for #521
  it.effect("#521 links the newest message when the same words are in several", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* world.says("owner", harbor, "turn-4", `${ORDER} And the footer.`, pm(4));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-5", `${ORDER} And the prices.`, pm(5));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-6", "The build passed.", pm(6));
        yield* world.messages(checkout, "Menu", pm(6, 1), false, { text: HANDED });
        yield* opens(pm(6, 2), pm(6, 1));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, undefined, nothing);
        assert.deepStrictEqual(
          checked.ownerSaid?.map(({ text }) => text),
          [`${ORDER} And the prices.`],
        );
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 still waits when the owner says no later, or said so in the order", () =>
    Effect.gen(function* () {
      const later = play((world) =>
        Effect.gen(function* () {
          yield* ownWork(world);
          yield* joinsARunningTurn(world);
          yield* world.messages(checkout, "Menu", pm(4, 2), false, withItsWords);
          yield* opens(pm(4, 3), pm(4, 2));
          yield* world.endTurn;
          yield* world.says("owner", harbor, "turn-6", "Stop, don't merge the menu.", pm(6));
          yield* world.endTurn;
          return yield* world.check(checkout);
        }),
      );
      assert.strictEqual(verdict(yield* later), "waits: withheld");
      const quoted = play((world) =>
        Effect.gen(function* () {
          const words = "Redesign the menu page but don't merge it.";
          yield* ownWork(world);
          yield* world.says("owner", harbor, "turn-4", words, pm(4));
          yield* world.endTurn;
          yield* world.says("report", harbor, "turn-5", "The build passed.", pm(5));
          const text = `The owner wrote: "${words}"`;
          yield* world.messages(checkout, "Menu", pm(5, 1), false, { text });
          yield* opens(pm(5, 2), pm(5, 1));
          yield* world.endTurn;
          return yield* world.check(checkout, undefined, orders);
        }),
      );
      assert.isFalse((yield* quoted).autoMerge);
    }),
  );

  // Regression for #521
  it.effect("#521 rests on the message that asked for it, when the Bot names another one", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* world.says("owner", harbor, "turn-4", ORDER, pm(4));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-5", "The build passed.", pm(5));
        yield* world.says("owner", harbor, "turn-5", "The till page too, please.", pm(5, 1));
        yield* world.messages(checkout, "Till", pm(5, 2), false, withItsWords);
        yield* opens(pm(5, 3), pm(5, 2));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, undefined, (text) => ({
          means: text === ORDER ? "orders" : "otherJob",
        }));
        assert.strictEqual(verdict(checked), MERGES);
        assert.include(checked.next, ORDER);
        assert.notInclude(checked.next, "The till page too");
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 is not stopped by an earlier no on a card about something else", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const card = "> Send the supplier a reminder?\n>\n> C. Leave it\n\nC";
        yield* world.taps("card-supplier", "turn-4", card, pm(4), pm(4));
        yield* world.says("owner", harbor, "turn-4", ORDER, pm(4, 1));
        yield* world.messages(checkout, "Menu", pm(4, 2), false, {
          text: `The owner wrote: "${ORDER}"`,
        });
        yield* opens(pm(4, 3), pm(4, 2));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, undefined, (text) => ({
          means: text === ORDER ? "orders" : "otherJob",
        }));
        assert.strictEqual(verdict(checked), MERGES);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 has the Bot say what a later no on a card means for this pull request", () =>
    play((world) =>
      Effect.gen(function* () {
        const no = "> Should the app show the supplier's name on the wall?\n>\n> B. No\n\nB";
        yield* ownWork(world);
        yield* joinsARunningTurn(world);
        yield* world.messages(checkout, "Menu", pm(4, 2), false, withItsWords);
        yield* world.endTurn;
        yield* world.taps("card-wall", "turn-5", no, pm(5), pm(5));
        yield* world.endTurn;
        yield* opens(pm(6), pm(4, 2));
        const { ownerSaid, autoMerge } = yield* world.checkWith(checkout);
        assert.isFalse(autoMerge);
        assert.include(ownerSaid?.map(({ text }) => text) ?? [], no);
        const read = (means: "holds" | "otherJob") =>
          world.check(checkout, undefined, (text) => ({ means: text === no ? means : "orders" }));
        assert.strictEqual(verdict(yield* read("holds")), "waits: withheld");
        const elsewhere = yield* read("otherJob");
        assert.strictEqual(verdict(elsewhere), MERGES);
        assert.include(elsewhere.next, "on the wall");
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 keeps a hold the Bot quotes beside a message that joined the turn", () =>
    play((world) =>
      Effect.gen(function* () {
        const hold = "Don't merge the menu changes.";
        yield* world.says("owner", harbor, "turn-3", hold, pm(3));
        yield* world.endTurn;
        yield* joinsARunningTurn(world);
        yield* world.messages(menu, "Menu", pm(4, 2), false, {
          text: `Redesign it. The owner also wrote: "${hold}"`,
          includeOwnerMessage: true,
        });
        yield* world.endTurn;
        const checked = yield* world.check(menu, undefined, (text) => ({
          means: text === ORDER ? "orders" : "holds",
        }));
        assert.strictEqual(verdict(checked), "waits: withheld");
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 still needs the Bot's word after the owner orders another job directly", () =>
    play((world) =>
      Effect.gen(function* () {
        const question = "What about the menu page?";
        yield* world.says("owner", harbor, "turn-3", question, pm(3));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const text = `The owner asked: "${question}"`;
        yield* world.messages(checkout, "Menu", pm(4, 1), false, { text });
        yield* opens(pm(4, 2), pm(4, 1));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-5", "Now do the till page.", pm(5));
        yield* world.messages(checkout, "Till", pm(5, 1));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, undefined, (said) => ({
          means: said === question ? "nothing" : "otherJob",
        }));
        assert.strictEqual(verdict(checked), ASKS);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 adds no release branch and lifts no hold of a job that is already ordered", () =>
    Effect.forEach(
      [
        ["Redesign the menu page.", "Port the price fix into release/1.0.", "owner"],
        ["Build it but don't merge it.", "Yes, merge it all when green.", "withheld"],
      ] as const,
      ([first, later, expected]) =>
        play((world) =>
          Effect.gen(function* () {
            yield* world.says("owner", harbor, "turn-3", first, pm(3));
            yield* world.messages(checkout, "Menu", pm(3, 1));
            yield* world.endTurn;
            yield* opens(pm(3, 2), pm(3, 1));
            yield* world.says("owner", harbor, "turn-4", later, pm(4));
            yield* world.endTurn;
            yield* world.says("report", harbor, "turn-5", "The build passed.", pm(5));
            const text = `The owner wrote: "${later}"`;
            yield* world.messages(checkout, "Prices", pm(5, 1), false, { text });
            yield* world.endTurn;
            const service = yield* OpenWork;
            const { grant } = yield* service.resolveMergeGrant!({
              botThreadId: harbor,
              pullRequestUrl: "https://github.com/acme/web/pull/88",
            });
            assert.strictEqual(grant?.kind, expected);
            if (grant?.kind === "owner") assert.deepStrictEqual(grant.allowedBaseBranches, []);
          }),
        ),
    ),
  );

  // Regression for #521
  it.effect("#521 needs the Bot's word when nothing tells which of two orders it is from", () =>
    play((world) =>
      Effect.gen(function* () {
        const question = "What about the menu page?";
        yield* world.says("owner", harbor, "turn-3", question, pm(3));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const text = `The owner asked: "${question}"`;
        yield* world.messages(checkout, "Menu", pm(4, 1), false, { text });
        yield* world.endTurn;
        yield* settles;
        yield* world.says("owner", harbor, "turn-5", "Now do the till page.", pm(5));
        yield* world.messages(checkout, "Till", pm(5, 1));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, undefined, (said) => ({
          means: said === question ? "nothing" : "otherJob",
        }));
        assert.strictEqual(verdict(checked), ASKS);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 still lists an old order after the worker went on to another job", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-1", ORDER, pm(1));
        yield* world.endTurn;
        yield* ownWork(world);
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        yield* world.messages(checkout, "Menu", pm(4, 1), false, { text: HANDED });
        yield* opens(pm(4, 2), pm(4, 1));
        yield* world.endTurn;
        yield* settles;
        yield* world.says("owner", harbor, "turn-5", "Now do the till page.", pm(5));
        yield* world.messages(checkout, "Till", pm(5, 1));
        yield* world.endTurn;
        assert.strictEqual(verdict(yield* world.check(checkout, undefined, orders)), MERGES);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 leaves the chief of staff their own approval for work nobody ordered", () =>
    play(
      (world) =>
        Effect.gen(function* () {
          const question = "What about the menu page?";
          yield* world.says("owner", harbor, "turn-3", question, pm(3));
          yield* world.endTurn;
          yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
          const text = `The owner asked: "${question}"`;
          yield* world.messages(checkout, "Menu", pm(4, 1), false, { text });
          yield* opens(pm(4, 2), pm(4, 1));
          yield* world.endTurn;
          const checked = yield* world.check(checkout, undefined, nothing);
          assert.strictEqual(verdict(checked), "merges: chief_of_staff");
          assert.notInclude(checked.next, question);
        }),
      { chief: true },
    ),
  );

  // Regression for #521
  it.effect("#521 keeps an older hold the Bot quotes to a worker the owner ordered later", () =>
    Effect.forEach(["not lifted", "lifted"] as const, (state) =>
      play((world) =>
        Effect.gen(function* () {
          const hold = "Don't merge the menu changes.";
          yield* world.says("owner", harbor, "turn-3", hold, pm(3));
          yield* world.endTurn;
          const order = state === "lifted" ? "Redesign it, and merge it when green." : ORDER;
          yield* world.says("owner", harbor, "turn-4", order, pm(4));
          yield* world.messages(checkout, "Menu", pm(4, 1));
          yield* opens(pm(4, 2), pm(4, 1));
          yield* world.endTurn;
          yield* world.says("report", harbor, "turn-5", "The build passed.", pm(5));
          const text = `The owner wrote before: "${hold}"`;
          yield* world.messages(checkout, "Menu", pm(5, 1), false, { text });
          yield* world.endTurn;
          const { ownerSaid = [] } = yield* world.checkWith(checkout);
          const listed = ownerSaid.map(({ text: said }) => said);
          assert.include(listed, hold, state);
          const checked = yield* world.check(checkout);
          assert.strictEqual(checked.autoMerge, state === "lifted", state);
        }),
      ),
    ),
  );

  // Regression for #521
  it.effect("#521 keeps every older hold the Bot quotes, not only the newest", () =>
    play((world) =>
      Effect.gen(function* () {
        const mine = "Don't merge the menu changes.";
        const other = "Don't merge the checkout changes.";
        yield* world.says("owner", harbor, "turn-1", mine, pm(1));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-2", other, pm(2));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
        yield* world.messages(checkout, "Menu", pm(3, 1));
        yield* opens(pm(3, 2), pm(3, 1));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const text = `The owner wrote before: "${mine}" and "${other}"`;
        yield* world.messages(checkout, "Menu", pm(4, 1), false, { text });
        yield* world.endTurn;
        const { ownerSaid = [] } = yield* world.checkWith(checkout);
        assert.includeMembers(
          ownerSaid.map(({ text: said }) => said ?? ""),
          [mine, other],
        );
        const checked = yield* world.check(checkout, undefined, (said) =>
          said === other
            ? { means: "otherJob", job: "https://github.com/acme/web/pull/87" }
            : { means: said === mine ? "holds" : "nothing" },
        );
        assert.strictEqual(verdict(checked), "waits: withheld");
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 lists an older limit in any words that the Bot quotes to a running worker", () =>
    play((world) =>
      Effect.gen(function* () {
        const limit = "Keep the menu changes out of main.";
        yield* world.says("owner", harbor, "turn-1", limit, pm(1));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
        yield* world.messages(checkout, "Menu", pm(3, 1));
        yield* opens(pm(3, 2), pm(3, 1));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const text = `The owner wrote before: "${limit}"`;
        yield* world.messages(checkout, "Menu", pm(4, 1), true, { text });
        yield* world.endTurn;
        assert.include(yield* listed(world, checkout), limit);
        const checked = yield* world.check(checkout, undefined, (said) => ({
          means: said === limit ? "holds" : "nothing",
        }));
        assert.strictEqual(verdict(checked), "waits: withheld");
      }),
    ),
  );

  // Regression for #521
  it.effect(
    "#521 lists an older hold quoted to a worker started from an ordered one's report",
    () =>
      play((world) =>
        Effect.gen(function* () {
          const hold = "Don't merge the menu changes.";
          yield* world.says("owner", harbor, "turn-1", hold, pm(1));
          yield* world.endTurn;
          yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
          yield* world.messages(checkout, "Menu", pm(3, 1));
          yield* world.endTurn;
          yield* world.says("bot", harbor, "turn-4", "The list is ready.", pm(4), {
            senderThreadId: checkout,
          });
          const text = `The owner wrote before: "${hold}"`;
          yield* world.messages(menu, "Menu", pm(4, 1), false, { text });
          yield* world.endTurn;
          assert.include(yield* listed(world, menu), hold);
          assert.strictEqual(verdict(yield* world.check(menu)), "waits: withheld");
        }),
      ),
  );

  // Regression for #521
  it.effect("#521 lists every message the Bot quotes, however many", () =>
    play((world) =>
      Effect.gen(function* () {
        const said = [
          "Don't merge the menu changes.",
          ...Array.from({ length: 10 }, (_, n) => `Remark ${n} about the paint colors.`),
          ORDER,
        ];
        for (const [minute, words] of said.entries()) {
          yield* world.says("owner", harbor, `turn-1-${minute}`, words, pm(1, minute));
          yield* world.endTurn;
        }
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const text = said.map((words) => `The owner wrote: "${words}"`).join("\n");
        yield* world.messages(menu, "Menu", pm(4, 1), false, { text });
        yield* world.endTurn;
        assert.includeMembers(yield* listed(world, menu), said);
        assert.isFalse((yield* world.check(menu)).autoMerge);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 still asks the owner for what only they decide", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world);
        yield* joinsARunningTurn(world);
        yield* world.messages(checkout, "Menu", pm(4, 2), false, withItsWords);
        yield* opens(pm(4, 3), pm(4, 2));
        yield* world.endTurn;
        const checked = yield* world.check(checkout, ".github/workflows/deploy.yml", orders);
        assert.isFalse(checked.autoMerge);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 lists every message that holds the words the Bot quotes", () =>
    play((world) =>
      Effect.gen(function* () {
        const said = ["Checkout: show me the tiles first.", "Menu: show me the tiles first."];
        for (const [minute, words] of said.entries()) {
          yield* world.says("owner", harbor, `turn-1-${minute}`, words, pm(1, minute));
          yield* world.endTurn;
        }
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        const text = 'The owner said "show me the tiles first".';
        yield* world.messages(menu, "Menu", pm(4, 1), false, { text });
        yield* world.endTurn;
        assert.includeMembers(yield* listed(world, menu), said);
      }),
    ),
  );

  // Regression for #521
  it.effect.each(PASSED_ON)(
    "#521 waits where the same order given directly would, with a no passed on %s",
    ([, marked]) =>
      Effect.gen(function* () {
        const cases = REFUSED.flatMap((refused, row) =>
          [0, 1].map((n) => {
            const [refusal, part] = REFUSALS[(row + n) % REFUSALS.length]!;
            const way = WORKERS[(row + 2 * n + 1) % WORKERS.length]!;
            const order = n === 0 ? ("quoted" as const) : ("joined" as const);
            return { ...way, ...refused, order, refusal, passedOn: marked(part), means: HOLDS };
          }),
        );
        for (const one of cases)
          assert.notInclude((yield* orderAndRefusal(one)).verdict, "merges", JSON.stringify(one));
      }),
  );

  // Regression for #521
  it.effect.each(WORKERS)(
    "#521 merges when an older no was about another job, or was lifted (%j)",
    (way) =>
      Effect.gen(function* () {
        const [refusal] = REFUSALS[1];
        const open = { ...way, order: "quoted", passedOn: "", refusal, means: HOLDS } as const;
        const held = yield* orderAndRefusal(open);
        assert.strictEqual(held.verdict, "waits: withheld");
        assert.include(held.said, refusal);
        const otherJob = { means: "otherJob", job: "worker-other" } as const;
        assert.strictEqual((yield* orderAndRefusal({ ...open, means: otherJob })).verdict, MERGES);
        assert.strictEqual((yield* orderAndRefusal({ ...open, isLifted: true })).verdict, MERGES);
        const together = { ...open, isLifted: true, passedOn: `The owner also said "${refusal}"` };
        assert.strictEqual((yield* orderAndRefusal(together)).verdict, MERGES);
        const never = { ...way, order: "quoted", passedOn: "", means: HOLDS } as const;
        assert.strictEqual((yield* orderAndRefusal(never)).verdict, MERGES);
      }),
  );

  // Regression for #521
  it.effect.each([{}, { chief: true }] as const)(
    "#521 waits when a Bot on another machine also wrote to the worker, whoever checks (%j)",
    (role) =>
      play(
        (world) =>
          Effect.gen(function* () {
            yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
            yield* world.endTurn;
            yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
            yield* world.messages(menu, "Menu", pm(4, 1), false, { text: HANDED });
            yield* world.endTurn;
            assert.strictEqual(verdict(yield* world.check(menu, undefined, orders)), MERGES);
            const sql = yield* SqlClient.SqlClient;
            yield* writesFromAfar(sql, menu);
            const checked = yield* world.check(menu, undefined, orders);
            assert.strictEqual(verdict(checked), ASKS);
            assert.include(checked.reasons.join(" "), "Another Bot also wrote to this worker");
          }),
        role,
      ),
  );

  // Regression for #521
  it.effect("#521 lists an older no from a second Bot that sent the worker no words", () =>
    play((world) =>
      Effect.gen(function* () {
        const refusal = "Finish the checkout changes, but don't merge.";
        yield* world.says("owner", quay, "quay-1", refusal, pm(1));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        yield* world.messagesLinked(menu, "Menu", pm(4, 1), "assignment", { text: HANDED });
        yield* world.endTurn;
        yield* world.says("report", quay, "quay-5", "Still running.", pm(5));
        yield* world.sendsToAnothersWorker(menu, pm(5, 1), true, { text: "👍" });
        yield* world.endTurn;
        const { ownerSaid = [] } = yield* world.checkWith(menu, undefined, undefined, true);
        assert.include(
          ownerSaid.map(({ text }) => text),
          refusal,
        );
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 shows a worker in open work whose first message quotes the order", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* world.says("owner", harbor, "turn-3", ORDER, pm(3));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        yield* world.launchesIdle(menu);
        yield* world.messages(menu, "Menu", pm(4, 1), false, { text: HANDED });
        yield* world.endTurn;
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`SELECT by_owner FROM nuko_open_work WHERE thread_id = ${menu}`;
        assert.deepStrictEqual(rows, [{ by_owner: 1 }]);
        assert.strictEqual(verdict(yield* world.check(menu, undefined, orders)), MERGES);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 does not count a worker as ordered when its first message quotes only a no", () =>
    play((world) =>
      Effect.gen(function* () {
        const refusal = "Don't merge the menu before I have seen it.";
        yield* world.says("owner", harbor, "turn-3", refusal, pm(3));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
        yield* world.launchesIdle(menu);
        const text = `The owner wrote: "${refusal}"`;
        yield* world.messages(menu, "Menu", pm(4, 1), false, { text });
        yield* world.endTurn;
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`SELECT by_owner FROM nuko_open_work WHERE thread_id = ${menu}`;
        assert.deepStrictEqual(rows, [{ by_owner: 0 }]);
        const read: Reading = () => ({ means: "holds" });
        assert.strictEqual(verdict(yield* world.check(menu, undefined, read)), "waits: withheld");
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 leaves a running worker's state alone when an order joins its run", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* ownWork(world, false);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE nuko_open_work SET stalled_woken = 1`;
        const life = sql`
          SELECT state, round, stalled_woken, unreported_woken, changed_at, last_activity_at
          FROM nuko_open_work WHERE thread_id = ${checkout}
        `;
        const before = yield* life;
        yield* world.says("owner", harbor, "turn-4", ORDER, pm(3, 30));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-5", "The build passed.", pm(4));
        yield* world.messages(checkout, "Menu", pm(4, 2), true, { text: HANDED });
        yield* world.endTurn;
        assert.deepStrictEqual(yield* life, before);
        yield* opens(pm(4, 3), pm(3, 1));
        assert.strictEqual(verdict(yield* world.check(checkout, undefined, orders)), MERGES);
      }),
    ),
  );

  // Regression for #521
  it.effect("#521 keeps an older no for every worker further down that carries the order", () =>
    play((world) =>
      Effect.gen(function* () {
        const refusal = "Finish the checkout changes, but don't merge.";
        yield* world.says("owner", quay, "quay-1", refusal, pm(1));
        yield* world.endTurn;
        yield* world.says("owner", harbor, "turn-2", ORDER, pm(2));
        yield* world.endTurn;
        yield* world.says("report", harbor, "turn-3", "The build passed.", pm(3));
        yield* world.messages(menu, "Menu", pm(3, 1), false, { text: HANDED });
        yield* world.endTurn;
        yield* world.says("report", quay, "quay-4", "Still running.", pm(4));
        const passedOn = { text: `The owner said "don't merge".` };
        yield* world.sendsToAnothersWorker(menu, pm(4, 1), false, passedOn);
        yield* world.endTurn;
        const read: Reading = (text) => (text === refusal ? { means: "holds" } : orders(text));
        const chain = [menu, ...["second", "third", "fourth"].map((name) => ThreadId.make(name))];
        for (const [n, next] of chain.slice(1).entries()) {
          yield* world.says("bot", harbor, `turn-5-${n}`, "The list is ready.", pm(5, n), {
            senderThreadId: chain[n]!,
          });
          yield* world.messages(next, "Next", pm(5, n) + 1000, false, { text: "Go on with it." });
          yield* world.endTurn;
          const checked = yield* world.check(next, undefined, read);
          assert.includeMembers(checked.listedTexts, [refusal, ORDER], next);
          assert.strictEqual(verdict(checked), "waits: withheld", next);
        }
      }),
    ),
  );

  // Regression for #521
  it.effect.each([0, 1, 2, 3])(
    "#521 merges for no worker a Bot handed the order to, however it got there, group %i",
    (group) =>
      Effect.gen(function* () {
        const seeds = Array.from({ length: 8 }, (_, n) => group * 8 + n);
        const chains = yield* Effect.forEach(seeds, (seed) => chainOfWorkers(seed));
        const merged = chains.filter((chain) => chain.merged.length > 0);
        assert.deepStrictEqual(merged, []);
        const open = yield* chainOfWorkers(group, false);
        assert.isAbove(open.merged.length, 0, open.about);
      }),
  );

  // Regression for #521
  it.effect("#521 does not count a worker as ordered when its launch quotes only a no", () =>
    play((world) =>
      Effect.gen(function* () {
        const refusal = "Don't merge the menu before I have seen it.";
        const inOwnersTurn = ThreadId.make("worker-in-owners-turn");
        yield* world.says("owner", harbor, "turn-1", refusal, pm(1));
        yield* world.messages(inOwnersTurn, "Prices", pm(1, 1));
        yield* world.endTurn;
        yield* ownWork(world, false);
        for (const [n, name] of ["after-a-worker", "after-the-server"].entries()) {
          const worker = ThreadId.make(name);
          const from = n === 0 ? { senderThreadId: checkout } : {};
          const by = n === 0 ? "bot" : "report";
          yield* world.says(by, harbor, `turn-4-${n}`, "The list is ready.", pm(4, n), from);
          const text = `The owner wrote: "${refusal}"`;
          yield* world.messages(worker, "Menu", pm(4, n) + 1000, false, { text });
          yield* world.endTurn;
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql`SELECT by_owner FROM nuko_open_work WHERE thread_id = ${worker}`;
          assert.deepStrictEqual(rows, [{ by_owner: 0 }], name);
        }
      }),
    ),
  );

  // Regression for #521
  it.effect.each([
    { isLinked: false, isRefused: true },
    { isLinked: true, isRefused: true },
    { isLinked: false, isRefused: false },
    { isLinked: true, isRefused: false },
  ])(
    "#521 finds a no behind another worker when a second Bot passed the order on (%j)",
    ({ isLinked, isRefused }) =>
      play((world) =>
        Effect.gen(function* () {
          const refusal = "Don't merge the checkout changes before Friday.";
          const checkoutOrder = "The checkout page needs a second look.";
          const third = ThreadId.make("worker-third");
          const starts = (worker: ThreadId, atMs: number, job: HandedJob) =>
            isLinked
              ? world.messagesLinked(worker, "Work", atMs, "assignment", job)
              : world.messages(worker, "Work", atMs, false, job);
          const told = isRefused ? refusal : "The harbor looks nice today.";
          yield* world.says("owner", wharf, "wharf-1", told, pm(1));
          yield* world.says("owner", quay, "quay-1", checkoutOrder, pm(1, 1));
          yield* world.says("owner", harbor, "turn-1", ORDER, pm(1, 2));
          yield* world.endTurn;
          for (const [n, worker] of [checkout, menu].entries()) {
            yield* world.says("report", harbor, `turn-2-${n}`, "The build passed.", pm(2, n));
            yield* starts(worker, pm(2, n) + 1000, { text: HANDED });
            yield* world.endTurn;
            yield* world.says("report", quay, `quay-3-${n}`, "The build passed.", pm(3, n));
            const text = `The owner wrote: "${checkoutOrder}"`;
            yield* world.sendsToAnothersWorker(worker, pm(3, n) + 1000, isLinked, { text });
            yield* world.endTurn;
          }
          yield* world.says("report", wharf, "wharf-4", "Still running.", pm(4));
          const text = "The owner would like to see it first.";
          yield* world.sendsToAnothersWorker(checkout, pm(4) + 1000, isLinked, { text }, wharf);
          yield* world.endTurn;
          yield* world.says("bot", harbor, "turn-5", "The list is ready.", pm(5), {
            senderThreadId: menu,
          });
          yield* starts(third, pm(5) + 1000, { text: "Go on with it." });
          yield* world.endTurn;
          for (const [worker, order] of [
            [menu, checkoutOrder],
            [third, ORDER],
          ] as const) {
            const read: Reading = (words) => ({
              means: words === refusal ? "holds" : words === order ? "orders" : "nothing",
            });
            const checked = yield* world.answerAll(worker, read, undefined, isLinked, pm(6));
            assert.strictEqual(checked.listedTexts.includes(refusal), isRefused, worker);
            assert.strictEqual(verdict(checked), isRefused ? "waits: withheld" : MERGES, worker);
          }
        }),
      ),
  );

  // Regression for #521
  it.effect("#521 does not connect two jobs through an instruction quoted beside both orders", () =>
    play((world) =>
      Effect.gen(function* () {
        const instruction = "Run the tests before you show me anything.";
        const otherOrder = "The checkout page needs a second look.";
        for (const [n, words] of [instruction, otherOrder, ORDER].entries()) {
          yield* world.says("owner", harbor, `turn-1-${n}`, words, pm(1, n));
          yield* world.endTurn;
        }
        for (const [n, worker, order] of [
          [0, checkout, otherOrder],
          [1, menu, ORDER],
        ] as const) {
          yield* world.says("report", harbor, `turn-4-${n}`, "The build passed.", pm(4, n));
          const text = `The owner wrote: "${order}" and "${instruction}"`;
          yield* world.messages(worker, "Work", pm(4, n) + 1000, false, { text });
          yield* world.endTurn;
        }
        const sql = yield* SqlClient.SqlClient;
        yield* writesFromAfar(sql, checkout);
        assert.strictEqual(verdict(yield* world.check(menu, undefined, orders)), MERGES);
        const read: Reading = (text) => ({ means: text === otherOrder ? "orders" : "nothing" });
        assert.strictEqual(verdict(yield* world.check(checkout, undefined, read)), ASKS);
      }),
    ),
  );

  // Regression for #521
  it.effect(
    "#521 lets a second worker's check place an older no with the first one's old job",
    () =>
      play((world) =>
        Effect.gen(function* () {
          const refusal = "Don't merge the docs before I have seen them.";
          const second = ThreadId.make("worker-second");
          yield* world.says("owner", harbor, "turn-1", refusal, pm(1));
          yield* world.endTurn;
          yield* ownWork(world);
          yield* world.says("owner", harbor, "turn-2", ORDER, pm(3, 30));
          yield* world.endTurn;
          yield* world.says("report", harbor, "turn-4", "The build passed.", pm(4));
          yield* world.messages(checkout, "Menu", pm(4, 1), false, { text: HANDED });
          yield* world.endTurn;
          yield* world.says("bot", harbor, "turn-5", "The list is ready.", pm(5), {
            senderThreadId: checkout,
          });
          yield* world.messages(second, "Second", pm(5, 1), false, { text: HANDED });
          yield* world.endTurn;
          const read: Reading = (text) =>
            text === refusal ? { means: "otherJob", job: checkout } : orders(text);
          assert.include(yield* listed(world, second), refusal);
          assert.strictEqual(verdict(yield* world.check(second, undefined, read)), MERGES);
        }),
      ),
  );
});
