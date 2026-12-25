import * as SlowClock from "../../../testkit/slowClock.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { type InstaboxBox, type InstaboxClientShape, InstaboxError } from "./instabox.ts";
import {
  BOT_DECIDES_MS,
  type BoxLifetime,
  type BoxLifetimeDeps,
  type BoxThreadState,
  makeBoxLifetime,
} from "./lifetime.ts";
import { readLifetime, pullRequestsOf, updateLifetime } from "./lifetimeStore.ts";
import {
  boxClosing,
  isManagedBox,
  managedBoxes,
  nukoBoxForward,
  setSavedThreadLookup,
} from "./registry.ts";
import { boxStore, insertBox, isDeletedBox, readBox, updateBox } from "./store.ts";
import { upperBoundCostUsd } from "./lifetimeRules.ts";
import { ensureUsageTables } from "./usage.ts";
import { observeLedger } from "./watcher.ts";

const owner = EnvironmentId.make("owner-env");
const HOUR = 3_600_000;
const CLEAN_GIT = "@@REPO /data/home/work/row-1/repo\n@@DONE\n";
const DIRTY_GIT =
  "@@REPO /data/home/work/row-1/repo\nS /data/home/work/row-1/repo:  M a.ts\n@@DONE\n";

const box = (overrides: Partial<InstaboxBox> = {}): InstaboxBox => ({
  id: "m_box1",
  name: "nuko-box-1",
  state: "running",
  vcpus: 4,
  metadata: { "managed-by": "nuko", "owner-env": owner, "nuko-request": "row-1" },
  createdAt: null,
  ...overrides,
});

/** A box thread on one fake box: what reads show, what git says, what instabox holds. */
const world = () => {
  const state = {
    running: true,
    settled: false,
    updatedAt: "2026-12-09T18:00:00.000Z",
    git: CLEAN_GIT,
    readFails: false,
    pullRequests: [] as Array<{ url: string; state: string | null }>,
    listFails: false,
    ghFails: false,
    onArchive: () => {},
    ghStates: {} as Record<string, string>,
    answer: "pending" as "pending" | "delete" | "keep" | "closed",
    boxes: [box()] as Array<InstaboxBox>,
    /** Boxes whose link the owner removed: reads there fail. */
    unlinked: new Set<string>(),
    /** Threads on the box besides the box thread. */
    otherThreads: [] as Array<{ -readonly [K in keyof BoxThreadState]: BoxThreadState[K] }>,
    /** Side chats on the box, which the box's own thread list over ssh includes. */
    sideChats: [] as Array<{ threadId: string; updatedAt: string; busy: boolean }>,
    /** Runs when the delete closes the box to clients. */
    onClose: () => {},
    onGitCheck: () => {},
    wakesFail: false,
    items: [{ text: "hello" }] as Array<{
      text: string;
      type?: string;
      itemId?: string;
      status?: string;
      textTruncated?: boolean;
    }>,
    closeFails: false,
    openFails: false,
    closed: false,
    /** Threads `t3_thread_list` calls busy (a background command) that the projection shows idle. */
    backgroundThreads: [] as Array<string>,
  };
  const calls: Array<string> = [];
  const archives: Array<{ name: string; files: Record<string, string> }> = [];
  const cards: Array<{ key: string; question: string }> = [];
  const wakes: Array<{ key: string; text: string }> = [];
  /** Cards taken off the owner's list because their box went. */
  const closedCards: Array<string> = [];

  const instabox: InstaboxClientShape = {
    create: () => Effect.die("unused"),
    get: (id) => Effect.sync(() => state.boxes.find((entry) => entry.id === id) ?? null),
    list: (meta) =>
      Effect.sync(() => {
        calls.push("list");
        return state.boxes.filter((entry) =>
          Object.entries(meta).every(([key, value]) => entry.metadata[key] === value),
        );
      }),
    resize: () => Effect.die("unused"),
    publishPort: () => Effect.die("unused"),
    ssh: (id, command) =>
      Effect.sync(() => {
        if (command.includes("node -")) {
          calls.push(`threads ${id}`);
          const threads = [
            {
              threadId: "box-thread",
              updatedAt: state.updatedAt,
              busy: state.running,
              open: !state.settled,
            },
            ...state.otherThreads,
            ...state.sideChats.map((chat) => ({ ...chat, open: false })),
          ];
          const lines = threads.map((thread) =>
            [
              "@@THREAD",
              thread.threadId,
              thread.updatedAt,
              thread.busy ? 1 : 0,
              thread.open ? 1 : 0,
            ].join("\t"),
          );
          return { exitCode: 0, stdout: [...lines, "@@THREADSDONE", ""].join("\n") };
        }
        if (command.includes("stop nginx")) {
          calls.push(`close ${id}`);
          state.onClose();
          if (state.closeFails) return { exitCode: 0, stdout: "" };
          if (id === "m_box1") state.closed = true;
          return { exitCode: 0, stdout: "@@CLOSED\n" };
        }
        if (command.includes("start nginx")) {
          calls.push(`open ${id}`);
          if (state.openFails) return { exitCode: 1, stdout: "" };
          if (id === "m_box1") state.closed = false;
          return { exitCode: 0, stdout: "@@OPENED\n" };
        }
        calls.push(`ssh ${id}`);
        if (command.includes("@@DONE")) state.onGitCheck();
        return { exitCode: 0, stdout: command.includes("@@DONE") ? state.git : "" };
      }).pipe(Effect.map((result) => ({ stderr: "", ...result }))),
    remove: (id) =>
      Effect.sync(() => {
        calls.push(`rm ${id}`);
        state.boxes = state.boxes.filter((entry) => entry.id !== id);
      }),
  };

  const readResult = (): OrchestratorMcpThreadReadResult =>
    ({
      thread: {
        status: state.running ? "running" : "idle",
        activeRunId: state.running ? "run-1" : null,
        settled: state.settled,
        settledAt: state.settled ? "2026-12-09T18:05:00.000Z" : null,
        updatedAt: state.updatedAt,
        worktreePath: null,
        link: "t3-thread://box-thread",
      },
      recentRuns: [{ completedAt: state.running ? null : "2026-12-09T18:04:00.000Z" }],
      items: state.items,
      nextPosition: null,
      hasMore: false,
    }) as unknown as OrchestratorMcpThreadReadResult;

  const deps = (sql: BoxLifetimeDeps["sql"]): BoxLifetimeDeps => ({
    sql,
    instabox,
    ownerEnvironmentId: owner,
    readThread: (environmentId) =>
      Effect.suspend(() => {
        calls.push("read");
        return state.readFails ||
          (state.closed && environmentId === "box-env") ||
          state.unlinked.has(environmentId)
          ? Effect.fail({ message: "answered HTTP 502" })
          : Effect.succeed(readResult());
      }),
    listPullRequests: () =>
      Effect.suspend(() =>
        state.listFails
          ? Effect.fail({ message: "answered HTTP 502" })
          : Effect.succeed(state.pullRequests),
      ),
    gh: (args) =>
      Effect.suspend(() => {
        calls.push(`gh ${args[2]}`);
        return state.ghFails
          ? Effect.fail({ message: "gh failed" })
          : Effect.succeed(JSON.stringify({ state: state.ghStates[args[2]!] ?? "OPEN" }));
      }),
    unlink: (environmentId) =>
      Effect.sync(() => {
        calls.push(`unlink ${environmentId}`);
        state.unlinked.add(environmentId);
      }),
    isLinked: (environmentId) => Effect.sync(() => !state.unlinked.has(environmentId)),
    listThreads: () =>
      Effect.sync(() => [
        { threadId: "box-thread", updatedAt: state.updatedAt, busy: state.running },
        ...state.otherThreads,
        ...state.backgroundThreads.map((threadId) => ({
          threadId,
          updatedAt: "2026-12-09T18:00:00.000Z",
          busy: true,
        })),
      ]),
    writeArchive: (name, files) =>
      Effect.sync(() => {
        state.onArchive();
        archives.push({ name, files: { ...files } });
        return `/base/boxes/archive/${name}`;
      }),
    localThreadSettled: (threadId) => Effect.succeed(threadId === "settled-parent"),
    raiseNeedsOwner: (input) =>
      Effect.sync(() => {
        cards.push({ key: input.key, question: input.question });
        return "card-1";
      }),
    needsOwnerAnswer: () => Effect.sync(() => state.answer),
    closeNeedsOwner: (input) => Effect.sync(() => void closedCards.push(input.questionId)),
    wake: (input) =>
      Effect.sync(() => {
        if (!state.wakesFail) wakes.push(input);
        return !state.wakesFail;
      }),
    fork: (effect) => effect,
  });
  return { state, calls, archives, cards, wakes, closedCards, deps };
};

const setup = Effect.fn(function* (
  options: {
    readonly parent?: string;
    readonly expiresAt?: string;
    /** A child of a thread on the parent box `parent-env`, linked there and not here. */
    readonly nested?: boolean;
  } = {},
) {
  const sql = yield* boxStore;
  const w = world();
  yield* insertBox(sql, {
    id: "row-1",
    box_name: "nuko-box-1",
    size: 4,
    owner_environment: owner,
    caller_thread_id: "caller-thread",
    parent_thread_id: options.parent ?? null,
    depth: options.parent === undefined ? 1 : 2,
    expires_at: options.expiresAt ?? "2099-01-01T00:00:00.000Z",
    created_at: "1970-01-01T00:00:00.000Z",
    ...(options.nested === true ? { kind: "nested", parent_environment_id: "parent-env" } : {}),
  });
  yield* updateBox(sql, "row-1", {
    state: "ready",
    box_id: "m_box1",
    environment_id: "box-env",
    ...(options.nested === true ? {} : { box_url: "https://box.example" }),
    thread_id: "box-thread",
  });
  if (options.nested !== true) managedBoxes.set("box-env", "https://box.example");
  const lifetime = makeBoxLifetime(w.deps(sql));
  yield* lifetime.init;
  return { sql, lifetime, ...w };
});

const reads = (calls: ReadonlyArray<string>) => calls.filter((call) => call === "read").length;

/** The hour a kept box's Bot has passes with its work still there: the next look asks Alex. */
const botHourPasses = (lifetime: Pick<BoxLifetime, "watchTick">) =>
  SlowClock.adjust(BOT_DECIDES_MS).pipe(Effect.andThen(lifetime.watchTick()));

it.effect("reads a box thread every minute while its turn runs and never while idle", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.pullRequests = [{ url: "https://github.com/o/r/pull/7", state: "open" }];
    yield* lifetime.watchTick();
    assert.equal(reads(calls), 1);
    assert.deepEqual(
      (yield* pullRequestsOf(sql, "row-1")).map((pr) => pr.url),
      ["https://github.com/o/r/pull/7"],
    );
    state.running = false;
    yield* lifetime.watchTick(); // sees the turn end
    yield* lifetime.watchTick(); // one tail read, for a settle at turn end
    assert.equal(reads(calls), 3);
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal(reads(calls), 3);
    const life = yield* readLifetime(sql, "row-1");
    assert.equal(life.watching, 0);
    assert.equal(life.turn_ended_at, "2026-12-09T18:04:00.000Z");
    // The open pull request keeps the box.
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deletes a settled top-level box: archive, unlink, rm by id, row deleted with cost", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, archives, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    yield* SlowClock.adjust(2 * HOUR);
    yield* lifetime.watchTick(); // the turn ended
    yield* lifetime.watchTick(); // the tail read, then the rules
    expect(calls).toContain("unlink box-env");
    expect(calls).toContain("rm m_box1");
    assert.isAbove(
      calls.indexOf("rm m_box1"),
      calls.indexOf("unlink box-env"),
      "unlinks before it removes",
    );
    assert.equal(archives[0]?.name, "nuko-box-1");
    expect(Object.keys(archives[0]!.files).toSorted()).toEqual([
      "box.json",
      "git.txt",
      "pull-requests.json",
      "thread.json",
    ]);
    const row = yield* readBox(sql, "row-1");
    assert.equal(row?.state, "deleted");
    const life = yield* readLifetime(sql, "row-1");
    assert.equal(life.delete_reason, "settled");
    assert.equal(life.archive_path, "/base/boxes/archive/nuko-box-1");
    assert.isAbove(life.final_cost_usd ?? 0, 0);
    assert.isFalse(isManagedBox("box-env"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deletes a box whose turn ended once every linked pull request merged on GitHub", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    const url = "https://github.com/o/r/pull/529";
    state.pullRequests = [{ url, state: null }];
    yield* lifetime.watchTick();
    state.running = false;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready", "unread state is not merged");
    const readsBefore = reads(calls);
    state.ghStates[url] = "MERGED";
    yield* lifetime.prTick();
    expect(calls).toContain(`gh ${url}`);
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "merged");
    // Only the delete's own re-read, archive and last look touched the box.
    assert.equal(reads(calls) - readsBefore, 3);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("stops a delete when the thread changed since the read the decision came from", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    state.settled = true;
    state.updatedAt = "2026-12-09T19:00:00.000Z";
    const outcome = yield* lifetime.deleteBox((yield* readBox(sql, "row-1"))!, "settled");
    assert.equal(outcome, "changed");
    expect(calls).not.toContain("rm m_box1");
    // The next look, with nothing new, goes through.
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("never deletes a box whose turn runs, whatever the reason", () =>
  Effect.gen(function* () {
    const { lifetime, calls, sql } = yield* setup();
    // The ledger says idle and unchanged, but the box thread runs a turn now.
    yield* updateLifetime(sql, "row-1", {
      watching: 0,
      thread_updated_at: "2026-12-09T18:00:00.000Z",
    });
    const outcome = yield* lifetime.deleteBox((yield* readBox(sql, "row-1"))!, "expired");
    assert.equal(outcome, "changed");
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readLifetime(sql, "row-1")).watching, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("waits for a pull request list that could be read before the merge rule", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.pullRequests = [{ url: "https://github.com/o/r/pull/1", state: "merged" }];
    yield* lifetime.watchTick();
    state.running = false;
    // The box thread linked a second, open pull request, but the list fails now.
    state.listFails = true;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    state.listFails = false;
    state.pullRequests.push({ url: "https://github.com/o/r/pull/2", state: "open" });
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* pullRequestsOf(sql, "row-1")).length, 2);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("GitHub's merged answer wins over the box's cached open state", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    const url = "https://github.com/o/r/pull/9";
    state.pullRequests = [{ url, state: "open" }];
    yield* lifetime.watchTick();
    state.running = false;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    state.ghStates[url] = "MERGED";
    yield* lifetime.prTick();
    expect(calls).toContain("rm m_box1");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "merged");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box being deleted takes no new work from forwarded tools", () =>
  Effect.gen(function* () {
    yield* setup();
    const send = Effect.succeed({ ok: true });
    boxClosing.start("box-env");
    const refused = yield* Effect.flip(
      nukoBoxForward("box-env", "t3_thread_send", { threadId: "box-thread" }, send),
    );
    assert.include(refused.message, "being deleted");
    // Reads still go through.
    yield* nukoBoxForward("box-env", "t3_thread_read", {}, send);
    boxClosing.end("box-env");
    yield* nukoBoxForward("box-env", "t3_thread_send", {}, send);
    assert.equal(boxClosing.inFlight("box-env"), 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a call built before the box started closing is refused when it runs", () =>
  Effect.gen(function* () {
    yield* setup();
    const pending = nukoBoxForward("box-env", "t3_thread_send", {}, Effect.succeed("sent"));
    boxClosing.start("box-env");
    // Forgotten as a managed box, as a delete does before it unlinks: still closed to new work.
    managedBoxes.delete("box-env");
    const refused = yield* Effect.flip(pending);
    assert.include(refused.message, "being deleted");
    boxClosing.end("box-env");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a delete stops when a call on its way to the box does not finish", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    yield* updateLifetime(sql, "row-1", {
      watching: 0,
      thread_updated_at: "2026-12-09T18:00:00.000Z",
    });
    const stuck = yield* Effect.forkChild(
      nukoBoxForward("box-env", "t3_thread_send", {}, Effect.never),
    );
    yield* Effect.yieldNow;
    const deleting = yield* Effect.forkChild(
      lifetime.deleteBox((yield* readBox(sql, "row-1"))!, "settled"),
    );
    yield* SlowClock.adjust(61_000);
    assert.equal(yield* Fiber.join(deleting), "retry");
    expect(calls).not.toContain("rm m_box1");
    // The box takes work again once the delete stopped.
    yield* nukoBoxForward("box-env", "t3_thread_send", {}, Effect.void);
    yield* Fiber.interrupt(stuck);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the parent-gone fallback is skipped while a delete runs, and runs after it", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    yield* updateLifetime(sql, "row-1", {
      watching: 0,
      thread_updated_at: "2026-12-09T18:00:00.000Z",
    });
    const stuck = yield* Effect.forkChild(
      nukoBoxForward("box-env", "t3_thread_send", {}, Effect.never),
    );
    yield* Effect.yieldNow;
    const deleting = yield* Effect.forkChild(
      lifetime.deleteBox((yield* readBox(sql, "row-1"))!, "settled"),
    );
    yield* Effect.yieldNow;
    let ran = 0;
    yield* lifetime.exclusive(Effect.sync(() => void (ran += 1)));
    assert.equal(ran, 0);
    yield* SlowClock.adjust(61_000);
    yield* Fiber.join(deleting);
    yield* lifetime.exclusive(Effect.sync(() => void (ran += 1)));
    assert.equal(ran, 1);
    yield* Fiber.interrupt(stuck);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a child's pull request that GitHub says reopened keeps its box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup({ parent: "live-parent" });
    const url = "https://github.com/o/r/pull/5";
    state.pullRequests = [{ url, state: "closed" }];
    state.running = false;
    yield* TestClock.setTime(Date.parse("2026-12-09T18:05:00.000Z"));
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    // Reopened: the box's list still says closed, GitHub says open.
    state.ghStates[url] = "OPEN";
    yield* SlowClock.adjust(3 * HOUR);
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* pullRequestsOf(sql, "row-1"))[0]?.state, "open");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an unlink that fails before it removes the link leaves no checkpoint", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, deps, sql } = yield* setup();
    const failing = makeBoxLifetime({
      ...deps(sql),
      unlink: () => Effect.fail({ message: "link store unreadable" }),
    });
    state.running = false;
    state.settled = true;
    yield* failing.watchTick();
    yield* failing.watchTick();
    expect(calls).not.toContain("rm m_box1");
    const life = yield* readLifetime(sql, "row-1");
    assert.isNull(life.delete_reason, "no checkpoint while the box can still be reached");
    assert.isTrue(isManagedBox("box-env"));
    // Unlink works again: the whole guarded sequence runs, and the box goes.
    yield* lifetime.watchTick();
    expect(calls).toContain("rm m_box1");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a child's pull request that reopens during the archive keeps its box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls } = yield* setup({ parent: "live-parent" });
    const url = "https://github.com/o/r/pull/6";
    state.pullRequests = [{ url, state: "closed" }];
    state.ghStates[url] = "CLOSED";
    state.running = false;
    yield* TestClock.setTime(Date.parse("2026-12-09T18:05:00.000Z"));
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    state.onArchive = () => {
      state.ghStates[url] = "OPEN";
    };
    yield* SlowClock.adjust(3 * HOUR);
    yield* lifetime.watchTick();
    assert.equal(calls.filter((call) => call.startsWith("ssh")).length, 1, "it got to the archive");
    expect(calls).not.toContain("rm m_box1");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failing gh keeps an idle box asleep for ten minutes", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls } = yield* setup({ parent: "live-parent" });
    state.pullRequests = [{ url: "https://github.com/o/r/pull/7", state: "closed" }];
    state.running = false;
    yield* TestClock.setTime(Date.parse("2026-12-09T18:05:00.000Z"));
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    state.ghFails = true;
    yield* SlowClock.adjust(3 * HOUR);
    const readsBefore = reads(calls);
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal(reads(calls), readsBefore, "no box read while GitHub fails");
    assert.equal(calls.filter((call) => call.startsWith("gh")).length, 1, "and gh waits too");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the sweep leaves an expired box that waits on Alex's answer", () =>
  Effect.gen(function* () {
    const { lifetime, calls, sql } = yield* setup({ expiresAt: "1970-01-01T01:00:00.000Z" });
    yield* TestClock.setTime(2 * HOUR);
    yield* updateLifetime(sql, "row-1", {
      watching: 0,
      held_reason: "1 uncommitted or untracked file(s)",
      held_question_id: "card-1",
    });
    yield* lifetime.prTick();
    yield* lifetime.prTick();
    expect(calls).not.toContain("rm m_box1");
    expect(calls.filter((call) => call.startsWith("ssh"))).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "keeps a box with uncommitted work, tells its Bot, asks Alex an hour later, acts on his answer",
  () =>
    Effect.gen(function* () {
      const { lifetime, state, calls, cards, wakes, sql } = yield* setup();
      state.running = false;
      state.settled = true;
      state.git = DIRTY_GIT;
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      expect(calls).not.toContain("rm m_box1");
      assert.equal(cards.length, 0, "its Bot decides first");
      assert.equal(wakes[0]?.key, "nuko-box:row-1:held");
      assert.include(wakes[0]!.text, "1 uncommitted or untracked file(s)");
      const sshBefore = calls.filter((call) => call.startsWith("ssh")).length;
      yield* lifetime.watchTick();
      assert.equal(
        calls.filter((call) => call.startsWith("ssh")).length,
        sshBefore,
        "a held box is not woken again within ten minutes",
      );
      yield* botHourPasses(lifetime);
      yield* lifetime.watchTick();
      assert.equal(cards.length, 1, "one card, however often it looks");
      assert.include(cards[0]!.question, "1 uncommitted or untracked file(s)");
      assert.equal((yield* readLifetime(sql, "row-1")).held_question_id, "card-1");
      state.answer = "delete";
      yield* lifetime.watchTick();
      assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
      assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "owner");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("raises the card again later when it could not be stored at first", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, wakes, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    assert.equal(cards.length, 1);
    // As if the Bot chat had refused that first card.
    yield* updateLifetime(sql, "row-1", { held_question_id: null });
    yield* SlowClock.adjust("10 minutes");
    yield* lifetime.watchTick();
    assert.equal(cards.length, 2);
    assert.equal(wakes.length, 1, "the caller hears once");
    assert.equal((yield* readLifetime(sql, "row-1")).held_question_id, "card-1");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box Alex keeps is never deleted by the rules", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    state.answer = "keep";
    state.git = CLEAN_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.prTick();
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readLifetime(sql, "row-1")).kept_by_owner, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deletes a child box when its parent settles, and not on its own settle", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql } = yield* setup({ parent: "live-parent" });
    state.running = false;
    state.settled = true;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    yield* sql`UPDATE nuko_boxes SET parent_thread_id = 'settled-parent' WHERE id = 'row-1'`;
    yield* lifetime.onParentSettled("settled-parent");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "parent-settled");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deletes a child box two hours after its run ended with no open pull request", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql } = yield* setup({ parent: "live-parent" });
    state.running = false;
    yield* TestClock.setTime(Date.parse("2026-12-09T18:05:00.000Z"));
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* SlowClock.adjust(HOUR);
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    yield* SlowClock.adjust(HOUR);
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "child-finished");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

/** A nested box as the reader leaves it: its thread known, its task ended at 18:04 on the parent box. */
const nestedTaskEnded = (sql: BoxLifetimeDeps["sql"]) =>
  updateLifetime(sql, "row-1", {
    watching: 0,
    tail_read: 0,
    turn_ended_at: "2026-12-09T18:04:00.000Z",
  });

it.effect("deletes a nested box two hours after its task ended, through the guarded delete", () =>
  Effect.gen(function* () {
    // Its parent thread is on the parent box: a thread of that id here says nothing about it.
    const { lifetime, state, calls, archives, sql } = yield* setup({
      parent: "settled-parent",
      nested: true,
    });
    state.running = false;
    yield* nestedTaskEnded(sql);
    yield* TestClock.setTime(Date.parse("2026-12-09T19:05:00.000Z"));
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    assert.equal(reads(calls), 0, "an idle nested box is not read before the rules say so");
    yield* SlowClock.adjust(HOUR);
    yield* lifetime.watchTick(); // the delete's re-read records the thread as it is now
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    const life = yield* readLifetime(sql, "row-1");
    assert.equal(life.delete_reason, "child-finished");
    assert.equal(life.archive_path, "/base/boxes/archive/nuko-box-1");
    expect(calls).toContain("ssh m_box1"); // the git check
    expect(calls).toContain("close m_box1");
    assert.isAbove(calls.indexOf("rm m_box1"), calls.indexOf("unlink box-env"));
    assert.equal(archives.length, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps a nested box whose task ended when deleting it would lose work", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, archives, wakes, sql } = yield* setup({
      parent: "t-on-parent-box",
      nested: true,
    });
    state.running = false;
    state.git = DIRTY_GIT;
    yield* nestedTaskEnded(sql);
    yield* TestClock.setTime(Date.parse("2026-12-09T20:05:00.000Z"));
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    assert.isNotNull((yield* readLifetime(sql, "row-1")).held_reason);
    assert.equal(wakes[0]?.key, "nuko-box:row-1:held");
    expect(calls).not.toContain("unlink box-env");
    expect(calls).not.toContain("rm m_box1");
    assert.equal(archives.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box's clock starts only from its parent box's ledger, never from a read", () =>
  Effect.gen(function* () {
    // An older Nuko made its lifetime row as watching, and its thread looks idle.
    const { lifetime, state, calls, sql } = yield* setup({ parent: "t-on-a", nested: true });
    state.running = false;
    yield* TestClock.setTime(Date.parse("2026-12-09T18:10:00.000Z"));
    yield* lifetime.watchTick();
    const life = yield* readLifetime(sql, "row-1");
    assert.equal(life.watching, 0);
    assert.isNull(life.turn_ended_at);
    yield* SlowClock.adjust(3 * HOUR);
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    assert.equal(reads(calls), 0, "no read through the parent box");
    // The task ended, but the thread runs again: the delete's read stops the clock, no watch.
    yield* nestedTaskEnded(sql);
    state.running = true;
    yield* lifetime.watchTick();
    const stopped = yield* readLifetime(sql, "row-1");
    assert.equal(stopped.watching, 0);
    assert.isNull(stopped.turn_ended_at);
    const after = reads(calls);
    yield* SlowClock.adjust(10 * 60_000);
    yield* lifetime.watchTick();
    assert.equal(reads(calls), after);
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box whose parent box cannot answer is asked again after an hour", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup({ parent: "t-on-a", nested: true });
    state.running = false;
    state.readFails = true;
    yield* nestedTaskEnded(sql);
    yield* TestClock.setTime(Date.parse("2026-12-09T20:05:00.000Z"));
    yield* lifetime.watchTick();
    assert.equal(reads(calls), 1);
    for (let minute = 0; minute < 30; minute++) {
      yield* SlowClock.adjust(60_000);
      yield* lifetime.watchTick();
    }
    assert.equal(reads(calls), 1, "no read, so no wake of the parent box, every minute");
    yield* SlowClock.adjust(HOUR);
    yield* lifetime.watchTick();
    assert.equal(reads(calls), 2);
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a settle forwarded from the owner at once", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql } = yield* setup();
    state.running = false;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    state.settled = true;
    yield* lifetime.noteForwarded(
      "box-env",
      "t3_thread_organize",
      { threadId: "box-thread", action: "settle" },
      { sequence: 1 },
    );
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a message forwarded to an idle box thread starts watching it again", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql } = yield* setup();
    state.running = false;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal((yield* readLifetime(sql, "row-1")).watching, 0);
    yield* lifetime.noteForwarded("box-env", "t3_thread_send", { threadId: "box-thread" }, {});
    assert.equal((yield* readLifetime(sql, "row-1")).watching, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("marks a box gone when a read fails and instabox no longer has it", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.readFails = true;
    state.boxes = [];
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "gone");
    expect(calls).toContain("unlink box-env");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sweeps expired boxes and this server's boxes with no ledger row, nothing else", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup({
      expiresAt: "1970-01-01T01:00:00.000Z",
    });
    yield* TestClock.setTime(2 * HOUR);
    state.running = false;
    yield* updateLifetime(sql, "row-1", { watching: 0, turn_ended_at: "1970-01-01T00:30:00.000Z" });
    state.boxes.push(
      box({
        id: "m_orphan",
        name: "orphan",
        createdAt: "1970-01-01T00:00:00.000Z",
        metadata: { "managed-by": "nuko", "owner-env": owner },
      }),
      box({
        id: "m_unknown_age",
        name: "being-made",
        metadata: { "managed-by": "nuko", "owner-env": owner },
      }),
      box({
        id: "m_other",
        name: "other-device",
        metadata: { "managed-by": "nuko", "owner-env": "x" },
      }),
      box({ id: "m_film", name: "church-film-gpu", metadata: { role: "church-film-gpu" } }),
    );
    yield* lifetime.prTick(); // first look at the thread
    yield* lifetime.prTick(); // unchanged since: delete
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "expired");
    expect(calls).toContain("rm m_box1");
    expect(calls).toContain("rm m_orphan");
    expect(calls).not.toContain("rm m_unknown_age");
    expect(calls).not.toContain("rm m_other");
    expect(calls).not.toContain("rm m_film");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "an orphan box kept for its work is deleted once it is saved and nothing runs there",
  () =>
    Effect.gen(function* () {
      const { lifetime, state, calls, cards } = yield* setup();
      yield* TestClock.setTime(2 * HOUR);
      state.running = false;
      state.git = DIRTY_GIT;
      state.boxes.push(
        box({
          id: "m_orphan",
          name: "orphan",
          createdAt: "1970-01-01T00:00:00.000Z",
          metadata: { "managed-by": "nuko", "owner-env": owner },
        }),
      );
      yield* lifetime.prTick();
      expect(calls).not.toContain("rm m_orphan");
      // Saved, but a thread a paired client started there still runs.
      state.git = CLEAN_GIT;
      state.sideChats = [
        { threadId: "side-chat", updatedAt: "1970-01-01T02:00:00.000Z", busy: true },
      ];
      yield* SlowClock.adjust("30 minutes");
      yield* lifetime.prTick();
      expect(calls).not.toContain("rm m_orphan");
      state.sideChats = [];
      yield* SlowClock.adjust("30 minutes");
      yield* lifetime.prTick();
      expect(calls).toContain("rm m_orphan");
      expect(cards.filter((card) => card.key === "nuko-box-orphan/m_orphan")).toHaveLength(1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a checkpointed delete whose link is gone checks the box again before removing it", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    yield* lifetime.watchTick();
    // The removal failed after the unlink; the box restarted and a paired client works there.
    yield* updateLifetime(sql, "row-1", {
      delete_reason: "settled",
      archive_path: "/base/boxes/archive/nuko-box-1",
    });
    state.unlinked.add("box-env");
    state.sideChats = [
      { threadId: "side-chat", updatedAt: "2026-12-09T18:10:00.000Z", busy: true },
    ];
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    assert.include((yield* readLifetime(sql, "row-1")).last_error ?? "", "still running");
    state.sideChats = [];
    yield* SlowClock.adjust("30 minutes");
    yield* lifetime.watchTick();
    expect(calls).toContain("rm m_box1");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a file saved after the delete's git check, before the box closed, keeps the box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, wakes } = yield* setup();
    state.running = false;
    state.settled = true;
    // A terminal already open there saves a file while the delete closes the box.
    state.onClose = () => {
      state.git = DIRTY_GIT;
    };
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    expect(calls).toContain("open m_box1");
    assert.equal(wakes[0]?.key, "nuko-box:row-1:held", "held, its Bot told at once");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

/** The lifetime with `instabox rm` failing while `fails` says so. */
const withFailingRemove = (
  w: { deps: (sql: BoxLifetimeDeps["sql"]) => BoxLifetimeDeps },
  sql: BoxLifetimeDeps["sql"],
  fails: (id: string) => boolean,
) =>
  makeBoxLifetime({
    ...w.deps(sql),
    instabox: {
      ...w.deps(sql).instabox,
      // Each try asks again, as a real `instabox rm` would.
      remove: (id) =>
        Effect.suspend(() =>
          fails(id)
            ? Effect.fail(new InstaboxError({ op: "rm", message: `rm ${id} failed` }))
            : w.deps(sql).instabox.remove(id),
        ),
    },
  });

it.effect("an orphan box whose removal fails opens again and is not reported deleted", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, calls, sql } = world;
    const lifetime = withFailingRemove(world, sql, (id) => id === "m_orphan");
    yield* TestClock.setTime(2 * HOUR);
    state.running = false;
    state.boxes.push(
      box({
        id: "m_orphan",
        name: "orphan",
        createdAt: "1970-01-01T00:00:00.000Z",
        metadata: { "managed-by": "nuko", "owner-env": owner },
      }),
    );
    yield* lifetime.prTick();
    expect(calls).toContain("close m_orphan");
    expect(calls).toContain("open m_orphan");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("Alex's Delete goes on after a failed removal, whatever the box holds by then", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, sql } = world;
    let fail = true;
    const lifetime = withFailingRemove(world, sql, () => fail);
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    state.answer = "delete";
    // The removal fails after the unlink: the box stays, past its checkpoint.
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    // An already-modified file edited again: git is not asked again for his Delete.
    state.git = `${DIRTY_GIT}S /data/home/work/row-1/repo: ?? b.ts\n`;
    fail = false;
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "owner");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an automatic delete checks git again before it tries a failed removal again", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, calls, wakes, sql } = world;
    let attempts = 0;
    // The first removal fails, and meanwhile a file is saved there.
    const lifetime = withFailingRemove(world, sql, () => {
      attempts++;
      if (attempts > 1) return false;
      state.git = DIRTY_GIT;
      return true;
    });
    state.running = false;
    state.settled = true;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal(attempts, 1, "one try per pass");
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    assert.equal(wakes.filter((wake) => wake.key === "nuko-box:row-1:held").length, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("Alex's Delete on a box an automatic delete had unlinked finishes the removal", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, sql } = yield* setup();
    state.running = false;
    yield* lifetime.watchTick();
    yield* updateLifetime(sql, "row-1", {
      delete_reason: "settled",
      archive_path: "/base/boxes/archive/nuko-box-1",
    });
    state.unlinked.add("box-env");
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    assert.equal(cards.length, 1);
    state.answer = "delete";
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "owner");
    assert.equal(cards.length, 1, "not held again");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("new work on a box past its checkpoint opens it again and holds it, told once", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, wakes, cards, sql } = yield* setup();
    state.running = false;
    yield* lifetime.watchTick();
    yield* updateLifetime(sql, "row-1", {
      delete_reason: "settled",
      archive_path: "/base/boxes/archive/nuko-box-1",
    });
    state.unlinked.add("box-env");
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    expect(calls.filter((call) => call === "open m_box1")).toHaveLength(1);
    yield* SlowClock.adjust("30 minutes");
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    expect(wakes.filter((wake) => wake.key === "nuko-box:row-1:held")).toHaveLength(1);
    assert.equal(cards.length, 0, "its Bot decides first");
    yield* botHourPasses(lifetime);
    expect(calls).not.toContain("rm m_box1");
    assert.equal(cards.length, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("asks instabox nothing on a server that never made a box", () =>
  Effect.gen(function* () {
    const sql = yield* boxStore;
    const w = world();
    const lifetime = makeBoxLifetime(w.deps(sql));
    yield* lifetime.init;
    yield* lifetime.prTick();
    expect(w.calls).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("resumes a delete whose instabox rm failed, without a second archive", () =>
  Effect.gen(function* () {
    const { lifetime, state, archives, calls, deps, sql } = yield* setup();
    let fail = true;
    const flaky = makeBoxLifetime({
      ...deps(sql),
      instabox: {
        ...deps(sql).instabox,
        remove: (id) =>
          fail
            ? Effect.fail(new InstaboxError({ op: "rm", message: `rm ${id} failed` }))
            : deps(sql).instabox.remove(id),
      },
    });
    state.running = false;
    state.settled = true;
    yield* flaky.watchTick();
    yield* flaky.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    assert.equal(archives.length, 1);
    fail = false;
    yield* flaky.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal(archives.length, 1);
    expect(calls).not.toContain("open m_box1");
    void lifetime;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a delete whose unlink removed the link and then crashed removes the box after a restart",
  () =>
    Effect.gen(function* () {
      const { state, calls, deps, sql } = yield* setup();
      const crashing = makeBoxLifetime({
        ...deps(sql),
        // The link row is gone, then the server stops before the delete records anything more.
        unlink: () =>
          Effect.sync(() => {
            state.unlinked.add("box-env");
          }).pipe(Effect.andThen(Effect.die("server stopped"))),
      });
      state.running = false;
      state.settled = true;
      yield* crashing.watchTick();
      yield* crashing.watchTick();
      expect(calls).not.toContain("rm m_box1");
      // A new server run: nothing can read the box any more, and its delete finishes by id.
      const restarted = makeBoxLifetime(deps(sql));
      yield* restarted.watchTick();
      expect(calls).toContain("rm m_box1");
      assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
      assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "settled");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a delete whose unlink removed the link and then failed still removes the box", () =>
  Effect.gen(function* () {
    const { state, calls, deps, sql } = yield* setup();
    const failing = makeBoxLifetime({
      ...deps(sql),
      unlink: () =>
        Effect.sync(() => {
          state.unlinked.add("box-env");
        }).pipe(Effect.andThen(Effect.fail({ message: "could not remove the link's secret" }))),
    });
    state.running = false;
    state.settled = true;
    yield* failing.watchTick();
    yield* failing.watchTick();
    yield* failing.watchTick();
    expect(calls).toContain("rm m_box1");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a second thread that starts a turn on the box during the delete keeps the box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.onArchive = () => {
      if (state.otherThreads.length === 0)
        state.otherThreads.push({
          threadId: "second-thread",
          updatedAt: "2026-12-09T18:10:00.000Z",
          busy: true,
          open: true,
        });
    };
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    // The second thread ended and settled: the next look deletes the box.
    Object.assign(state.otherThreads[0]!, { busy: false, open: false });
    yield* SlowClock.adjust("30 minutes");
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box another open thread shares stays, with no card, until that thread settles", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, cards, wakes, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    state.otherThreads.push({
      threadId: "second-thread",
      updatedAt: "2026-12-09T18:00:00.000Z",
      busy: false,
      open: true,
    });
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    const looks = reads(calls);
    yield* lifetime.watchTick();
    assert.equal(reads(calls), looks, "not looked at again at once, so an idle box can pause");
    yield* botHourPasses(lifetime);
    yield* botHourPasses(lifetime);
    assert.deepEqual([cards, wakes], [[], []]);
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");

    state.git = CLEAN_GIT;
    state.otherThreads[0]!.open = false;
    yield* lifetime.noteForwarded(
      "box-env",
      "t3_thread_organize",
      { threadId: "second-thread", action: "settle" },
      { sequence: 1 },
    );
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "settled");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a second thread opened during the git check raises no wake for unsaved work", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, wakes, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    state.onGitCheck = () => {
      if (state.otherThreads.length === 0)
        state.otherThreads.push({
          threadId: "second-thread",
          updatedAt: "2026-12-09T18:10:00.000Z",
          busy: false,
          open: true,
        });
    };
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal(state.otherThreads.length, 1);
    assert.deepEqual([cards, wakes], [[], []]);
    assert.isNull((yield* readLifetime(sql, "row-1")).held_reason);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box kept for its work raises no card once another thread opens on it", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, wakes, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal(wakes.length, 1);
    state.otherThreads.push({
      threadId: "second-thread",
      updatedAt: "2026-12-09T18:10:00.000Z",
      busy: false,
      open: true,
    });
    yield* botHourPasses(lifetime);
    yield* botHourPasses(lifetime);
    assert.equal(cards.length, 0);
    assert.isNull((yield* readLifetime(sql, "row-1")).held_reason);
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a child box its parent's delete removed is not removed again in the same pass", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    yield* insertBox(sql, {
      id: "row-2",
      box_name: "nuko-box-2",
      size: 4,
      owner_environment: owner,
      caller_thread_id: "box-thread",
      parent_thread_id: "box-thread",
      depth: 2,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "1970-01-01T00:00:01.000Z",
    });
    yield* updateBox(sql, "row-2", {
      state: "ready",
      box_id: "m_child",
      environment_id: "child-env",
      box_url: "https://child.example",
      thread_id: "child-thread",
    });
    managedBoxes.set("child-env", "https://child.example");
    state.boxes.push(box({ id: "m_child", name: "nuko-box-2" }));
    state.running = false;
    state.settled = true;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    const child = yield* readBox(sql, "row-2");
    assert.equal(child?.state, "deleted");
    assert.equal(calls.filter((call) => call === "rm m_child").length, 1);
    assert.equal(calls.filter((call) => call === "unlink child-env").length, 1);
    assert.equal((yield* readLifetime(sql, "row-2")).delete_reason, "parent-settled");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box the watcher first saw already removed is priced as running all along", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql } = yield* setup();
    yield* ensureUsageTables(sql);
    yield* TestClock.setTime(HOUR);
    state.boxes = [];
    // The usage look finds the box gone before any look recorded it.
    yield* observeLedger(sql, lifetimeInstabox(state));
    state.readFails = true;
    yield* lifetime.watchTick();
    const row = (yield* readBox(sql, "row-1"))!;
    assert.equal(row.state, "deleted");
    const cost = (yield* readLifetime(sql, "row-1")).final_cost_usd;
    assert.closeTo(cost ?? 0, upperBoundCostUsd(row, HOUR), 0.0001);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

/** `instabox get` over the fake world's boxes. */
const lifetimeInstabox = (state: { boxes: ReadonlyArray<InstaboxBox> }) => ({
  get: (id: string) => Effect.sync(() => state.boxes.find((entry) => entry.id === id) ?? null),
});

it.effect(
  "a checkpoint left before the unlink is decided again from the rules as they are now",
  () =>
    Effect.gen(function* () {
      const { lifetime, state, calls, sql } = yield* setup({ parent: "live-parent" });
      state.running = false;
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      // The owner stopped after the checkpoint and before the unlink; the parent is not settled now.
      yield* updateLifetime(sql, "row-1", {
        delete_reason: "parent-settled",
        archive_path: "/base/boxes/archive/nuko-box-1",
      });
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      expect(calls).not.toContain("rm m_box1");
      assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
      assert.isNull((yield* readLifetime(sql, "row-1")).delete_reason);
      expect(calls).toContain("open m_box1");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a side chat that starts a turn on the box during the delete keeps the box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.onArchive = () => {
      if (state.sideChats.length === 0)
        state.sideChats.push({
          threadId: "side-chat",
          updatedAt: "2026-12-09T18:10:00.000Z",
          busy: true,
        });
    };
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    // The side chat's turn ended: the next look deletes the box.
    state.sideChats[0]!.busy = false;
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a turn a directly paired client starts just before the box closes keeps the box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    // After the last look over the link, before the box closes to clients.
    state.onClose = () => {
      if (state.sideChats.length === 0)
        state.sideChats.push({
          threadId: "side-chat",
          updatedAt: "2026-12-09T18:10:00.000Z",
          busy: true,
        });
    };
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    expect(calls).toContain("open m_box1");
    assert.isAbove(calls.lastIndexOf("threads m_box1"), calls.indexOf("close m_box1"));
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a thread whose background command still runs keeps the box", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.otherThreads.push({
      threadId: "second-thread",
      updatedAt: "2026-12-09T18:00:00.000Z",
      busy: false,
      open: false,
    });
    state.backgroundThreads.push("second-thread");
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    expect(calls).not.toContain("rm m_box1");
    state.backgroundThreads = [];
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a resumed removal waits until the box is closed to clients again", () =>
  Effect.gen(function* () {
    const { state, calls, deps, sql } = yield* setup();
    let fail = true;
    const flaky = makeBoxLifetime({
      ...deps(sql),
      instabox: {
        ...deps(sql).instabox,
        remove: (id) =>
          fail
            ? Effect.fail(new InstaboxError({ op: "rm", message: `rm ${id} failed` }))
            : deps(sql).instabox.remove(id),
      },
    });
    state.running = false;
    state.settled = true;
    yield* flaky.watchTick();
    yield* flaky.watchTick();
    // The box restarted meanwhile and cannot be closed now: no removal until it is.
    fail = false;
    state.closeFails = true;
    yield* flaky.watchTick();
    expect(calls).not.toContain("rm m_box1");
    state.closeFails = false;
    // A box kept is probed again after 30 minutes.
    yield* SlowClock.adjust("30 minutes");
    yield* flaky.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a kept box whose Bot saves or discards the work goes with no card for Alex", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, wakes, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    assert.equal(wakes.filter((wake) => wake.key === "nuko-box:row-1:held").length, 1);
    // Its Bot discards the stray edit; the next look ten minutes on finds nothing to lose.
    state.git = CLEAN_GIT;
    yield* SlowClock.adjust("10 minutes");
    yield* lifetime.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal(cards.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a settle its Bot forwards looks at a kept box at once", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    state.git = CLEAN_GIT;
    yield* lifetime.checkNow("box-env", "box-thread");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    assert.equal(cards.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { answer: "closed", outcome: "dismissed" },
  { answer: "keep", outcome: "kept" },
] as const)(
  "a kept box's card Alex $outcome never comes back, nor its cleanup, after a restart",
  ({ answer }) =>
    Effect.gen(function* () {
      const { lifetime, state, calls, cards, deps, sql } = yield* setup();
      state.running = false;
      state.settled = true;
      state.git = DIRTY_GIT;
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      yield* botHourPasses(lifetime);
      assert.equal(cards.length, 1);
      state.answer = answer;
      yield* lifetime.watchTick();
      assert.equal((yield* readLifetime(sql, "row-1")).kept_by_owner, 1);
      const callsBefore = calls.length;
      // A restart, then every way a cleanup starts: the rules, GitHub's pass, the sweep past its
      // expiry, and its Bot settling the thread again.
      const restarted = makeBoxLifetime(deps(sql));
      yield* restarted.init;
      yield* sql`UPDATE nuko_boxes SET expires_at = '1970-01-01T00:00:00.000Z' WHERE id = 'row-1'`;
      for (let pass = 0; pass < 3; pass++) {
        yield* SlowClock.adjust(BOT_DECIDES_MS);
        yield* restarted.watchTick();
        yield* restarted.prTick();
        yield* restarted.checkNow("box-env", "box-thread");
      }
      assert.equal(cards.length, 1, "no second card");
      const after = calls.slice(callsBefore);
      expect(after.filter((call) => call.startsWith("ssh") || call.startsWith("close"))).toEqual(
        [],
      );
      expect(after).not.toContain("rm m_box1");
      assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an orphan box's card Alex dismissed never comes back, a restart included", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, cards, deps, sql } = yield* setup();
    yield* TestClock.setTime(2 * HOUR);
    state.running = false;
    state.git = DIRTY_GIT;
    state.boxes.push(
      box({
        id: "m_orphan",
        name: "orphan",
        createdAt: "1970-01-01T00:00:00.000Z",
        metadata: { "managed-by": "nuko", "owner-env": owner },
      }),
    );
    yield* lifetime.prTick();
    const orphanCards = () => cards.filter((card) => card.key === "nuko-box-orphan/m_orphan");
    assert.equal(orphanCards().length, 1);
    state.answer = "closed";
    const restarted = makeBoxLifetime(deps(sql));
    yield* restarted.init;
    for (let pass = 0; pass < 3; pass++) {
      yield* SlowClock.adjust("10 minutes");
      yield* restarted.prTick();
    }
    assert.equal(orphanCards().length, 1, "one card for the box's life");
    expect(calls).not.toContain("rm m_orphan");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box that goes while its card is open takes the card off Alex's list", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, closedCards, sql } = yield* setup();
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    assert.equal(cards.length, 1);
    // Its Bot deleted the box by hand.
    state.boxes = [];
    yield* lifetime.prTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    expect(closedCards).toEqual(["card-1"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an expired box kept for its work reaches Alex after its Bot's hour, once", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, wakes } = yield* setup({
      expiresAt: "1970-01-01T01:00:00.000Z",
    });
    yield* TestClock.setTime(2 * HOUR);
    state.running = false;
    state.git = DIRTY_GIT;
    yield* lifetime.prTick(); // first look at the thread
    yield* lifetime.prTick(); // the expiry delete finds the work and holds the box
    assert.equal(wakes.filter((wake) => wake.key === "nuko-box:row-1:held").length, 1);
    for (let pass = 0; pass < 8; pass++) {
      yield* SlowClock.adjust("10 minutes");
      yield* lifetime.prTick();
    }
    assert.equal(cards.length, 1);
    assert.equal(wakes.filter((wake) => wake.key === "nuko-box:row-1:held").length, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a settle its Bot forwards while Alex's card waits deletes the saved box and its card",
  () =>
    Effect.gen(function* () {
      const { lifetime, state, closedCards, sql } = yield* setup();
      state.running = false;
      state.settled = true;
      state.git = DIRTY_GIT;
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      yield* botHourPasses(lifetime);
      state.git = CLEAN_GIT;
      yield* lifetime.checkNow("box-env", "box-thread");
      assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
      expect(closedCards).toEqual(["card-1"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an orphan box deleted by hand takes its card off Alex's list", () =>
  Effect.gen(function* () {
    const { lifetime, state, cards, closedCards } = yield* setup();
    yield* TestClock.setTime(2 * HOUR);
    state.running = false;
    state.git = DIRTY_GIT;
    state.boxes.push(
      box({
        id: "m_orphan",
        name: "orphan",
        createdAt: "1970-01-01T00:00:00.000Z",
        metadata: { "managed-by": "nuko", "owner-env": owner },
      }),
    );
    yield* lifetime.prTick();
    assert.equal(cards.filter((card) => card.key === "nuko-box-orphan/m_orphan").length, 1);
    state.boxes = state.boxes.filter((entry) => entry.id !== "m_orphan");
    yield* lifetime.prTick();
    yield* lifetime.prTick();
    expect(closedCards).toEqual(["card-1"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a delete its Bot's settle started finishes after a failed removal, card closed", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, closedCards, sql } = world;
    let fail = false;
    const lifetime = withFailingRemove(world, sql, () => fail);
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    // Its Bot saves the work and settles; the removal fails once, past the unlink.
    state.git = CLEAN_GIT;
    fail = true;
    yield* lifetime.checkNow("box-env", "box-thread");
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    // A restart before the next pass: the finishing delete is in the ledger, not in memory.
    fail = false;
    const restarted = withFailingRemove(world, sql, () => fail);
    yield* restarted.init;
    yield* restarted.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    expect(closedCards).toEqual(["card-1"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an orphan box whose only change is a harness edit goes with no card", () =>
  Effect.gen(function* () {
    const { lifetime, state, calls, cards, archives } = yield* setup();
    yield* TestClock.setTime(2 * HOUR);
    state.running = false;
    state.git =
      "@@REPO /data/home/work/row-1/repo\nS /data/home/work/row-1/repo:  M .claude/settings.json\n@@DONE\n";
    state.boxes.push(
      box({
        id: "m_orphan",
        name: "orphan",
        createdAt: "1970-01-01T00:00:00.000Z",
        metadata: { "managed-by": "nuko", "owner-env": owner },
      }),
    );
    yield* lifetime.prTick();
    expect(calls).toContain("rm m_orphan");
    assert.equal(cards.length, 0);
    assert.include(archives[0]!.files["git.txt"]!, ".claude/settings.json");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a kept box whose finishing delete finds new work stays open until Alex answers", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, calls, sql } = world;
    let fail = false;
    const lifetime = withFailingRemove(world, sql, () => fail);
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* botHourPasses(lifetime);
    state.git = CLEAN_GIT;
    fail = true;
    yield* lifetime.checkNow("box-env", "box-thread"); // removal fails past the unlink
    // Someone works on the box again before the next try.
    state.git = DIRTY_GIT;
    fail = false;
    yield* SlowClock.adjust("40 minutes");
    yield* lifetime.watchTick(); // the finishing try finds the work and holds the box
    const closes = calls.filter((call) => call === "close m_box1").length;
    for (let pass = 0; pass < 4; pass++) {
      yield* SlowClock.adjust("40 minutes");
      yield* lifetime.watchTick();
    }
    assert.equal(calls.filter((call) => call === "close m_box1").length, closes);
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a server stop during a settle-started removal finishes it after the restart", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, deps, closedCards, sql } = world;
    state.running = false;
    state.settled = true;
    state.git = DIRTY_GIT;
    const removing = yield* Deferred.make<void>();
    // The removal never answers: the server stops while it is on its way.
    const stopping = makeBoxLifetime({
      ...deps(sql),
      instabox: {
        ...deps(sql).instabox,
        remove: () => Deferred.succeed(removing, undefined).pipe(Effect.andThen(Effect.never)),
      },
    });
    yield* stopping.init;
    yield* stopping.watchTick();
    yield* stopping.watchTick();
    yield* botHourPasses(stopping);
    state.git = CLEAN_GIT;
    const settle = yield* Effect.forkChild(stopping.checkNow("box-env", "box-thread"));
    yield* Deferred.await(removing);
    yield* Fiber.interrupt(settle);
    // After the restart, with the card still open, the next pass finishes the removal.
    const restarted = makeBoxLifetime(deps(sql));
    yield* restarted.init;
    yield* restarted.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    expect(closedCards).toEqual(["card-1"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const serverStopsAt = Effect.fn(function* <E>(
  pass: Effect.Effect<unknown, E>,
  reached: Deferred.Deferred<void>,
) {
  const fiber = yield* Effect.forkChild(pass);
  yield* Deferred.await(reached);
  yield* Fiber.interrupt(fiber);
});
const neverAnswers = (reached: Deferred.Deferred<void>) =>
  Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));

const cardOpenThenWorkSaved = Effect.fn(function* (
  world: Effect.Success<ReturnType<typeof setup>>,
  lifetime: BoxLifetime,
) {
  world.state.running = false;
  world.state.settled = true;
  world.state.git = DIRTY_GIT;
  yield* lifetime.watchTick();
  yield* lifetime.watchTick();
  yield* botHourPasses(lifetime);
  assert.equal(world.cards.length, 1);
  world.state.git = CLEAN_GIT;
});

const furtherPassesChangeNothing = Effect.fn(function* (
  world: Effect.Success<ReturnType<typeof setup>>,
  lifetime: BoxLifetime,
) {
  const seen = Effect.gen(function* () {
    return {
      row: yield* readBox(world.sql, "row-1"),
      life: { ...(yield* readLifetime(world.sql, "row-1")), last_pr_check_at: null },
      onBox: world.calls.filter((call) => call !== "list"),
      closedCards: [...world.closedCards],
      wakes: world.wakes.length,
      cards: world.cards.length,
    };
  });
  const before = yield* seen;
  yield* lifetime.prTick();
  yield* lifetime.watchTick();
  expect(yield* seen).toEqual(before);
});

it.effect.each(["checkpoint", "close"] as const)(
  "a settle-started delete the server stopped right after its %s finishes after the restart",
  (point) =>
    Effect.gen(function* () {
      const world = yield* setup();
      const { state, deps, closedCards, sql } = world;
      const reached = yield* Deferred.make<void>();
      const base = deps(sql);
      const stopping = makeBoxLifetime({
        ...base,
        ...(point === "checkpoint" ? { unlink: () => neverAnswers(reached) } : {}),
        instabox: {
          ...base.instabox,
          ssh: (id, command) =>
            point === "close" && state.closed && command.includes("node -")
              ? neverAnswers(reached)
              : base.instabox.ssh(id, command),
        },
      });
      yield* cardOpenThenWorkSaved(world, stopping);
      yield* serverStopsAt(stopping.checkNow("box-env", "box-thread"), reached);
      assert.isTrue(state.closed);
      const restarted = makeBoxLifetime(deps(sql));
      yield* restarted.watchTick();
      assert.isFalse(state.closed, "open again, so its thread can be read");
      state.readFails = true;
      yield* restarted.watchTick();
      state.readFails = false;
      yield* restarted.watchTick();
      assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
      expect(closedCards).toEqual(["card-1"]);
      yield* furtherPassesChangeNothing(world, restarted);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box the server closed for a delete and never deleted is opened and deleted", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, deps, sql } = world;
    const reached = yield* Deferred.make<void>();
    const base = deps(sql);
    const stopping = makeBoxLifetime({
      ...base,
      instabox: {
        ...base.instabox,
        ssh: (id, command) =>
          state.closed ? neverAnswers(reached) : base.instabox.ssh(id, command),
      },
    });
    state.running = false;
    state.settled = true;
    yield* stopping.watchTick();
    yield* serverStopsAt(stopping.watchTick(), reached);
    state.openFails = true;
    const restarted = makeBoxLifetime(deps(sql));
    yield* restarted.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "ready");
    state.openFails = false;
    yield* restarted.watchTick();
    yield* restarted.watchTick();
    assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
    yield* furtherPassesChangeNothing(world, restarted);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box Alex keeps while its stopped delete waits for the restart is opened", () =>
  Effect.gen(function* () {
    const world = yield* setup();
    const { state, calls, deps, sql } = world;
    const reached = yield* Deferred.make<void>();
    const stopping = makeBoxLifetime({ ...deps(sql), unlink: () => neverAnswers(reached) });
    yield* cardOpenThenWorkSaved(world, stopping);
    yield* serverStopsAt(stopping.checkNow("box-env", "box-thread"), reached);
    state.answer = "keep";
    const restarted = makeBoxLifetime(deps(sql));
    yield* restarted.watchTick();
    yield* restarted.watchTick();
    assert.isFalse(state.closed);
    expect(calls).not.toContain("rm m_box1");
    assert.equal((yield* readLifetime(sql, "row-1")).kept_by_owner, 1);
    yield* furtherPassesChangeNothing(world, restarted);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["before", "after"] as const)(
  "a server that stops right %s closing a deleted box's card leaves no open card",
  (moment) =>
    Effect.gen(function* () {
      const world = yield* setup();
      const { state, deps, closedCards, sql } = world;
      const reached = yield* Deferred.make<void>();
      const base = deps(sql);
      const close: BoxLifetimeDeps["closeNeedsOwner"] = (input) =>
        base
          .closeNeedsOwner(input)
          .pipe(Effect.andThen(Effect.sync(() => (state.answer = "closed"))));
      const stopping = makeBoxLifetime({
        ...base,
        closeNeedsOwner: (input) =>
          (moment === "after" ? close(input) : Effect.void).pipe(
            Effect.andThen(neverAnswers(reached)),
          ),
      });
      yield* cardOpenThenWorkSaved(world, stopping);
      yield* serverStopsAt(stopping.checkNow("box-env", "box-thread"), reached);
      expect(state.boxes).toEqual([]);
      const restarted = makeBoxLifetime({ ...base, closeNeedsOwner: close });
      yield* restarted.prTick();
      assert.equal(state.answer, "closed");
      expect(new Set(closedCards)).toEqual(new Set(["card-1"]));
      assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
      yield* furtherPassesChangeNothing(world, restarted);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["pending", "keep"] as const)(
  "a held box that could not be opened is opened by a later pass, with Alex's answer %s",
  (answer) =>
    Effect.gen(function* () {
      const world = yield* setup();
      const { state, calls, cards, deps, sql } = world;
      let failing = true;
      const lifetime = withFailingRemove(world, sql, () => failing);
      yield* cardOpenThenWorkSaved(world, lifetime);
      yield* lifetime.checkNow("box-env", "box-thread");
      failing = false;
      state.git = DIRTY_GIT;
      state.openFails = true;
      yield* lifetime.watchTick();
      assert.isTrue(state.closed);
      state.answer = answer;
      const restarted = makeBoxLifetime(deps(sql));
      yield* restarted.watchTick();
      state.openFails = false;
      const closes = calls.filter((call) => call === "close m_box1").length;
      yield* restarted.watchTick();
      yield* restarted.watchTick();
      assert.isFalse(state.closed);
      assert.equal(calls.filter((call) => call === "close m_box1").length, closes);
      expect(calls).not.toContain("rm m_box1");
      const life = yield* readLifetime(sql, "row-1");
      assert.isNotNull(life.held_reason);
      assert.equal(life.kept_by_owner, answer === "keep" ? 1 : 0);
      assert.equal(cards.length, 1);
      yield* furtherPassesChangeNothing(world, restarted);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reading the thread of a deleted box names the saved copy with its final answer", () =>
  Effect.gen(function* () {
    const { lifetime, state, sql, archives } = yield* setup();
    const url = "https://github.com/o/r/pull/529";
    state.pullRequests = [{ url, state: null }];
    yield* lifetime.watchTick();
    state.running = false;
    state.ghStates[url] = "MERGED";
    yield* lifetime.watchTick();
    yield* lifetime.watchTick();
    yield* lifetime.prTick();
    assert.equal((yield* readLifetime(sql, "row-1")).delete_reason, "merged");
    assert.include(archives[0]?.files["thread.json"] ?? "", "hello");
    setSavedThreadLookup(lifetime.savedThread);
    yield* Effect.addFinalizer(() => Effect.sync(() => setSavedThreadLookup(undefined)));
    const notLinked = "This environment is not linked to box-env.";
    const read = (threadId: string) =>
      nukoBoxForward(
        "box-env",
        "t3_thread_read",
        { threadId },
        Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: notLinked })),
      ).pipe(Effect.flip);
    const told = yield* read("box-thread");
    assert.isTrue(yield* isDeletedBox(sql, "box-env"));
    assert.include(told.message, "/base/boxes/archive/nuko-box-1/thread.json");
    assert.equal((yield* read("another-thread")).message, notLinked);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["unread", "still being written when read", "cut off when read", "read"] as const)(
  "a deleted box's caller gets the final answer in a wake only when no Bot read it: %s",
  (answer) =>
    Effect.gen(function* () {
      const { lifetime, state, wakes, sql } = yield* setup();
      const read = () =>
        lifetime.noteForwarded(
          "box-env",
          "t3_thread_read",
          { threadId: "box-thread" },
          { items: state.items, hasMore: false },
        );
      const message = { type: "assistant_message", status: "completed" };
      state.items = [{ ...message, itemId: "item-1", text: "Still on it." }];
      yield* lifetime.watchTick();
      yield* read();
      state.items.push({ ...message, itemId: "item-2", status: "running", text: "Merged" });
      if (answer === "still being written when read") yield* read();
      state.items[1] = { ...message, itemId: "item-2", text: "Merged and live." };
      if (answer === "cut off when read") state.items[1]!.textTruncated = true;
      if (answer === "read" || answer === "cut off when read") yield* read();
      state.running = false;
      state.settled = true;
      state.wakesFail = true;
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      assert.equal((yield* readBox(sql, "row-1"))?.state, "deleted");
      state.wakesFail = false;
      yield* lifetime.watchTick();
      yield* lifetime.watchTick();
      assert.lengthOf(wakes, answer === "read" ? 0 : 1);
      if (answer === "read") return;
      assert.include(wakes[0]!.text, "Merged and live.");
      assert.include(wakes[0]!.text, "/base/boxes/archive/nuko-box-1/thread.json");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
