import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { bot, completeFixtureMilestone } from "../bots/BotService.testkit.ts";
import { makeBotWakeBatch } from "./botWakeBatch.ts";

const remoteEnv = EnvironmentId.make("env:remote");
const localEnv = EnvironmentId.make("env:here");

const linkedWorker = (name: string) => ({
  environmentId: remoteEnv,
  threadId: ThreadId.make(`linked:${name}`),
});

const wakeLinkedEnd = (
  bots: BotService["Service"],
  botThreadId: ThreadId,
  name: string,
  runId: string,
  outcome: "completed" | "failed" = "completed",
) => {
  const target = linkedWorker(name);
  return bots.wakeLinkedWorker({
    botThreadId,
    target,
    key: `linked:${name}:${runId}`,
    text: `<${name}:${runId}>`,
    notification: { source: { kind: "system" }, outcome, summary: `${name} ${outcome}` },
    ends: [target],
    worker: {
      ...target,
      phase: "end",
      ended: { runId: RunId.make(runId), startedAt: null, completedAt: null },
    },
  });
};

it.effect(
  "lone local worker end flushes immediately even when idle historical workers exist",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("thread:lone-local-bot", { botConfig: bot });
    const worker = orchestration.addThread("thread:lone-local-w1", {
      groupedUnderThreadId: leader.id,
      activeRunId: null,
    });
    orchestration.addThread("thread:lone-local-old-1", {
      groupedUnderThreadId: leader.id,
      activeRunId: null,
      pendingBackgroundTasks: [],
    });
    orchestration.addThread("thread:lone-local-old-2", {
      groupedUnderThreadId: leader.id,
      archivedAt: "2026-12-01T00:00:00.000Z",
      activeRunId: RunId.make("run:archived-ignored"),
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const oldLinked = linkedWorker("old-done");
      yield* bots.addWatch(leader.id, { ...oldLinked, reason: "launched" });
      yield* bots.changeLinkedWatch(leader.id, oldLinked, (current) => ({
        ...current,
        endedRunId: RunId.make("run:old-done"),
      }));

      yield* bots.handleMilestone(yield* completeFixtureMilestone("lone-1", worker.id));
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, worker.id);
    }).pipe(provideBots(orchestration, 15_000));
  },
);

it.effect("lone linked worker end flushes immediately without waiting for the 15s window", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:lone-linked-bot", { botConfig: bot });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    yield* bots.addWatch(leader.id, { ...linkedWorker("solo"), reason: "launched" });
    yield* wakeLinkedEnd(bots, leader.id, "solo", "run:solo-1");
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "<solo:run:solo-1>");
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect(
  "multi-worker local and linked bursts keep the 15s window while another worker is still running",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("thread:burst-bot", { botConfig: bot });
    const w1 = orchestration.addThread("thread:burst-w1", {
      groupedUnderThreadId: leader.id,
      activeRunId: null,
    });
    const w2 = orchestration.addThread("thread:burst-w2", {
      groupedUnderThreadId: leader.id,
      pendingBackgroundTasks: [{ taskId: "bg-1", kind: "subagent" }],
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      yield* bots.handleMilestone(yield* completeFixtureMilestone("burst-1", w1.id));
      assert.lengthOf(orchestration.sent, 0);

      yield* TestClock.adjust("3 seconds");
      w2.pendingBackgroundTasks = [];
      yield* bots.handleMilestone(yield* completeFixtureMilestone("burst-2", w2.id));
      assert.lengthOf(orchestration.sent, 0);

      yield* TestClock.adjust("12 seconds");
      yield* bots.flushWakeBatches();
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "2 updates arrived together");
      assert.include(orchestration.sent[0]!.text, w1.id);
      assert.include(orchestration.sent[0]!.text, w2.id);

      yield* bots.addWatch(leader.id, { ...linkedWorker("l1"), reason: "launched" });
      yield* bots.addWatch(leader.id, { ...linkedWorker("l2"), reason: "launched" });
      yield* bots.addWatch(leader.id, { ...linkedWorker("l3"), reason: "launched" });
      yield* wakeLinkedEnd(bots, leader.id, "l1", "run:l1");
      assert.lengthOf(orchestration.sent, 1);
      yield* TestClock.adjust("4 seconds");
      yield* wakeLinkedEnd(bots, leader.id, "l2", "run:l2");
      assert.lengthOf(orchestration.sent, 1);
      yield* TestClock.adjust("11 seconds");
      yield* bots.flushWakeBatches();
      assert.lengthOf(orchestration.sent, 2);
      assert.include(orchestration.sent[1]!.text, "2 updates arrived together");

      yield* TestClock.adjust("30 seconds");
      yield* wakeLinkedEnd(bots, leader.id, "l3", "run:l3");
      assert.lengthOf(orchestration.sent, 3);
      assert.include(orchestration.sent[2]!.text, "<l3:run:l3>");
    }).pipe(provideBots(orchestration, 15_000));
  },
);

it.effect(
  "lone worker end immediately supersedes its own pending stall wake without waiting",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("thread:stall-supersede-bot", { botConfig: bot });
    const w1 = linkedWorker("stalled-solo");
    return Effect.gen(function* () {
      const bots = yield* BotService;
      yield* bots.addWatch(leader.id, { ...w1, reason: "launched" });
      yield* bots.wakeLinkedWorker({
        botThreadId: leader.id,
        target: w1,
        key: "stall:stalled-solo",
        text: "Linked worker looks stalled.",
        notification: { source: { kind: "system" }, outcome: "updated", summary: "stalled" },
        ends: [],
        urgent: false,
        supersedable: true,
        subject: w1,
      });
      assert.lengthOf(orchestration.sent, 0);

      yield* TestClock.adjust("2 seconds");
      yield* wakeLinkedEnd(bots, leader.id, "stalled-solo", "run:recover-1");
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "<stalled-solo:run:recover-1>");
      assert.notInclude(orchestration.sent[0]!.text, "looks stalled");
    }).pipe(provideBots(orchestration, 15_000));
  },
);

it.effect("exact wake-batch timer flushes at 15,000 ms without waiting for the 5s poll", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:exact-timer-bot", { botConfig: bot });
  const w1 = orchestration.addThread("thread:exact-w1", {
    groupedUnderThreadId: leader.id,
    activeRunId: null,
  });
  const w2 = orchestration.addThread("thread:exact-w2", {
    groupedUnderThreadId: leader.id,
    activeRunId: RunId.make("run:exact-w2"),
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const delivered = yield* Deferred.make<void>();
    orchestration.onSend.notify = Deferred.succeed(delivered, undefined).pipe(Effect.asVoid);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(bots.runWakeBatchTimer());
        yield* TestClock.adjust("3 seconds");
        yield* bots.handleMilestone(yield* completeFixtureMilestone("exact-1", w1.id));
        yield* TestClock.adjust(0);
        assert.lengthOf(orchestration.sent, 0);

        yield* TestClock.adjust("14999 millis");
        assert.lengthOf(orchestration.sent, 0);

        yield* TestClock.adjust("1 millis");
        yield* Deferred.await(delivered);
        assert.lengthOf(orchestration.sent, 1);
        assert.include(orchestration.sent[0]!.text, w1.id);

        w2.activeRunId = null;
        yield* bots.handleMilestone(yield* completeFixtureMilestone("exact-2", w2.id));
        assert.lengthOf(orchestration.sent, 2);
        assert.include(orchestration.sent[1]!.text, w2.id);
      }),
    );
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect(
  "queued, waiting, or silent sibling with handoffBlocked keeps the 15s batch window",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("thread:queued-sib-bot", { botConfig: bot });
    const w1 = orchestration.addThread("thread:queued-sib-w1", {
      groupedUnderThreadId: leader.id,
      activeRunId: null,
    });
    const w2 = orchestration.addThread("thread:queued-sib-w2", {
      groupedUnderThreadId: leader.id,
      activeRunId: null,
    }) as ReturnType<typeof orchestration.addThread> & { handoffBlocked?: true };
    w2.handoffBlocked = true;
    return Effect.gen(function* () {
      const bots = yield* BotService;
      yield* bots.handleMilestone(yield* completeFixtureMilestone("qsib-1", w1.id));
      assert.lengthOf(orchestration.sent, 0);

      yield* TestClock.adjust("15 seconds");
      yield* bots.flushWakeBatches();
      assert.lengthOf(orchestration.sent, 1);

      delete w2.handoffBlocked;
      yield* bots.handleMilestone(yield* completeFixtureMilestone("qsib-2", w2.id));
      assert.lengthOf(orchestration.sent, 2);
    }).pipe(provideBots(orchestration, 15_000));
  },
);

it.effect(
  "exact timer flushes staggered multi-Bot deadlines immediately and isolates failing Bots",
  () => {
    const orchestration = makeOrchestration();
    const botA = orchestration.addThread("thread:stagger-bot-a", { botConfig: bot });
    const botB = orchestration.addThread("thread:stagger-bot-b", { botConfig: bot });
    const a1 = orchestration.addThread("thread:stagger-a1", { groupedUnderThreadId: botA.id });
    orchestration.addThread("thread:stagger-a2", {
      groupedUnderThreadId: botA.id,
      activeRunId: RunId.make("run:stagger-a2"),
    });
    const b1 = orchestration.addThread("thread:stagger-b1", { groupedUnderThreadId: botB.id });
    orchestration.addThread("thread:stagger-b2", {
      groupedUnderThreadId: botB.id,
      activeRunId: RunId.make("run:stagger-b2"),
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const bothDelivered = yield* Deferred.make<void>();
      let firstDelayed = false;
      orchestration.onSend.notify = Effect.gen(function* () {
        if (!firstDelayed && orchestration.sent.length === 1) {
          firstDelayed = true;
          yield* TestClock.adjust("50 millis");
        }
        if (orchestration.sent.length >= 2) {
          yield* Deferred.succeed(bothDelivered, undefined);
        }
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(bots.runWakeBatchTimer());
          yield* TestClock.adjust(0);

          yield* bots.handleMilestone(yield* completeFixtureMilestone("stag-a1", a1.id));
          yield* TestClock.adjust("20 millis");
          yield* bots.handleMilestone(yield* completeFixtureMilestone("stag-b1", b1.id));
          yield* TestClock.adjust(0);
          assert.lengthOf(orchestration.sent, 0);

          yield* TestClock.adjust("14980 millis");
          yield* Deferred.await(bothDelivered);
          assert.deepStrictEqual(
            orchestration.sent.map((m) => m.threadId),
            [botA.id, botB.id],
          );

          const botBSecond = yield* Deferred.make<void>();
          orchestration.onSend.notify = Effect.suspend(() =>
            orchestration.sent.length >= 3
              ? Deferred.succeed(botBSecond, undefined).pipe(Effect.asVoid)
              : Effect.void,
          );
          yield* bots.handleMilestone(yield* completeFixtureMilestone("stag-a-fail", a1.id));
          yield* TestClock.adjust("3 seconds");
          yield* bots.handleMilestone(yield* completeFixtureMilestone("stag-b-ok", b1.id));
          yield* TestClock.adjust(0);

          orchestration.onSend.failures = 1;
          yield* TestClock.adjust("12 seconds");
          yield* TestClock.adjust(0);
          assert.lengthOf(orchestration.sent, 2);

          yield* TestClock.adjust("3 seconds");
          yield* Deferred.await(botBSecond);
          assert.lengthOf(orchestration.sent, 3);
          assert.strictEqual(orchestration.sent[2]!.threadId, botB.id);
        }),
      );
    }).pipe(provideBots(orchestration, 15_000));
  },
);

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[index]!;
}

interface SyntheticWakeEvent {
  readonly id: number;
  readonly key: string;
  readonly botIndex: number;
  readonly workerName: string;
  readonly kind: "worker_end" | "monitor";
  readonly atMs: number;
  readonly activeSiblings: ReadonlyArray<string>;
}

function buildSynthetic2000WakeReplay(seed = 20261224): ReadonlyArray<SyntheticWakeEvent> {
  const rand = makeRng(seed);
  const events: Array<SyntheticWakeEvent> = [];
  const botCursors = [10_000, 12_300, 14_700, 17_100];
  let nextId = 1;
  let seq = 0;

  while (events.length < 2_000) {
    const botIndex = seq % botCursors.length;
    seq += 1;
    const roll = rand();
    let t = botCursors[botIndex]!;

    if (roll < 0.78 || events.length >= 1_995) {
      const w = `b${botIndex}-lone-${nextId}`;
      events.push({
        id: nextId,
        key: `w:${nextId}`,
        botIndex,
        workerName: w,
        kind: "worker_end",
        atMs: t,
        activeSiblings: [],
      });
      nextId += 1;
      if (rand() < 0.03 && events.length < 2_000) {
        const extraAt = t + Math.floor(3_000 + rand() * 9_000);
        events.push({
          id: nextId,
          key: `w:${nextId}`,
          botIndex,
          workerName: `b${botIndex}-mon-${nextId}`,
          kind: "monitor",
          atMs: extraAt,
          activeSiblings: [],
        });
        nextId += 1;
        t = extraAt;
      }
      botCursors[botIndex] = t + Math.floor(25_000 + rand() * 95_000);
    } else if (roll < 0.91) {
      const remaining = 2_000 - events.length;
      const count = Math.min(remaining, 2 + Math.floor(rand() * 5));
      const names = Array.from({ length: count }, (_, i) => `b${botIndex}-burst-${nextId + i}`);
      let offset = 0;
      for (let i = 0; i < count; i += 1) {
        if (i > 0) offset += Math.floor(400 + rand() * 2_200);
        events.push({
          id: nextId,
          key: `w:${nextId}`,
          botIndex,
          workerName: names[i]!,
          kind: "worker_end",
          atMs: t + offset,
          activeSiblings: names.slice(i + 1),
        });
        nextId += 1;
      }
      botCursors[botIndex] = t + offset + Math.floor(30_000 + rand() * 90_000);
    } else if (roll < 0.97) {
      const remaining = 2_000 - events.length;
      const count = Math.min(remaining, 3 + Math.floor(rand() * 2));
      const names = Array.from({ length: count }, (_, i) => `b${botIndex}-wave-${nextId + i}`);
      let offset = 0;
      for (let i = 0; i < count; i += 1) {
        if (i > 0 && i < count - 1) offset += Math.floor(500 + rand() * 3_500);
        else if (i === count - 1) offset += Math.floor(25_000 + rand() * 45_000);
        events.push({
          id: nextId,
          key: `w:${nextId}`,
          botIndex,
          workerName: names[i]!,
          kind: "worker_end",
          atMs: t + offset,
          activeSiblings: names.slice(i + 1),
        });
        nextId += 1;
      }
      botCursors[botIndex] = t + offset + Math.floor(25_000 + rand() * 60_000);
    } else {
      events.push({
        id: nextId,
        key: `w:${nextId}`,
        botIndex,
        workerName: `b${botIndex}-pr-${nextId}`,
        kind: "monitor",
        atMs: t,
        activeSiblings: [],
      });
      nextId += 1;
      botCursors[botIndex] = t + Math.floor(25_000 + rand() * 70_000);
    }
  }

  return events.toSorted((a, b) => a.atMs - b.atMs || a.id - b.id);
}

function simulateOld15sPlus5sPoll(events: ReadonlyArray<SyntheticWakeEvent>) {
  const BATCH_WINDOW_MS = 15_000;
  const POLL_MS = 5_000;
  const pendingByBot = new Map<number, Array<SyntheticWakeEvent>>();
  const latencies: Array<number> = [];
  let botTurns = 0;
  let deliveredCount = 0;

  const flushDue = (now: number) => {
    for (const [botIndex, list] of pendingByBot) {
      if (list.length === 0) continue;
      if (list[0]!.atMs <= now - BATCH_WINDOW_MS) {
        botTurns += 1;
        for (const ev of list) {
          latencies.push(now - ev.atMs);
          deliveredCount += 1;
        }
        pendingByBot.set(botIndex, []);
      }
    }
  };

  let nextPoll = POLL_MS;
  for (const ev of events) {
    while (nextPoll <= ev.atMs) {
      flushDue(nextPoll);
      nextPoll += POLL_MS;
    }
    const list = pendingByBot.get(ev.botIndex) ?? [];
    list.push(ev);
    pendingByBot.set(ev.botIndex, list);
  }
  const lastAt = events.at(-1)?.atMs ?? 0;
  while (nextPoll <= lastAt + BATCH_WINDOW_MS + POLL_MS) {
    flushDue(nextPoll);
    nextPoll += POLL_MS;
  }

  latencies.sort((a, b) => a - b);
  return {
    botTurns,
    deliveredCount,
    p50: percentile(latencies, 50),
    p90: percentile(latencies, 90),
    p95: percentile(latencies, 95),
  };
}

it.effect(
  "2,000-wake synthetic replay cuts lone-worker median delay to <1s with <=5% Bot turn growth and 0 lost/reordered wakes",
  () => {
    const replay = buildSynthetic2000WakeReplay();
    const baseline = simulateOld15sPlus5sPoll(replay);

    const orchestration = makeOrchestration();
    const botIds = [0, 1, 2, 3].map(
      (i) => orchestration.addThread(`thread:replay-bot-${i}`, { botConfig: bot }).id,
    );
    const botIndexById = new Map(botIds.map((id, index) => [id, index]));

    return Effect.gen(function* () {
      const bots = yield* BotService;
      const sql = yield* SqlClient.SqlClient;
      const wakeBatch = makeBotWakeBatch(sql);

      let now = 0;
      yield* TestClock.setTime(0);

      let sentWatcher:
        | { readonly target: number; readonly done: Deferred.Deferred<void> }
        | undefined;
      orchestration.onSend.notify = Effect.suspend(() => {
        if (sentWatcher !== undefined && orchestration.sent.length >= sentWatcher.target) {
          return Deferred.succeed(sentWatcher.done, undefined).pipe(Effect.asVoid);
        }
        return Effect.void;
      });

      const flushExactDueUpTo = Effect.fnUntraced(function* (targetMs: number) {
        while (true) {
          const rows = yield* sql<{ readonly bot_thread_id: ThreadId; readonly oldest: number }>`
            SELECT bot_thread_id, min(queued_at) AS oldest
            FROM nuko_bot_wakes
            WHERE sent_at IS NULL AND hold_group IS NULL
            GROUP BY bot_thread_id
          `;
          if (rows.length === 0) break;
          let earliest = Number.POSITIVE_INFINITY;
          for (const row of rows) {
            const candidate = row.oldest + 15_000;
            if (candidate < earliest) earliest = candidate;
          }
          if (earliest > targetMs) break;
          const dueCount = rows.filter((row) => row.oldest + 15_000 <= earliest).length;
          const done = yield* Deferred.make<void>();
          sentWatcher = { target: orchestration.sent.length + dueCount, done };
          if (earliest > now) {
            yield* TestClock.adjust(Duration.millis(earliest - now));
            now = earliest;
          } else {
            yield* TestClock.adjust(0);
          }
          yield* Deferred.await(done);
          sentWatcher = undefined;
        }
      });

      const activeLocalByBot = new Map<
        number,
        Map<string, ReturnType<typeof orchestration.addThread>>
      >();

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(bots.runWakeBatchTimer());
          yield* TestClock.adjust(0);

          for (const ev of replay) {
            yield* flushExactDueUpTo(ev.atMs);
            if (ev.atMs > now) {
              yield* TestClock.adjust(Duration.millis(ev.atMs - now));
              now = ev.atMs;
            }

            const botThreadId = botIds[ev.botIndex]!;
            let activeMap = activeLocalByBot.get(ev.botIndex);
            if (activeMap === undefined) {
              activeMap = new Map();
              activeLocalByBot.set(ev.botIndex, activeMap);
            }
            const desiredActive = new Set(ev.activeSiblings);
            for (const [name, thread] of activeMap) {
              if (!desiredActive.has(name)) {
                thread.activeRunId = null;
              }
            }
            for (const sibling of desiredActive) {
              const existing = activeMap.get(sibling);
              if (existing !== undefined) {
                existing.activeRunId = RunId.make(`run:${sibling}`);
              } else {
                const added = orchestration.addThread(`thread:replay:${sibling}`, {
                  groupedUnderThreadId: botThreadId,
                  activeRunId: RunId.make(`run:${sibling}`),
                });
                activeMap.set(sibling, added);
              }
            }

            const workerThreadId = ThreadId.make(`thread:replay:${ev.workerName}`);
            if (ev.kind === "worker_end") {
              const existing = activeMap.get(ev.workerName);
              if (existing !== undefined) existing.activeRunId = null;
              yield* bots.wakeLinkedLaunch({
                botThreadId,
                key: ev.key,
                text: `[wake:${ev.id}]`,
                notification: { source: { kind: "system" }, outcome: "completed", summary: ev.key },
                ends: [],
                worker: {
                  environmentId: localEnv,
                  threadId: workerThreadId,
                  phase: "end",
                },
              });
            } else {
              yield* bots.wakeLinkedLaunch({
                botThreadId,
                key: ev.key,
                text: `[wake:${ev.id}]`,
                notification: { source: { kind: "monitor" }, outcome: "updated", summary: ev.key },
                ends: [],
              });
            }
            yield* TestClock.adjust(0);
          }

          const finalMs = (replay.at(-1)?.atMs ?? 0) + 30_000;
          yield* flushExactDueUpTo(finalMs);
        }),
      );

      const rows = yield* sql<{
        readonly wake_key: string;
        readonly bot_thread_id: ThreadId;
        readonly queued_at: number;
        readonly sent_at: number | null;
      }>`SELECT wake_key, bot_thread_id, queued_at, sent_at FROM nuko_bot_wakes`;
      assert.strictEqual(rows.length, 2_000);
      assert.strictEqual(
        rows.filter((row) => row.sent_at === null).length,
        0,
        "zero unsent wakes remaining",
      );

      const seenIds = new Set<number>();
      const lastIdByBot = new Map<number, number>();
      let reordered = 0;
      for (const message of orchestration.sent) {
        const botIndex = botIndexById.get(message.threadId)!;
        const ids = [...message.text.matchAll(/\[wake:(\d+)\]/gu)].map((m) => Number(m[1]));
        assert.isAbove(ids.length, 0);
        let prev = lastIdByBot.get(botIndex) ?? 0;
        for (const id of ids) {
          assert.isFalse(seenIds.has(id), `duplicate wake ${id}`);
          seenIds.add(id);
          if (id < prev) reordered += 1;
          prev = id;
        }
        lastIdByBot.set(botIndex, prev);
      }
      assert.strictEqual(seenIds.size, 2_000, "all 2,000 wakes delivered exactly once");
      assert.strictEqual(reordered, 0, "zero reordered wakes");
      assert.isTrue(yield* wakeBatch.sentAny([replay[0]!.key, replay.at(-1)!.key]));

      const latenciesByKey = new Map(
        rows.map((row) => [row.wake_key, row.sent_at! - row.queued_at]),
      );
      const allLatencies = replay.map((ev) => latenciesByKey.get(ev.key)!).sort((a, b) => a - b);
      const loneLatencies = replay
        .filter((ev) => ev.kind === "worker_end" && ev.activeSiblings.length === 0)
        .map((ev) => latenciesByKey.get(ev.key)!)
        .sort((a, b) => a - b);

      const smartP50 = percentile(allLatencies, 50);
      const smartP95 = percentile(allLatencies, 95);
      const loneP50 = percentile(loneLatencies, 50);
      const smartBotTurns = orchestration.sent.length;
      const turnGrowthPct = ((smartBotTurns - baseline.botTurns) / baseline.botTurns) * 100;

      assert.isAbove(baseline.p50, 15_000);
      assert.isBelow(smartP50, 1_000, "overall median wake delay < 1s");
      assert.isBelow(loneP50, 1_000, "lone-worker median wake delay < 1s");
      assert.isAtMost(smartP95, 15_000, "exact timer eliminates 5s poll tail");
      assert.isAtMost(turnGrowthPct, 5, "Bot turn growth <= 5%");
    }).pipe(provideBots(orchestration, 15_000));
  },
);
