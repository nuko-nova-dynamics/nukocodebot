/**
 * The messages between the Nuko server and a NukoScript worker process. The worker runs one
 * program and talks to the server only through these; it imports nothing from the server.
 */

/** What the server tells the worker to run. */
export interface ScriptStart {
  readonly t: "start";
  /** Source to run, or the bytes of a parked run to resume. Exactly one is set. */
  readonly code?: string | undefined;
  readonly resume?: Uint8Array | undefined;
  /**
   * The author's source when `code` wraps it: it must compile on its own first, so it cannot
   * close the wrapper's function and run code outside it.
   */
  readonly body?: string | undefined;
  /** Only compile `code` and report whether it parses; run nothing. */
  readonly compileOnly?: boolean | undefined;
  /**
   * Host functions by dotted name. Each call is a message to the server, so the program gets a
   * promise to await. A durable wait is always `nuko.wait.<kind>`.
   */
  readonly functions: ReadonlyArray<string>;
  /** Data the program reads without waiting: `nuko.snapshot()` returns `values["nuko.snapshot"]`. */
  readonly values: Readonly<Record<string, unknown>>;
  readonly waits: ReadonlyArray<string>;
  /** `nuko.state.get()` returns this; `nuko.state.set(value)` replaces it in the worker only. */
  readonly state: unknown;
  readonly limits: {
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly maxSnapshotBytes: number;
    /** The worker refuses to send a result, state or call arguments over these. */
    readonly maxResultBytes: number;
    readonly maxStateBytes: number;
    readonly maxMessageBytes: number;
  };
}

/** A host call's answer, or a durable wait's. */
export type ScriptReply =
  | { readonly t: "reply"; readonly id: number; readonly ok: true; readonly value: unknown }
  | {
      readonly t: "reply";
      readonly id: number;
      readonly ok: false;
      readonly kind: string;
      readonly message: string;
    };

/** Whether a durable wait is ready now. A wait that is not ready parks the run. */
export type ScriptWaitReply =
  | { readonly t: "wait-reply"; readonly id: number; readonly ready: true; readonly value: unknown }
  | { readonly t: "wait-reply"; readonly id: number; readonly ready: false };

export type ToWorker = ScriptStart | ScriptReply | ScriptWaitReply;

export type ScriptFailureKind =
  /** The program threw, or psychoscript refused it (a syntax error, a limit of its own). */
  | "program"
  | "timeout"
  | "memory"
  /** The process died or was killed for a reason other than the two above. */
  | "crashed"
  /** The worker could not run here (an old Node, a refused flag). */
  | "unavailable"
  /** A parked run's bytes came from another psychoscript build or were damaged. */
  | "snapshot"
  /** The result, logs or snapshot were over their cap. */
  | "too-large";

export type FromWorker =
  | { readonly t: "ready" }
  | { readonly t: "unavailable"; readonly message: string }
  | { readonly t: "call"; readonly id: number; readonly name: string; readonly args: unknown }
  | { readonly t: "wait"; readonly id: number; readonly kind: string; readonly data: unknown }
  | {
      readonly t: "done";
      readonly value: unknown;
      readonly state: unknown;
      readonly logs: ReadonlyArray<string>;
    }
  | {
      readonly t: "failed";
      readonly kind: ScriptFailureKind;
      readonly message: string;
      readonly logs: ReadonlyArray<string>;
    }
  | {
      readonly t: "parked";
      readonly bytes: Uint8Array;
      /** The data of every wait the run is parked on. */
      readonly waits: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>;
      /** The state as `nuko.state.set` left it; the resume starts from it. */
      readonly state: unknown;
      readonly logs: ReadonlyArray<string>;
    };

/**
 * How a worker message crosses the IPC channel: as one JSON string the worker has already
 * measured, so the server never decodes more than the worker checked. A parked run's snapshot
 * bytes travel beside it.
 */
export type WireFromWorker =
  | { readonly t: "wire"; readonly json: string }
  | { readonly t: "wire-parked"; readonly json: string; readonly bytes: Uint8Array };
