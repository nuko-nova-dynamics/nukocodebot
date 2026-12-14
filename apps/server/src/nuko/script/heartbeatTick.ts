import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { HeartbeatSnapshot } from "../routines/heartbeat.ts";
import { runScript } from "./sandbox.ts";
import { nukoScriptEnabled } from "./switch.ts";
import {
  findScriptProgram,
  isPromoted,
  recordScriptTick,
  type ScriptTickMode,
  type ScriptVerdict,
  scriptEvidence,
  scriptPromptHash,
} from "./store.ts";

/**
 * A heartbeat tick with a NukoScript program: it reads the snapshot and says whether the model is
 * needed. Its "nothing" skips the model only with complete evidence and a version that already
 * agreed with the model, with no miss, on enough earlier ticks; until then it runs in shadow.
 */

/** One in this many promoted "nothing" ticks still runs the model, to catch drift. */
export const SCRIPT_AUDIT_ONE_IN = 12;

export const SCRIPT_SKIP_REASON =
  "The Bot's heartbeat program found nothing for the model to check.";

/** Reads a program's answer: null or undefined is "nothing"; anything else asks for the model. */
/**
 * The program as the worker runs it, giving back one boolean: true only for an explicit
 * `return null`. Decided inside the run, because a value crossing to the server as JSON turns
 * `undefined`, `NaN` and `Infinity` into null too. The wrapper opens on the program's first line,
 * so error lines keep their numbers.
 */
export const heartbeatProgramCode = (source: string) =>
  `return await (async () => {${source}\n})().then((value) => value === null)`;

const scriptVerdictOf = (value: unknown): Exclude<ScriptVerdict, "failed"> =>
  value === true ? "nothing" : "model";

export interface HeartbeatProgramDecision {
  /** True only when the program's "nothing" stands and the model does not run. */
  readonly skip: boolean;
  readonly mode: ScriptTickMode | null;
  readonly verdict: ScriptVerdict | null;
}

const noProgram: HeartbeatProgramDecision = { skip: false, mode: null, verdict: null };

export const runHeartbeatProgram = Effect.fn("NukoScript.heartbeatTick")(function* (input: {
  readonly sql: SqlClient.SqlClient;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly taskId: string;
  readonly botThreadId: string;
  readonly occurrenceId: string;
  readonly checklistPrompt: string;
  readonly snapshot: HeartbeatSnapshot;
  readonly evidenceComplete: boolean;
  readonly isManual: boolean;
  readonly at: string;
  /** A number in [0, 1) for the audit draw. */
  readonly draw: number;
}) {
  // "Run now" asks for the model by name.
  if (input.isManual || !nukoScriptEnabled(input.env, input.botThreadId)) return noProgram;
  const program = yield* findScriptProgram(input.sql, input.taskId);
  if (
    program === null ||
    program.botThreadId !== input.botThreadId ||
    program.disabledReason !== null ||
    // Written for another checklist: what it checks is no longer what the routine asks.
    program.promptHash !== scriptPromptHash(input.checklistPrompt)
  ) {
    return noProgram;
  }
  const outcome = yield* runScript({
    code: heartbeatProgramCode(program.source),
    body: program.source,
    functions: [],
    values: { "nuko.snapshot": input.snapshot },
    state: program.state,
  });
  // A runtime that cannot run programs at all is not the program's fault.
  if (outcome._tag === "Failed" && outcome.kind === "unavailable") return noProgram;
  const verdict: ScriptVerdict =
    outcome._tag === "Returned" ? scriptVerdictOf(outcome.value) : "failed";
  const evidence = yield* scriptEvidence(input.sql, input.taskId, program.version);
  const mode: ScriptTickMode =
    verdict === "nothing" && input.evidenceComplete && isPromoted(evidence)
      ? input.draw < 1 / SCRIPT_AUDIT_ONE_IN
        ? "audit"
        : "on"
      : "shadow";
  const recorded = yield* recordScriptTick(input.sql, {
    promptHash: program.promptHash,
    occurrenceId: input.occurrenceId,
    taskId: input.taskId,
    version: program.version,
    mode,
    verdict,
    evidenceComplete: input.evidenceComplete,
    failure:
      outcome._tag === "Failed"
        ? { kind: outcome.kind, message: outcome.message }
        : outcome._tag === "Parked"
          ? { kind: "program", message: "A heartbeat program cannot wait." }
          : null,
    wallMs: outcome.stats.wallMs,
    hostCalls: outcome.stats.hostCalls,
    state: outcome._tag === "Returned" ? outcome.state : undefined,
    at: input.at,
  });
  return { skip: recorded === "on", mode: recorded, verdict } satisfies HeartbeatProgramDecision;
});
