// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Reads a copy of Nuko's database and the engines' stores.
/**
 * Which of Julio's messages to each Bot reached Honcho and Graphiti. Pass a copy of
 * `statev2.sqlite` (never the live file); the engines' stores are read with read-only queries.
 */
import * as NodeSqlite from "node:sqlite";

import { MessageId } from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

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

type Kind = "started its own turn" | "recorded as steer" | "route unknown" | "plain command";

export async function coverageReport(stateDb: string, since = "2026-11-29T14:00:00Z") {
  const database = new NodeSqlite.DatabaseSync(stateDb, { readOnly: true });
  // A write takes Graphiti minutes; the last half hour may still be on its way.
  const until = new Date(Date.now() - 30 * 60_000).toISOString();
  const counts = new Map<string, { total: number; graphiti: number; honcho: number }>();
  const lines: string[] = [];
  // Exact turn-item primary-key lookup, not a scan or an inference from a missing starter.
  // The marker records routing intent, not whether the provider actually read the message.
  const recordedSteer = database.prepare(`
    SELECT 1 FROM orchestration_v2_projection_turn_items AS item
    WHERE item.turn_item_id = ? AND item.thread_id = ? AND item.run_id = ?
      AND item.type = 'user_message'
      AND CASE WHEN json_valid(item.payload_json) THEN
        json_extract(item.payload_json, '$.type') = item.type
        AND json_extract(item.payload_json, '$.threadId') = item.thread_id
        AND json_extract(item.payload_json, '$.runId') = item.run_id
        AND json_extract(item.payload_json, '$.messageId') = ?
        AND json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
      ELSE 0 END
  `);
  for (const [name, bot] of Object.entries(BOTS)) {
    const rows = database
      .prepare(
        `select m.message_id as id, m.payload_json as payload, r.run_id as runId,
           case when json_valid(r.payload_json) then json_extract(r.payload_json, '$.userMessageId') end as starter
         from orchestration_v2_projection_messages m
         left join orchestration_v2_projection_runs r on r.run_id = m.run_id and r.thread_id = m.thread_id
         where m.thread_id = ? and m.role = 'user' and m.streaming = 0 and m.created_at >= ? and m.created_at < ?`,
      )
      .all(bot, since, until) as Array<{
      id: string;
      payload: string;
      runId: string | null;
      starter: string | null;
    }>;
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
          : row.runId !== null &&
              recordedSteer.get(
                derive.userTurnItem({ messageId: MessageId.make(row.id) }),
                bot,
                row.runId,
                row.id,
              ) !== undefined
            ? "recorded as steer"
            : "route unknown";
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
    "The recorded route is not proof of provider delivery. Unknown routes still count toward coverage.",
    "",
    "| Bot | Recorded input route | messages | in Graphiti | in Honcho |",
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
