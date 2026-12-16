// oxlint-disable effecttsgo/node-builtin-import -- the watcher wraps a Node Writable stdin on a process emitter
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import {
  ClaudeControlResponseWriteError,
  makeClaudeControlResponseWrites,
} from "./claudeControlResponseWrites.ts";

const controlResponse = (requestId: string, subtype: "success" | "error") =>
  `${JSON.stringify({
    type: "control_response",
    response:
      subtype === "success"
        ? { subtype, request_id: requestId, response: { behavior: "allow" } }
        : { subtype, request_id: requestId, error: "canUseTool callback failed" },
  })}\n`;

it.effect("counts only a successful control response as delivered when writes overlap", () =>
  Effect.gen(function* () {
    const stdin = new NodeStream.Writable({
      write(_chunk, _encoding, callback) {
        setImmediate(callback);
      },
    });
    const writes = makeClaudeControlResponseWrites();
    const process = Object.assign(new NodeEvents.EventEmitter(), { stdin });
    writes.watch(process as unknown as Pick<SpawnedProcess, "stdin" | "once">);

    const allowed = yield* writes.written("allowed").pipe(Effect.exit, Effect.forkScoped);
    const failed = yield* writes.written("failed").pipe(Effect.flip, Effect.forkScoped);
    yield* Effect.yieldNow;
    stdin.write(controlResponse("allowed", "success"));
    stdin.write(controlResponse("failed", "error"));

    assert.isTrue(Exit.isSuccess(yield* Fiber.join(allowed)));
    const error = yield* Fiber.join(failed);
    assert.instanceOf(error, ClaudeControlResponseWriteError);
    assert.equal(error.reason, "error-response");
  }).pipe(Effect.scoped),
);
