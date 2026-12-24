// oxlint-disable-next-line effecttsgo/node-builtin-import -- the production NodeSink writes to a Node Writable
import * as NodeStream from "node:stream";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSink from "@effect/platform-node/NodeSink";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFakeChildHandle } from "./fakePi.testkit.ts";
import { makePiRpcConnection } from "./rpc.ts";

const answer = { type: "extension_ui_response", id: "ui-1", value: "3. Type something." };

const openNodeSinkConnection = Effect.fn(function* (highWaterMark = 16_384) {
  const lines: Array<string> = [];
  const callbacks: Array<(error?: Error | null) => void> = [];
  const writes = yield* Queue.unbounded<void>();
  const stdin = new NodeStream.Writable({
    highWaterMark,
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString().trim());
      callbacks.push(callback);
      Queue.offerUnsafe(writes, undefined);
    },
  });
  const stdout = yield* Queue.unbounded<Uint8Array>();
  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      makeFakeChildHandle({
        stdin: NodeSink.fromWritable({
          evaluate: () => stdin,
          onError: (cause) =>
            PlatformError.systemError({ _tag: "Unknown", module: "test", method: "write", cause }),
        }),
        stdout: Stream.fromQueue(stdout),
      }),
    ),
  );
  const connection = yield* makePiRpcConnection({
    command: "pi",
    args: ["--mode", "rpc"],
    cwd: undefined,
    env: {},
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const taken: Array<string> = [];
  const sendAnswer = (record: Record<string, unknown> = answer) =>
    connection
      .sendWritten(record, () => taken.push(String(record["value"])))
      .pipe(Effect.exit, Effect.forkScoped);
  const awaitWrite = Queue.take(writes).pipe(Effect.andThen(Effect.yieldNow));
  const finishWrite = (error?: Error) =>
    Effect.sync(() => callbacks.shift()?.(error)).pipe(Effect.andThen(Effect.yieldNow));
  const answers = () => lines.filter((line) => line.includes('"extension_ui_response"'));
  return { connection, sendAnswer, awaitWrite, finishWrite, answers, taken };
});

describe("PiRpc acknowledged writes on a Node stdin", () => {
  it.effect("acknowledges an answer only when its write callback succeeds", () =>
    Effect.gen(function* () {
      const pi = yield* openNodeSinkConnection();
      const sent = yield* pi.sendAnswer();
      yield* pi.awaitWrite;
      assert.isUndefined(sent.pollUnsafe());
      yield* pi.finishWrite();
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(sent)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails an answer whose write callback fails after write() returned", () =>
    Effect.gen(function* () {
      const pi = yield* openNodeSinkConnection();
      const sent = yield* pi.sendAnswer();
      yield* pi.awaitWrite;
      assert.isUndefined(sent.pollUnsafe());
      yield* pi.finishWrite(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(sent)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never writes an answer that timed out in the queue, and writes its retry once", () =>
    Effect.gen(function* () {
      const pi = yield* openNodeSinkConnection(1);
      yield* pi.connection.send({ type: "get_state", id: "stalled" });
      yield* pi.awaitWrite;
      const timedOut = yield* pi.sendAnswer();
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(5));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(timedOut)));
      const retried = yield* pi.sendAnswer();
      yield* pi.finishWrite();
      yield* pi.awaitWrite;
      yield* pi.finishWrite();
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(retried)));
      assert.lengthOf(pi.answers(), 1);
      assert.deepEqual(pi.taken, ["3. Type something."]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for an in-flight answer on retry instead of writing it again", () =>
    Effect.gen(function* () {
      const pi = yield* openNodeSinkConnection();
      const timedOut = yield* pi.sendAnswer();
      yield* pi.awaitWrite;
      yield* TestClock.adjust(Duration.seconds(5));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(timedOut)));
      const changed = yield* pi.sendAnswer({ ...answer, value: "1. One" });
      assert.isTrue(Exit.isFailure(yield* Fiber.join(changed)));
      const retried = yield* pi.sendAnswer();
      yield* Effect.yieldNow;
      assert.isUndefined(retried.pollUnsafe());
      yield* pi.finishWrite();
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(retried)));
      assert.lengthOf(pi.answers(), 1);
      assert.deepEqual(pi.taken, ["3. Type something."]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
