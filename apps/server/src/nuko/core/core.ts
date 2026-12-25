// oxlint-disable-next-line effecttsgo/node-builtin-import -- The core loads synchronously, once, like rawAsset.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

declare const __NUKO_CORE_WASM__: string | undefined;
declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (module: object) => { readonly exports: object };
};

export class CoreError extends Schema.TaggedError<CoreError>()("NukoCoreError", {
  exportName: Schema.String,
  code: Schema.Literals(["load", "input", "trap", "answer"]),
  trapKind: Schema.optional(Schema.Number),
}) {
  override get message() {
    return `The core's ${this.exportName} failed: ${this.code}${this.trapKind === undefined ? "" : ` ${this.trapKind}`}.`;
  }
}

interface CoreExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  readonly __wasm_call_ctors?: () => void;
  readonly __blood_last_trap_ptr: () => number;
  readonly blood_alloc: (bytes: number, align: number) => number;
  readonly blood_free: (pointer: number, bytes: number) => void;
}

type CoreStep = (input: number, bytes: number, output: number, capacity: number) => bigint;

interface Area {
  pointer: number;
  capacity: number;
}

interface Core {
  readonly exports: CoreExports;
  readonly input: Area;
  readonly output: Area;
}

const BAD_INPUT = -1;
const MIN_AREA_BYTES = 64 * 1024;
const MAX_KEPT_MEMORY_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let compiled: object | undefined;
let current: Core | undefined;

const wasmBytes = () =>
  typeof __NUKO_CORE_WASM__ === "undefined"
    ? NodeFS.readFileSync(new URL("./core.wasm", import.meta.url))
    : Buffer.from(__NUKO_CORE_WASM__, "base64");

const openCore = (): Core => {
  compiled ??= new WebAssembly.Module(wasmBytes());
  const exports = new WebAssembly.Instance(compiled).exports as CoreExports;
  exports.__wasm_call_ctors?.();
  return {
    exports,
    input: { pointer: 0, capacity: 0 },
    output: { pointer: 0, capacity: 0 },
  };
};

const reserve = ({ blood_alloc, blood_free }: CoreExports, area: Area, bytes: number) => {
  if (bytes <= area.capacity) return;
  if (area.pointer !== 0) blood_free(area.pointer, area.capacity);
  area.capacity = Math.max(bytes, MIN_AREA_BYTES);
  area.pointer = blood_alloc(area.capacity, 16) >>> 0;
  if (area.pointer === 0) throw new RangeError("The core is out of memory.");
};

const trapKind = ({ memory, __blood_last_trap_ptr }: CoreExports) =>
  new DataView(memory.buffer).getUint32(__blood_last_trap_ptr() >>> 0, true);

const callCore = (exportName: string, json: string): Effect.Effect<string, CoreError> => {
  let core: Core;
  try {
    core = current ??= openCore();
  } catch {
    return Effect.fail(new CoreError({ exportName, code: "load" }));
  }
  const { exports, input, output } = core;
  const step = (exports as unknown as Record<string, CoreStep | undefined>)[exportName];
  if (step === undefined) return Effect.fail(new CoreError({ exportName, code: "load" }));
  try {
    const bytes = encoder.encode(json);
    reserve(exports, input, bytes.length);
    reserve(exports, output, MIN_AREA_BYTES);
    new Uint8Array(exports.memory.buffer).set(bytes, input.pointer);
    const run = () => Number(step(input.pointer, bytes.length, output.pointer, output.capacity));
    let written = run();
    if (written < BAD_INPUT) {
      reserve(exports, output, -written);
      written = run();
    }
    const answer =
      written < 0
        ? undefined
        : decoder.decode(new Uint8Array(exports.memory.buffer, output.pointer, written));
    if (exports.memory.buffer.byteLength > MAX_KEPT_MEMORY_BYTES) current = undefined;
    return answer === undefined
      ? Effect.fail(new CoreError({ exportName, code: "input" }))
      : Effect.succeed(answer);
  } catch {
    current = undefined;
    return Effect.fail(new CoreError({ exportName, code: "trap", trapKind: trapKind(exports) }));
  }
};

export const coreMemoryBytes = () => current?.exports.memory.buffer.byteLength ?? 0;

export const coreMachine = <Input, InputJson, Answer, AnswerJson>(
  exportName: string,
  input: Schema.Codec<Input, InputJson>,
  answer: Schema.Codec<Answer, AnswerJson>,
) => {
  const encode = Schema.encodeOption(Schema.fromJsonString(input));
  const decode = Schema.decodeOption(Schema.fromJsonString(answer));
  return (value: Input): Effect.Effect<Answer, CoreError> =>
    Effect.suspend(() =>
      Effect.fromOption(encode(value), () => new CoreError({ exportName, code: "input" })),
    ).pipe(
      Effect.flatMap((json) => callCore(exportName, json)),
      Effect.flatMap((json) =>
        Effect.fromOption(decode(json), () => new CoreError({ exportName, code: "answer" })),
      ),
    );
};

export const CoreProbe = Schema.Struct({ add: Schema.Array(Schema.Int) });
export const CoreProbed = Schema.Struct({ totals: Schema.Array(Schema.Int) });

export const probeCore = coreMachine("core_probe", CoreProbe, CoreProbed);
