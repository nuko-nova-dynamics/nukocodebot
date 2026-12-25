import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";

import * as BotMemory from "../../src/nuko/memory/BotMemory.ts";
import type { MemorySettings } from "../../src/nuko/memory/config.ts";
import type { EngineName, MemoryEngine } from "../../src/nuko/memory/engines.ts";
import { makeTurnMemory, turnRecallQuery } from "../../src/nuko/memory/turnMemory.ts";
import { BOTS, type EvalCase } from "./cases.ts";
import { type CaseScore, parseInjected, scoreCase } from "./score.ts";

export interface EngineSample {
  readonly engine: EngineName;
  readonly ms: number;
  /** Banks or graphs that did not answer within the budget. */
  readonly missed: number;
  readonly down: boolean;
}

export interface TurnSample {
  readonly caseId: string;
  readonly pass: number;
  readonly path: "turn" | "turn-uncapped" | "tool";
  readonly ms: number;
  readonly engines: ReadonlyArray<EngineSample>;
  readonly score: CaseScore;
  readonly missed: ReadonlyArray<string>;
  readonly query: string;
  /** Characters of memory the turn or tool answer carried, for a token estimate. */
  readonly injectedChars: number;
}

const BASE_PROMPT = "Answer the owner.";
const UNCAPPED_MS = 20_000;

/** Times each recall; `uncapped` lifts the deadline to see how long an engine really takes. */
function timed(engine: MemoryEngine, sink: EngineSample[], uncapped: boolean): MemoryEngine {
  const recall = Effect.fn("MemoryEval.timedRecall")(function* (
    ...[scope, query, budget]: Parameters<MemoryEngine["recall"]>
  ) {
    const started = performance.now();
    const result = yield* engine.recall(
      scope,
      query,
      uncapped ? { ...budget, timeoutMs: UNCAPPED_MS } : budget,
    );
    sink.push({
      engine: engine.name,
      ms: performance.now() - started,
      missed: result.unavailable.length,
      down: result.down,
    });
    return result;
  });
  return { ...engine, recall };
}

export interface EvalTurn {
  readonly id: string;
  readonly text: string;
  /** The owner typed it; otherwise a wake, routine or watch update started the turn. */
  readonly owner: boolean;
}

/** One turn's pre-turn recall, through the same code a Bot turn runs. Nothing is written. */
export const recallTurn = Effect.fn("MemoryEval.recallTurn")(function* (
  settings: MemorySettings,
  engines: ReadonlyArray<MemoryEngine>,
  bot: string,
  turn: EvalTurn,
  uncapped: boolean,
) {
  const samples: EngineSample[] = [];
  const withMemory = makeTurnMemory(settings, {
    // The learning engines' write is built and dropped: the eval never teaches memory.
    background: () => Effect.void,
    engines: engines.map((engine) => timed(engine, samples, uncapped)),
  });
  const started = performance.now();
  const prompt = yield* withMemory(
    ThreadId.make(bot),
    {
      id: MessageId.make(turn.id),
      role: "user" as const,
      text: turn.text,
      runId: RunId.make(`memory-eval-run-${turn.id}`),
      streaming: false,
      createdBy: turn.owner ? ("user" as const) : ("system" as const),
      creationSource: turn.owner ? ("web" as const) : ("server" as const),
    },
    [],
    BASE_PROMPT,
  );
  return {
    ms: performance.now() - started,
    engines: samples,
    injected: parseInjected(prompt, BASE_PROMPT),
    injectedChars: prompt.length - BASE_PROMPT.length,
    query: turnRecallQuery(turn.text),
  };
});

let counter = 0;

export const turnSample = Effect.fn("MemoryEval.turn")(function* (
  settings: MemorySettings,
  engines: ReadonlyArray<MemoryEngine>,
  evalCase: EvalCase,
  pass: number,
  uncapped: boolean,
) {
  counter += 1;
  const turn = yield* recallTurn(
    settings,
    engines,
    BOTS[evalCase.bot],
    { id: `memory-eval-${counter}`, text: evalCase.message, owner: evalCase.from === "owner" },
    uncapped,
  );
  return {
    caseId: evalCase.id,
    pass,
    path: uncapped ? "turn-uncapped" : "turn",
    ms: turn.ms,
    engines: turn.engines,
    score: scoreCase(evalCase, turn.injected),
    missed: turn.injected.missed,
    query: turn.query,
    injectedChars: turn.injectedChars,
  } satisfies TurnSample;
});

const botConfig = (id: string): ThreadBotConfig =>
  id === BOTS.nico
    ? { enabled: true, muteChildren: true, chief: true }
    : { enabled: true, muteChildren: false };

const knownBots: ReadonlyArray<string> = Object.values(BOTS);

/** `t3_bot_recall` as the case's Bot calls it; Nico is the chief and searches every Bot. */
export const toolSample = Effect.fn("MemoryEval.tool")(function* (
  settings: MemorySettings,
  engines: ReadonlyArray<MemoryEngine>,
  evalCase: EvalCase,
  pass: number,
) {
  const samples: EngineSample[] = [];
  const memory = BotMemory.make(
    settings,
    (id) => Effect.succeed(knownBots.includes(id) ? botConfig(id) : undefined),
    {
      listBots: () => Effect.succeed(knownBots.map((id) => ThreadId.make(id))),
      background: () => Effect.void,
      engines: engines.map((engine) => timed(engine, samples, false)),
    },
  );
  const started = performance.now();
  const result = yield* memory
    .recall(ThreadId.make(BOTS[evalCase.bot]), evalCase.message)
    .pipe(Effect.orElseSucceed(() => ({ matches: [], unavailable: ["denied"] })));
  const ms = performance.now() - started;
  // A search shows ended lines too, marked and ranked last; only current ones count as leaks.
  const current = result.matches.filter(({ stale }) => stale === undefined).map(({ text }) => text);
  return {
    caseId: evalCase.id,
    pass,
    path: "tool",
    ms,
    engines: samples,
    score: scoreCase(evalCase, { memory: current, owner: [], missed: [], outage: false }),
    missed: result.unavailable,
    query: evalCase.message,
    injectedChars: result.matches.reduce((sum, { text }) => sum + text.length, 0),
  } satisfies TurnSample;
});
