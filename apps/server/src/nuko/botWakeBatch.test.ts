import * as SlowClock from "../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { bot } from "./botWakeBatch.testkit.ts";

const worker = (name: string) => ({
  environmentId: EnvironmentId.make("env:remote"),
  threadId: ThreadId.make(`worker:${name}`),
});

const botFollowingABC = Effect.gen(function* () {
  const bots = yield* BotService;
  for (const name of ["A", "B", "C"])
    yield* bots.addWatch(bot, { ...worker(name), reason: "manual" });
  return {
    oneWakeFor: (...names: ReadonlyArray<string>) => bots.watchBatch(bot, names.map(worker)),
    ends: (name: string, run: number, outcome: "completed" | "failed" = "completed") =>
      bots.wakeLinkedWorker({
        botThreadId: bot,
        target: worker(name),
        key: `${name}:run:${run}`,
        text: `<${name}${run} ${outcome}>`,
        notification: { source: { kind: "system" }, outcome, summary: name },
        ends: [],
        worker: {
          ...worker(name),
          phase: "end",
          ended: { runId: RunId.make(`${name}${run}`), startedAt: null, completedAt: null },
        },
      }),
    after: (minutes: number) =>
      SlowClock.adjust(minutes * 60_000).pipe(Effect.andThen(bots.flushWakeBatches())),
  };
});

const setup = () => {
  const orchestration = makeOrchestration();
  orchestration.addThread(bot, { botConfig: { enabled: true, muteChildren: false } });
  return {
    endsPerMessage: () => orchestration.sent.map(({ text }) => text.match(/<[^>]+>/gu)?.join(" ")),
    lastText: () => orchestration.sent.at(-1)?.text ?? "",
    provide: provideBots(orchestration, 15_000),
  };
};

it.effect("a held end goes out once the Bot moved the rest of its batch to another one", () => {
  const { endsPerMessage, provide } = setup();
  return Effect.gen(function* () {
    const { oneWakeFor, ends, after } = yield* botFollowingABC;
    yield* oneWakeFor("A", "B");
    yield* ends("A", 1);
    yield* after(1);
    assert.deepStrictEqual(endsPerMessage(), []);
    yield* oneWakeFor("B", "C");
    yield* after(0);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed>"]);
    yield* ends("B", 1);
    yield* after(1);
    assert.lengthOf(endsPerMessage(), 1);
    yield* ends("C", 1);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed>", "<B1 completed> <C1 completed>"]);
  }).pipe(provide);
});

it.effect("a held end waits for the batch its worker is in now, not for the one it left", () => {
  const { endsPerMessage, provide } = setup();
  return Effect.gen(function* () {
    const { oneWakeFor, ends, after } = yield* botFollowingABC;
    yield* oneWakeFor("A", "B");
    yield* ends("A", 1);
    yield* oneWakeFor("A", "C");
    yield* after(1);
    assert.deepStrictEqual(endsPerMessage(), []);
    yield* ends("C", 1);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed> <C1 completed>"]);
  }).pipe(provide);
});

it.effect("moving a worker to another batch does not restart its end's nine minutes", () => {
  const { endsPerMessage, provide } = setup();
  return Effect.gen(function* () {
    const { oneWakeFor, ends, after } = yield* botFollowingABC;
    yield* oneWakeFor("A", "B");
    yield* ends("A", 1);
    yield* after(8);
    yield* oneWakeFor("A", "C");
    yield* after(0);
    assert.deepStrictEqual(endsPerMessage(), []);
    yield* after(2);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed>"]);
  }).pipe(provide);
});

it.effect("a worker's held end goes out with its next one, the older first and each once", () => {
  const { endsPerMessage, provide } = setup();
  return Effect.gen(function* () {
    const { oneWakeFor, ends, after } = yield* botFollowingABC;
    yield* oneWakeFor("A", "B");
    yield* ends("A", 1);
    yield* after(1);
    yield* ends("A", 2);
    yield* after(1);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed> <A2 completed>"]);
    yield* after(10);
    yield* ends("B", 1);
    yield* after(1);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed> <A2 completed>", "<B1 completed>"]);
  }).pipe(provide);
});

it.effect("a worker's failure leads the message, behind that worker's own earlier end", () => {
  const { endsPerMessage, lastText, provide } = setup();
  return Effect.gen(function* () {
    const { oneWakeFor, ends, after } = yield* botFollowingABC;
    yield* oneWakeFor("A", "B", "C");
    yield* ends("B", 1);
    yield* after(1);
    yield* ends("A", 1);
    yield* after(1);
    yield* ends("A", 2, "failed");
    yield* after(1);
    assert.deepStrictEqual(endsPerMessage(), ["<A1 completed> <A2 failed> <B1 completed>"]);
    assert.notInclude(lastText(), "The first one failed");
  }).pipe(provide);
});
