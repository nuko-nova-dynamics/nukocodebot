import * as SlowClock from "../../../testkit/slowClock.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { nukoTellLinkedUndelivered } from "../undeliveredAnswer.ts";
import type { NukoLinkedBotReply } from "./linkedReply.ts";
import { makeLinkedReplyOutbox } from "./linkedReplyOutbox.ts";
import { notTold, offline, reply } from "./linkedReplyOutbox.testkit.ts";

const thursday = { ...reply, requestId: "nuko-bot-reply:run-1:film", text: "Thursday works." };
const friday = { ...reply, requestId: "nuko-bot-reply:run-2:film", text: "Take Friday instead." };

const makeLaptop = (whileAway: Effect.Effect<never, OrchestratorMcpFailure>) => {
  const laptop = { online: false, losesConfirmations: false, read: new Map<string, string>() };
  const deliver = ({ requestId, text }: NukoLinkedBotReply) =>
    Effect.suspend(() => {
      if (!laptop.online) return whileAway;
      if (!laptop.read.has(requestId)) laptop.read.set(requestId, text);
      return laptop.losesConfirmations ? Effect.fail(offline) : Effect.void;
    });
  return { laptop, deliver };
};
type Outbox = Effect.Success<ReturnType<typeof makeLinkedReplyOutbox>>;
const answers = (outbox: Outbox, answer: NukoLinkedBotReply) =>
  Effect.flatMap(outbox.send(answer), (key) => Effect.forkChild(outbox.attempt(key)));
const serverPasses = Effect.fnUntraced(function* (outbox: Outbox, count: number) {
  for (let pass = 0; pass < count; pass++) {
    yield* SlowClock.adjust("30 seconds");
    yield* Effect.forkChild(outbox.retryDue());
  }
  yield* SlowClock.adjust(0);
});

describe("makeLinkedReplyOutbox", () => {
  it.effect("starts empty without a warning when the file is missing, and warns on a bad one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const warnings: Array<string> = [];
      const logger = Logger.make((options) => void warnings.push(String(options.message)));
      const open = makeLinkedReplyOutbox(dir, () => Effect.void, notTold).pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
      assert.deepStrictEqual((yield* open).pending(), []);
      assert.deepStrictEqual(warnings, []);
      yield* fs.writeFileString(`${dir}/linked-bot-replies.json`, "{not json");
      assert.deepStrictEqual((yield* open).pending(), []);
      assert.lengthOf(warnings, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drops a whole closing text an earlier version saved, and still sends the rest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const delivered: Array<string> = [];
      const open = makeLinkedReplyOutbox(
        dir,
        ({ requestId }) => Effect.sync(() => void delivered.push(requestId)),
        notTold,
      );
      const saved = { ...reply, firstAt: 0, attempts: 0, nextAt: 0 };
      const entries = {
        whole: { ...saved, requestId: "whole", whole: true },
        note: { ...saved, requestId: "note", firstAt: Number.MAX_SAFE_INTEGER },
      };
      yield* fs.writeFileString(`${dir}/linked-bot-replies.json`, JSON.stringify(entries));
      yield* (yield* open).retryDue();
      assert.deepStrictEqual(delivered, ["note"]);
      assert.deepStrictEqual((yield* open).pending(), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { away: "does not answer", whileAway: Effect.fail(offline) },
    { away: "leaves the call open", whileAway: Effect.never },
  ])(
    "sends a thread its answers in order within a minute of its machine's return ($away)",
    ({ whileAway }) =>
      Effect.gen(function* () {
        const { laptop, deliver } = makeLaptop(whileAway);
        const outbox = yield* makeLinkedReplyOutbox(undefined, deliver, notTold);
        yield* answers(outbox, thursday);
        yield* serverPasses(outbox, 2 * 60 * 2 + 9);
        yield* answers(outbox, friday);
        laptop.online = true;
        yield* serverPasses(outbox, 2);
        assert.deepEqual([...laptop.read.values()], [thursday.text, friday.text]);
        assert.deepEqual(outbox.pending(), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends an answer under the same id after a lost confirmation and a restart", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const { laptop, deliver } = makeLaptop(Effect.fail(offline));
      const before = yield* makeLinkedReplyOutbox(dir, deliver, notTold);
      Object.assign(laptop, { online: true, losesConfirmations: true });
      yield* before.attempt(yield* before.send(thursday));
      yield* before.attempt(yield* before.send(friday));
      assert.deepEqual([...laptop.read.values()], [thursday.text]);
      const restarted = yield* makeLinkedReplyOutbox(dir, deliver, notTold);
      laptop.losesConfirmations = false;
      yield* restarted.retryDue();
      assert.deepEqual([...laptop.read.values()], [thursday.text, friday.text]);
      assert.deepEqual((yield* makeLinkedReplyOutbox(dir, deliver, notTold)).pending(), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends what an earlier version saved at once and in order, whatever its wait", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const { laptop, deliver } = makeLaptop(Effect.fail(offline));
      laptop.online = true;
      yield* fs.writeFileString(
        `${dir}/linked-bot-replies.json`,
        JSON.stringify({
          [thursday.requestId]: { ...thursday, firstAt: 0, attempts: 8, nextAt: 15 * 60_000 },
          [friday.requestId]: { ...friday, firstAt: 0, attempts: 0, nextAt: 0 },
        }),
      );
      const outbox = yield* makeLinkedReplyOutbox(dir, deliver, notTold);
      yield* outbox.retryDue();
      assert.deepEqual([...laptop.read.values()], [thursday.text, friday.text]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells the Bot of an answer its modes keep from a thread, and sends the next one", () =>
    Effect.gen(function* () {
      const { laptop, deliver } = makeLaptop(Effect.fail(offline));
      const notices: Array<string> = [];
      const threads = {
        getThreadShell: () => Effect.succeed({ deletedAt: null, archivedAt: null }),
        getThreadRecords: () => Effect.succeed({ runs: [] }),
        dispatch: (command: OrchestrationV2Command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") notices.push(command.text);
          }),
      } as unknown as Parameters<typeof nukoTellLinkedUndelivered>[0];
      let aboveModes = true;
      const outbox = yield* makeLinkedReplyOutbox(
        undefined,
        (answer) =>
          laptop.online && aboveModes
            ? Effect.suspend(() => {
                aboveModes = false;
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "runtime_mode_escalation_denied",
                    message: "The thread runs in full-access, above this caller's limit.",
                  }),
                );
              })
            : deliver(answer),
        (lost, why) => nukoTellLinkedUndelivered(threads, lost, why),
      );
      yield* answers(outbox, thursday);
      yield* answers(outbox, friday);
      laptop.online = true;
      yield* serverPasses(outbox, 2);
      assert.deepEqual([...laptop.read.values()], [friday.text]);
      assert.lengthOf(notices, 1);
      assert.match(notices[0]!, /broader modes.*Thursday works.*t3_thread_send is refused too/su);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
