// oxlint-disable effecttsgo/node-builtin-import -- Builds a fake cgroup tree on disk for the synchronous reader the sandbox uses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  cgroupHeadroomBytes,
  runScript,
  scriptPermissionsActive,
  ScriptHostFailure,
  type ScriptOutcome,
  type ScriptRunInput,
  workerAddressSpaceBytes,
} from "./sandbox.ts";

/** Runs a program while measuring how long the server's own event loop was ever blocked. */
const runMeasured = (code: string, extra?: Partial<ScriptRunInput<never>>) =>
  Effect.gen(function* () {
    const delay = NodePerfHooks.monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const outcome = yield* runScript({ code, functions: [], state: null, ...extra });
    delay.disable();
    return { outcome, loopMaxMs: delay.max / 1e6 };
  });

const hasMemory = (pid: number) =>
  NodeChildProcess.spawnSync("ps", ["-o", "rss=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim() > "0";

const failedKind = (outcome: ScriptOutcome) =>
  outcome._tag === "Failed" ? outcome.kind : `not failed: ${outcome._tag}`;

// Live clocks: the deadline is real time. The server's event loop may pause for GC or scheduling on a loaded machine, never for the program.
const LOOP_BUDGET_MS = 500;

describe("NukoScript sandbox", () => {
  it.live("returns a value and calls host functions in the server", () =>
    Effect.gen(function* () {
      const outcome = yield* runScript({
        code: "const n = await nuko.double(21); nuko.state.set({ n }); return [n, [1, 2].map((x) => x + 1)]",
        functions: [
          {
            name: "nuko.double",
            handle: ([n]) => Effect.succeed(Number(n) * 2),
          },
        ],
        state: null,
      });
      assert.strictEqual(outcome._tag, "Returned");
      if (outcome._tag !== "Returned") return;
      assert.deepStrictEqual(outcome.value, [42, [2, 3]]);
      assert.deepStrictEqual(outcome.state, { n: 42 });
      assert.strictEqual(outcome.stats.hostCalls, 1);
      // The worker started under Node's permission model, not without it.
      assert.isTrue(scriptPermissionsActive());
    }),
  );

  it.live("keeps the result of a worker that ended before the server read its memory", () =>
    Effect.gen(function* () {
      const block = new Int32Array(new SharedArrayBuffer(4));
      let calls = 0;
      let ended = false;
      const outcome = yield* runScript(
        {
          code: "await nuko.go(); nuko.go(); const end = Date.now() + 500; while (Date.now() < end); return 1",
          functions: [{ name: "nuko.go", handle: () => Effect.sync(() => void (calls += 1)) }],
          state: null,
        },
        {
          residentBytes: (_platform, pid) => {
            for (let i = 0; calls === 2 && !ended && i < 300; i++) {
              Atomics.wait(block, 0, 0, 10);
              ended = !hasMemory(pid);
            }
            return Promise.resolve(ended ? null : 1);
          },
        },
      );
      assert.strictEqual(outcome._tag, "Returned");
    }),
  );

  it.live("gives a host failure to the program as a catchable error", () =>
    Effect.gen(function* () {
      const outcome = yield* runScript({
        code: "try { await nuko.read() } catch (e) { return String(e.message) }",
        functions: [
          {
            name: "nuko.read",
            handle: () => Effect.fail(new ScriptHostFailure({ kind: "NotFound", message: "gone" })),
          },
        ],
        state: null,
      });
      assert.strictEqual(outcome._tag, "Returned");
      if (outcome._tag === "Returned") assert.include(String(outcome.value), "gone");
    }),
  );

  it.live("has no ambient I/O", () =>
    Effect.gen(function* () {
      const outcome = yield* runScript({
        code: `
          let fs = "loaded"
          try { require("node:fs") } catch (error) { fs = "refused" }
          return [typeof process, typeof fetch, typeof globalThis, fs]
        `,
        functions: [],
        state: null,
      });
      assert.strictEqual(outcome._tag, "Returned");
      if (outcome._tag === "Returned")
        assert.deepStrictEqual(outcome.value, ["undefined", "undefined", "undefined", "refused"]);
    }),
  );

  describe("hostile programs never hurt the server", () => {
    it.live("an infinite loop stops at the time limit", () =>
      Effect.gen(function* () {
        const { outcome, loopMaxMs } = yield* runMeasured("while (true) {}", {
          limits: { timeoutMs: 500, deadlineMs: 3_000 },
        });
        assert.strictEqual(failedKind(outcome), "timeout");
        assert.isBelow(loopMaxMs, LOOP_BUDGET_MS);
      }),
    );

    it.live("an allocation loop stops at the memory cap", () =>
      Effect.gen(function* () {
        const { outcome, loopMaxMs } = yield* runMeasured(
          "const a = []; while (true) a.push('x'.repeat(1024) + a.length)",
          { limits: { timeoutMs: 15_000, deadlineMs: 20_000 } },
        );
        assert.strictEqual(failedKind(outcome), "memory");
        assert.isBelow(outcome.stats.wallMs, 15_000);
        assert.isBelow(loopMaxMs, LOOP_BUDGET_MS);
      }),
    );

    it.live("a typed-array fill loop, outside V8's heap, stops at the memory cap", () =>
      Effect.gen(function* () {
        const { outcome, loopMaxMs } = yield* runMeasured(
          "const a = []; while (true) { const b = new Uint8Array(1024 * 1024); b.fill(7); a.push(b) }",
          { limits: { timeoutMs: 15_000, deadlineMs: 20_000, maxRssBytes: 192 * 1024 * 1024 } },
        );
        assert.strictEqual(failedKind(outcome), "memory");
        assert.isBelow(outcome.stats.wallMs, 15_000);
        assert.isBelow(loopMaxMs, LOOP_BUDGET_MS);
      }),
    );

    it.live("a catastrophic regular expression is killed at the deadline", () =>
      Effect.gen(function* () {
        const { outcome, loopMaxMs } = yield* runMeasured(
          "return /(a+)+$/.test('a'.repeat(40) + 'b')",
          { limits: { timeoutMs: 500, deadlineMs: 2_000 } },
        );
        assert.strictEqual(failedKind(outcome), "timeout");
        assert.isBelow(outcome.stats.wallMs, 4_000);
        assert.isBelow(loopMaxMs, LOOP_BUDGET_MS);
      }),
    );

    it.live("a huge result is refused, not truncated into a report", () =>
      Effect.gen(function* () {
        const { outcome } = yield* runMeasured("return 'x'.repeat(200000)");
        assert.notStrictEqual(outcome._tag, "Returned");
        if (outcome._tag === "Returned") return;
      }),
    );

    it.live("a host-call flood stops at the call cap", () =>
      Effect.gen(function* () {
        const { outcome } = yield* runMeasured(
          "let n = 0; while (true) { try { await nuko.ping() } catch { return n } n++ }",
          {
            functions: [{ name: "nuko.ping", handle: () => Effect.succeed(1) }],
            limits: { maxHostCalls: 20 },
          },
        );
        assert.strictEqual(outcome._tag, "Returned");
        if (outcome._tag === "Returned") assert.strictEqual(outcome.value, 20);
      }),
    );
  });

  it.live("refuses state over its cap", () =>
    Effect.gen(function* () {
      const outcome = yield* runScript({
        code: "nuko.state.set('x'.repeat(70000)); return null",
        functions: [],
        state: null,
      });
      assert.strictEqual(failedKind(outcome), "too-large");
    }),
  );

  it.live(
    "a program waiting on a durable wait parks to bytes, with no process left, and resumes",
    () =>
      Effect.gen(function* () {
        let ready = false;
        const waits = {
          thread: (data: unknown) =>
            Effect.succeed(
              ready
                ? ({ ready: true, value: { status: "completed", data } } as const)
                : ({ ready: false } as const),
            ),
        };
        const code = `
          nuko.state.set({ before: true })
          const done = await nuko.wait.thread("worker-1")
          return { status: done.status, state: nuko.state.get() }
        `;
        const parked = yield* runScript({ code, functions: [], waits, state: null });
        assert.strictEqual(parked._tag, "Parked");
        if (parked._tag !== "Parked") return;
        assert.isAbove(parked.bytes.length, 0);
        assert.deepStrictEqual(parked.waits, [{ kind: "thread", data: { args: ["worker-1"] } }]);
        assert.deepStrictEqual(parked.state, { before: true });

        ready = true;
        const resumed = yield* runScript({
          resume: parked.bytes,
          functions: [],
          waits,
          state: parked.state,
        });
        assert.strictEqual(resumed._tag, "Returned");
        if (resumed._tag === "Returned")
          assert.deepStrictEqual(resumed.value, { status: "completed", state: { before: true } });
      }),
  );

  it("leaves a worker room above its runtime's mapped memory", () => {
    const baseline = 2_400_000_000;
    const maxRss = 192 * 1024 * 1024;
    assert.isAbove(workerAddressSpaceBytes(baseline, maxRss), baseline + maxRss);
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "runs a program only after the worker's memory limit is applied",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];
        let appliedLimit = 0;
        const outcome = yield* runScript(
          {
            code: "await nuko.reached(); return 'ok'",
            functions: [
              {
                name: "nuko.reached",
                handle: () =>
                  Effect.sync(() => {
                    order.push("program");
                    return true;
                  }),
              },
            ],
            state: null,
          },
          {
            applyAddressSpaceLimit: (_command, pid, addressSpaceBytes) =>
              Effect.sync(() => {
                assert.isAbove(pid, 0);
                order.push("limit");
                appliedLimit = addressSpaceBytes;
                return true;
              }),
          },
        );
        assert.strictEqual(outcome._tag, "Returned");
        assert.deepStrictEqual(order, ["limit", "program"]);
        assert.isAbove(appliedLimit, 0);
      }),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports unavailable and never runs the program when the memory limit cannot be applied",
    () =>
      Effect.gen(function* () {
        let programRan = false;
        let limitAttempts = 0;
        const outcome = yield* runScript(
          {
            code: "await nuko.reached(); return 'ok'",
            functions: [
              {
                name: "nuko.reached",
                handle: () =>
                  Effect.sync(() => {
                    programRan = true;
                    return true;
                  }),
              },
            ],
            state: null,
          },
          {
            applyAddressSpaceLimit: () =>
              Effect.sync(() => {
                limitAttempts += 1;
                return false;
              }),
          },
        );
        assert.strictEqual(failedKind(outcome), "unavailable");
        assert.strictEqual(limitAttempts, 1);
        assert.isFalse(programRan);
      }),
  );

  it("takes the tightest cgroup limit from the server's cgroup up to the root", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-cgroup-"));
    const write = (dir: string, max: string, current: string) => {
      NodeFS.mkdirSync(NodePath.join(root, dir), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, dir, "memory.max"), `${max}\n`);
      NodeFS.writeFileSync(NodePath.join(root, dir, "memory.current"), `${current}\n`);
    };
    const mb = 1024 * 1024;
    // The server's own cgroup has no limit; its parent is 1 GB with 900 MB used.
    write("user.slice", "max", String(4_000 * mb));
    write("user.slice/app.slice", String(1_024 * mb), String(900 * mb));
    write("user.slice/app.slice/nuko.service", "max", String(800 * mb));
    try {
      assert.strictEqual(cgroupHeadroomBytes(root, "/user.slice/app.slice/nuko.service"), 124 * mb);
      assert.isNull(cgroupHeadroomBytes(root, "/user.slice"));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
