// oxlint-disable effecttsgo/global-timers -- The worker is a plain Node process outside Effect; it only debounces its own park.
import type {
  FromWorker,
  ScriptFailureKind,
  ScriptStart,
  ToWorker,
  WireFromWorker,
} from "./protocol.ts";

/**
 * The NukoScript worker process: runs one psychoscript program for the server, then exits. Its caps
 * come from outside (the V8 heap flag, Node's permission model, the server's memory poll and kill
 * timer). Bundled `import.meta.main` is always true: importing this module must start nothing.
 */

const toWire = (message: FromWorker): WireFromWorker => {
  try {
    return message.t === "parked"
      ? { t: "wire-parked", json: JSON.stringify({ ...message, bytes: [] }), bytes: message.bytes }
      : { t: "wire", json: JSON.stringify(message) };
  } catch {
    const failed: FromWorker = {
      t: "failed",
      kind: "too-large",
      message: "The program's result or state is not JSON.",
      logs: [],
    };
    return { t: "wire", json: JSON.stringify(failed) };
  }
};

const send = (message: FromWorker) =>
  new Promise<void>((resolve) => {
    if (process.send === undefined) return resolve();
    process.send(toWire(message), undefined, undefined, () => resolve());
  });

const supported = (): string | null => {
  const missing = [
    typeof Promise.withResolvers === "function" ? null : "Promise.withResolvers",
    typeof (RegExp as { escape?: unknown }).escape === "function" ? null : "RegExp.escape",
    typeof (Uint8Array as { fromBase64?: unknown }).fromBase64 === "function"
      ? null
      : "Uint8Array.fromBase64",
  ].filter((name) => name !== null);
  return missing.length === 0
    ? null
    : `NukoScript needs Node 24 or newer; this runtime (${process.version}) lacks ${missing.join(", ")}.`;
};

const failureKind = (kind: string | undefined): ScriptFailureKind =>
  kind === "TimeoutExceeded" ? "timeout" : kind === "SnapshotError" ? "snapshot" : "program";

const setPath = (root: Record<string, unknown>, dotted: string, value: unknown) => {
  const parts = dotted.split(".");
  let node = root;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (typeof next === "object" && next !== null) node = next as Record<string, unknown>;
    else {
      const created: Record<string, unknown> = {};
      node[part] = created;
      node = created;
    }
  }
  node[parts.at(-1)!] = value;
};

/** Runs the worker: called by the entry module, never on import. */
export const runNukoScriptWorker = async (): Promise<void> => {
  const unsupported = supported();
  if (unsupported !== null) {
    await send({ t: "unavailable", message: unsupported });
    process.exit(0);
  }
  const { Host, Runtime, fromBytes, toBytes } = await import("psychoscript");

  let nextId = 0;
  const pending = new Map<
    number,
    { readonly resolve: (value: unknown) => void; readonly reject: (error: unknown) => void }
  >();
  let inFlightCalls = 0;
  const parkedWaits = new Map<number, { readonly kind: string; readonly data: unknown }>();
  let started: ScriptStart | null = null;
  let state: unknown = null;
  let parkTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let program: {
    suspend: (options?: { maxBytes?: number }) => Promise<{ state: unknown }>;
  } | null = null;

  const jsonBytes = (value: unknown) => {
    try {
      return Buffer.byteLength(JSON.stringify(value) ?? "");
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };

  // Checked here, before sending: the server never has to decode an oversized message.
  const oversized = (message: FromWorker): string | null => {
    const limits = started?.limits;
    if (limits === undefined) return null;
    if (message.t === "done" && jsonBytes(message.value) > limits.maxResultBytes)
      return "The program's result is too large.";
    if (
      (message.t === "done" || message.t === "parked") &&
      jsonBytes(message.state) > limits.maxStateBytes
    )
      return "The program's state is too large.";
    if (message.t === "call" && jsonBytes(message.args) > limits.maxMessageBytes)
      return "The call's arguments are too large.";
    if (message.t === "wait" && jsonBytes(message.data) > limits.maxMessageBytes)
      return "The wait's arguments are too large.";
    if (message.t === "failed" && message.message.length > limits.maxResultBytes)
      return "The program's error is too large.";
    return null;
  };

  const finish = async (message: FromWorker) => {
    if (finished) return;
    finished = true;
    const refusal = oversized(message);
    await send(
      refusal === null ? message : { t: "failed", kind: "too-large", message: refusal, logs: [] },
    );
    process.exit(0);
  };

  const ask = (message: { readonly t: "call" | "wait" } & Record<string, unknown>) => {
    const id = ++nextId;
    const reply = Promise.withResolvers<unknown>();
    pending.set(id, reply);
    const refusal = oversized({ ...message, id } as FromWorker);
    if (refusal !== null)
      void finish({ t: "failed", kind: "too-large", message: refusal, logs: [] });
    else void send({ ...message, id } as FromWorker);
    return { id, promise: reply.promise };
  };

  const park = async () => {
    parkTimer = undefined;
    if (finished || program === null || parkedWaits.size === 0) return;
    // A read still running reruns on resume; waiting for it first saves the rerun.
    if (inFlightCalls > 0) {
      parkTimer = setTimeout(() => void park(), 5);
      return;
    }
    try {
      const suspended = await program.suspend({ maxBytes: started!.limits.maxSnapshotBytes });
      await finish({
        t: "parked",
        bytes: toBytes(suspended.state as Parameters<typeof toBytes>[0]),
        waits: [...parkedWaits.values()],
        state,
        logs: [],
      });
    } catch (error) {
      await finish({
        t: "failed",
        kind: error instanceof Error && error.name === "SuspendError" ? "too-large" : "crashed",
        message: `The program could not park: ${error instanceof Error ? error.message : String(error)}`,
        logs: [],
      });
    }
  };

  const globals = () => {
    const root: Record<string, unknown> = {};
    for (const name of started!.functions) {
      setPath(
        root,
        name,
        Host.fn(
          async ([...args]) => {
            inFlightCalls += 1;
            try {
              return await ask({ t: "call", name, args }).promise;
            } finally {
              inFlightCalls -= 1;
            }
          },
          { type: "async", idempotent: true },
        ),
      );
    }
    for (const [name, value] of Object.entries(started!.values)) {
      setPath(
        root,
        name,
        Host.fn(() => value),
      );
    }
    for (const kind of started!.waits) {
      setPath(
        root,
        `nuko.wait.${kind}`,
        Host.durableFn({
          start: ([...args]) => ({ args }) as never,
          wait: async (data) => {
            const { id, promise } = ask({ t: "wait", kind, data });
            const answer = (await promise) as
              | { readonly ready: true; readonly value: unknown }
              | { readonly ready: false };
            if (answer.ready) return answer.value;
            parkedWaits.set(id, { kind, data });
            if (parkTimer === undefined) parkTimer = setTimeout(() => void park(), 5);
            return new Promise(() => {});
          },
          cancel: () => {},
        }),
      );
    }
    setPath(
      root,
      "nuko.state.get",
      Host.fn(() => state),
    );
    setPath(
      root,
      "nuko.state.set",
      Host.fn(([value]) => {
        state = value === undefined ? null : value;
      }),
    );
    return root;
  };

  const run = async (start: ScriptStart) => {
    started = start;
    state = start.state ?? null;
    const runtime = Runtime.make({
      limits: { timeoutMs: start.limits.timeoutMs, maxOutputBytes: start.limits.maxOutputBytes },
      globals,
    });
    try {
      // Source that compiles alone is balanced, so wrapped it stays inside the wrapper's body.
      if (start.body !== undefined) {
        const alone = runtime.compile(start.body) as {
          readonly ok: boolean;
          readonly error?: { readonly message?: string };
        };
        if (!alone.ok) {
          await finish({
            t: "failed",
            kind: "program",
            message: alone.error?.message ?? "The program does not compile.",
            logs: [],
          });
          return;
        }
      }
      if (start.compileOnly === true) {
        const compiled = runtime.compile(start.code ?? "") as {
          readonly ok: boolean;
          readonly error?: { readonly message?: string };
        };
        await finish(
          compiled.ok
            ? { t: "done", value: null, state, logs: [] }
            : {
                t: "failed",
                kind: "program",
                message: compiled.error?.message ?? "The program does not compile.",
                logs: [],
              },
        );
        return;
      }
      const handle =
        start.resume !== undefined
          ? runtime.resume(fromBytes(start.resume) as Parameters<typeof runtime.resume>[0])
          : runtime.program(start.code ?? "");
      program = handle as unknown as typeof program;
      const result = (await handle.run()) as {
        readonly ok: boolean | "suspended";
        readonly value?: unknown;
        readonly error?: { readonly kind?: string; readonly message?: string };
        readonly logs?: ReadonlyArray<string>;
      };
      if (result.ok === "suspended") return; // park() reports it.
      const logs = [...(result.logs ?? [])];
      if (result.ok === true) await finish({ t: "done", value: result.value ?? null, state, logs });
      else
        await finish({
          t: "failed",
          kind: failureKind(result.error?.kind),
          message: result.error?.message ?? "The program failed.",
          logs: logs.slice(0, 50).map((line) => line.slice(0, 1_000)),
        });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      await finish({
        t: "failed",
        kind: name === "SnapshotError" ? "snapshot" : "crashed",
        message: error instanceof Error ? error.message : String(error),
        logs: [],
      });
    }
  };

  process.on("message", (message: ToWorker) => {
    if (message.t === "start") {
      if (started === null) void run(message);
      return;
    }
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    if (message.t === "wait-reply") {
      waiter.resolve(message.ready ? { ready: true, value: message.value } : { ready: false });
    } else if (message.ok) {
      waiter.resolve(message.value);
    } else {
      waiter.reject(Host.fail(message.kind, message.message));
    }
  });
  // The server is gone: nothing can use this run's result.
  process.on("disconnect", () => process.exit(0));
  await send({ t: "ready" });
};
