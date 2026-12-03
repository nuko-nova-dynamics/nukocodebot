// @effect-diagnostics nodeBuiltinImport:off -- Reads a copy of Nuko's database.
/**
 * Replays the messages that recently started Bot turns through pre-turn recall, to measure speed
 * and timeouts on real traffic. Pass a copy of `statev2.sqlite`, never the live file.
 */
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";

import type { MemorySettings } from "../../src/nuko/memory/config.ts";
import type { MemoryEngine } from "../../src/nuko/memory/engines.ts";
import { isProviderCommand } from "../../src/orchestration-v2/runOutput.ts";
import { BOTS } from "./cases.ts";
import { type EngineSample, recallTurn } from "./live.ts";
import { percentile } from "./score.ts";

interface Payload {
  readonly text?: string;
  readonly attachments?: ReadonlyArray<unknown>;
  readonly createdBy?: string;
  readonly creationSource?: string;
  readonly scheduledTaskId?: string;
  readonly senderThreadId?: string;
  readonly linkedSender?: unknown;
  readonly context?: { readonly guest?: unknown };
}

const typedByJulio = (payload: Payload) =>
  payload.createdBy === "user" &&
  payload.creationSource !== "server" &&
  payload.scheduledTaskId === undefined &&
  payload.context?.guest === undefined &&
  payload.senderThreadId === undefined &&
  payload.linkedSender === undefined;

export interface TrafficSample {
  readonly bot: string;
  readonly julio: boolean;
  readonly ms: number;
  readonly hindsightMs: number | undefined;
  readonly missed: number;
  readonly lines: number;
  readonly queryChars: number;
  readonly injectedChars: number;
}

/** The newest messages that each started a Bot turn, oldest first. */
function recentTurns(stateDb: string, limit: number) {
  const database = new NodeSqlite.DatabaseSync(stateDb, { readOnly: true });
  const rows = database
    .prepare(
      `select m.message_id as id, m.thread_id as bot, m.payload_json as payload
       from orchestration_v2_projection_messages m
       join orchestration_v2_projection_runs r on r.run_id = m.run_id
       where m.thread_id in (${Object.values(BOTS)
         .map(() => "?")
         .join(", ")})
         and m.role = 'user' and m.streaming = 0
         and json_extract(r.payload_json, '$.userMessageId') = m.message_id
       order by m.created_at desc limit ?`,
    )
    .all(...Object.values(BOTS), limit) as Array<{ id: string; bot: string; payload: string }>;
  database.close();
  return rows
    .map((row) => ({ ...row, payload: JSON.parse(row.payload) as Payload }))
    .filter(
      ({ payload }) =>
        (payload.text ?? "").trim() !== "" &&
        !isProviderCommand({ text: payload.text!, attachments: payload.attachments }),
    )
    .reverse();
}

export async function trafficReport(
  settings: MemorySettings,
  engines: ReadonlyArray<MemoryEngine>,
  stateDb: string,
  limit: number,
) {
  const samples: TrafficSample[] = [];
  for (const turn of recentTurns(stateDb, limit)) {
    const julio = typedByJulio(turn.payload);
    const result = await Effect.runPromise(
      recallTurn(
        settings,
        engines,
        turn.bot,
        { id: `traffic-${turn.id}`, text: turn.payload.text!, julio },
        false,
      ),
    );
    const hindsight = result.engines.find((entry: EngineSample) => entry.engine === "hindsight");
    samples.push({
      bot: turn.bot,
      julio,
      ms: result.ms,
      hindsightMs: hindsight?.ms,
      missed: result.engines.filter((entry) => entry.missed > 0 || entry.down).length,
      lines: result.injected.memory.length + result.injected.julio.length,
      queryChars: result.query.length,
      injectedChars: result.injectedChars,
    });
  }
  const lines = [
    "| Turns started by | n | p50 ms | p95 ms | p99 ms | Hindsight p50 ms | turns with a bank or graph not searched | lines per turn | query chars p50 | memory tokens per turn (chars ÷ 4) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const [label, chosen] of [
    ["Julio", samples.filter(({ julio }) => julio)],
    ["a wake, routine or watch update", samples.filter(({ julio }) => !julio)],
    ["all", samples],
  ] as const) {
    if (chosen.length === 0) continue;
    const values = chosen.map(({ ms }) => ms);
    lines.push(
      `| ${label} | ${chosen.length} | ${Math.round(percentile(values, 50))} | ${Math.round(percentile(values, 95))} | ${Math.round(percentile(values, 99))} | ${Math.round(
        percentile(
          chosen.flatMap(({ hindsightMs }) => (hindsightMs === undefined ? [] : [hindsightMs])),
          50,
        ),
      )} | ${((chosen.filter(({ missed }) => missed > 0).length / chosen.length) * 100).toFixed(0)}% | ${(chosen.reduce((sum, { lines: count }) => sum + count, 0) / chosen.length).toFixed(1)} | ${Math.round(
        percentile(
          chosen.map(({ queryChars }) => queryChars),
          50,
        ),
      )} | ${Math.round(chosen.reduce((sum, { injectedChars }) => sum + injectedChars, 0) / chosen.length / 4)} |`,
    );
  }
  return { lines, data: samples };
}
