// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Reads a copy of Nuko's database and the engines' stores.
/**
 * Which of Julio's messages to each Bot reached Honcho and Graphiti. Pass a copy of
 * `statev2.sqlite` (never the live file); the engines' stores are read with read-only queries.
 */
import * as NodeSqlite from "node:sqlite";

import { isProviderCommand } from "../../src/orchestration-v2/runOutput.ts";

import { BOTS } from "./cases.ts";
import { graphQuery, sql } from "./dreaming.ts";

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

/** The same test as `nukoIsJulioMessage`. */
const typedByJulio = (payload: Payload) =>
  payload.createdBy === "user" &&
  payload.creationSource !== "server" &&
  payload.scheduledTaskId === undefined &&
  payload.context?.guest === undefined &&
  payload.senderThreadId === undefined &&
  payload.linkedSender === undefined;

const episodeName = (id: string) => `nuko:${id.replace(/[^\w.:-]/gu, "-")}`;

type Kind = "started its own turn" | "steered into a running turn" | "plain command";

export async function coverageReport(stateDb: string, since = "2026-11-29T14:00:00Z") {
  const database = new NodeSqlite.DatabaseSync(stateDb, { readOnly: true });
  // A write takes Graphiti minutes; the last half hour may still be on its way.
  const until = new Date(Date.now() - 30 * 60_000).toISOString();
  const counts = new Map<string, { total: number; graphiti: number; honcho: number }>();
  const lines: string[] = [];
  for (const [name, bot] of Object.entries(BOTS)) {
    const rows = database
      .prepare(
        `select m.message_id as id, m.payload_json as payload, json_extract(r.payload_json, '$.userMessageId') as starter
         from orchestration_v2_projection_messages m
         left join orchestration_v2_projection_runs r on r.run_id = m.run_id
         where m.thread_id = ? and m.role = 'user' and m.streaming = 0 and m.created_at >= ? and m.created_at < ?`,
      )
      .all(bot, since, until) as Array<{ id: string; payload: string; starter: string | null }>;
    const episodes = new Set(
      graphQuery(`nuko-bot-${bot}`, "MATCH (e:Episodic) RETURN e.name").map((line) => line.trim()),
    );
    const honcho = new Set(
      sql(
        "honcho",
        `select metadata->>'nuko_message_id' from messages where session_name = 'chat-${bot}' and peer_name = 'julio'`,
      ).map(([id]) => id),
    );
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as Payload;
      if (!typedByJulio(payload) || (payload.text ?? "").trim() === "") continue;
      const kind: Kind = isProviderCommand({
        text: payload.text!,
        attachments: payload.attachments,
      })
        ? "plain command"
        : row.starter === row.id
          ? "started its own turn"
          : "steered into a running turn";
      const key = `${name}\t${kind}`;
      const entry = counts.get(key) ?? { total: 0, graphiti: 0, honcho: 0 };
      entry.total += 1;
      if (episodes.has(episodeName(row.id))) entry.graphiti += 1;
      if (honcho.has(row.id)) entry.honcho += 1;
      counts.set(key, entry);
    }
  }
  database.close();
  lines.push(`Messages Julio typed from ${since} to ${until}.`, "");
  lines.push(
    "| Bot | How the message reached the Bot | messages | in Graphiti | in Honcho |",
    "| --- | --- | --- | --- | --- |",
  );
  const totals = new Map<Kind, { total: number; graphiti: number; honcho: number }>();
  for (const [key, entry] of [...counts].sort()) {
    const [bot, kind] = key.split("\t") as [string, Kind];
    lines.push(`| ${bot} | ${kind} | ${entry.total} | ${entry.graphiti} | ${entry.honcho} |`);
    const total = totals.get(kind) ?? { total: 0, graphiti: 0, honcho: 0 };
    totals.set(kind, {
      total: total.total + entry.total,
      graphiti: total.graphiti + entry.graphiti,
      honcho: total.honcho + entry.honcho,
    });
  }
  for (const [kind, entry] of totals) {
    lines.push(`| all | ${kind} | ${entry.total} | ${entry.graphiti} | ${entry.honcho} |`);
  }
  return { lines, data: Object.fromEntries(counts) };
}
