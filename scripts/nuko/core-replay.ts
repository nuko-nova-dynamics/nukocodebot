// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone tooling that somebody runs by hand on a machine with a checkout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  type Machine,
  type OwnerCore,
  ownerCore,
  readThread,
  replayOldOwnerMessages,
  replayOwner,
} from "./core-replay-owner.ts";
import { type Call, callCore, hasMachine, replayAnswers, replayWakes } from "./core-replay-rows.ts";
import {
  type Basis,
  type Explain,
  type Explained,
  type FlowReport,
  referenceOf,
  Tally,
} from "./core-replay-tally.ts";

const USAGE = `Feeds the recorded events of a Nuko database through the core and compares each decision with what the server did.
Prints counts, kinds and facts. Never a text, a title, a name or an id.

node scripts/nuko/core-replay.ts --db <state.sqlite> [--days 14] [--flow owner|wakes|answers|work|all] [--json <file>] [--seconds 300] [--explain <reference>,<reference>] [--explain-all <cases of each kind to look at>]

The database is opened read-only, also while the server runs. Needs the checkout's packages installed.
Exits with 0 when every compared decision is equal, 1 when some differ, 2 on an error.`;

export const FLOWS = ["owner", "wakes", "answers", "work"] as const;
export type Flow = (typeof FLOWS)[number];

export interface Report {
  readonly days: number;
  readonly exactHours: number;
  readonly threads: { readonly read: number; readonly leftOut: number };
  readonly events: { readonly read: number; readonly leftOut: number };
  readonly milliseconds: number;
  readonly flows: Partial<Record<Flow, ReadonlyArray<FlowReport> | string>>;
  readonly explained?: ReadonlyArray<Explained>;
}

export const openForReading = (file: string) => {
  const path = NodePath.resolve(file);
  const has = (suffix: string) => NodeFS.existsSync(path + suffix);
  if (!has("")) throw new Error("There is no database at that path.");
  if (!has("-wal")) {
    const url = NodeURL.pathToFileURL(path);
    url.searchParams.set("immutable", "1");
    const db = new NodeSqlite.DatabaseSync(url, { readOnly: true });
    return { db, close: () => db.close() };
  }
  if (has("-shm")) {
    const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
    return { db, close: () => db.close() };
  }
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-replay-"));
  const remove = () => NodeFS.rmSync(folder, { recursive: true, force: true });
  try {
    const copy = NodePath.join(folder, "copy.sqlite");
    NodeFS.copyFileSync(path, copy);
    NodeFS.copyFileSync(`${path}-wal`, `${copy}-wal`);
    const db = new NodeSqlite.DatabaseSync(copy, { readOnly: true });
    return {
      db,
      close: () => {
        db.close();
        remove();
      },
    };
  } catch (error) {
    remove();
    throw error;
  }
};

const isRestart = ({ name, sequence }: { readonly name: string; readonly sequence: number }) => {
  const startedOnAnEmptyLog = sequence === 0;
  return name.startsWith("event-log-run:") && !startedOnAnEmptyLog;
};

const evenSampleFirst = (left: string, right: string) =>
  referenceOf(left) < referenceOf(right) ? -1 : 1;

export interface ReplayOptions {
  readonly db: string;
  readonly days?: number;
  readonly flows?: ReadonlyArray<Flow>;
  readonly explain?: Explain | undefined;
  readonly seconds?: number;
  readonly now?: number;
  readonly core?: OwnerCore;
  readonly call?: Call;
}

export const replay = ({
  db: file,
  days = 14,
  flows = FLOWS,
  explain,
  seconds = 300,
  now = Date.now(),
  core = ownerCore,
  call = callCore,
}: ReplayOptions): Report => {
  const started = performance.now();
  const { db, close } = openForReading(file);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const all = <Row>(sql: string, ...values: ReadonlyArray<string | number>) =>
      db.prepare(sql).all(...values) as unknown as ReadonlyArray<Row>;
    const since = now - days * 24 * 60 * 60_000;
    const marks = all<{ name: string; sequence: number; at: string }>(
      `SELECT projection_name AS name, last_sequence AS sequence, updated_at AS at
       FROM orchestration_v2_projection_metadata
       WHERE projection_name = 'event-log-pruned-through' OR projection_name LIKE 'event-log-run:%'
       ORDER BY rowid`,
    );
    const prunedThrough =
      marks.find(({ name }) => name === "event-log-pruned-through")?.sequence ?? 0;
    const restarts = marks
      .filter(isRestart)
      .map(({ sequence, at }) => ({ sequence, at: Date.parse(at) }));
    const [bounds] = all<{ head: number | null; first: string | null }>(
      `SELECT (SELECT MAX(sequence) FROM orchestration_events) AS head,
        (SELECT occurred_at FROM orchestration_events WHERE sequence > ? ORDER BY sequence LIMIT 1) AS first`,
      prunedThrough,
    );
    const head = bounds?.head ?? 0;
    const logStart = bounds?.first == null ? now : Date.parse(bounds.first);
    const windowStart = prunedThrough === 0 ? 0 : logStart;
    const resumes =
      all(
        `SELECT 1 FROM orchestration_v2_projection_runs
         WHERE json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL LIMIT 1`,
      ).length > 0;

    const waitsFrom = new Map(
      all<{ by: string; at: string }>(
        `SELECT json_extract(message.payload_json, '$.createdBy') AS "by",
           MIN(json_extract(run.payload_json, '$.requestedAt')) AS at
         FROM orchestration_v2_projection_runs AS run
         JOIN orchestration_v2_projection_messages AS message
           ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
         WHERE json_extract(run.payload_json, '$.nukoWaitsFor') IS NOT NULL GROUP BY 1`,
      ).map(({ by, at }) => [by, Date.parse(at)] as const),
    );
    const isFrom = (by: string, at: number) =>
      at >= (waitsFrom.get(by) ?? Number.POSITIVE_INFINITY);

    const machine: Machine = {
      now,
      rulesAt: (at) =>
        isFrom("user", at)
          ? "the owner runs next (#335)"
          : isFrom("agent", at)
            ? "agents choose to steer or queue"
            : "older",
      core,
      resumes,
      workedBetween: (model, from, to) =>
        all(
          `SELECT 1 FROM orchestration_v2_projection_runs
           WHERE status = 'completed' AND completed_at > ? AND completed_at <= ?
             AND provider_instance_id = ? AND json_extract(payload_json, '$.modelSelection.model') = ? LIMIT 1`,
          new Date(from).toISOString(),
          new Date(to).toISOString(),
          model.instanceId as string,
          model.model as string,
        ).length > 0,
    };

    const reports: Partial<Record<Flow, ReadonlyArray<FlowReport> | string>> = {};
    const explained: Array<Explained> = [];
    const threads = { read: 0, leftOut: 0 };
    const events = { read: 0, leftOut: 0 };
    const bots = all<{ id: string }>(
      `SELECT thread_id AS id FROM orchestration_v2_projection_threads
         WHERE json_type(payload_json, '$.botConfig') = 'object'
           AND json_extract(payload_json, '$.lineage.parentThreadId') IS NULL
           AND json_extract(payload_json, '$.botConfig.standbyOf') IS NULL AND updated_at >= ?`,
      new Date(since).toISOString(),
    )
      .map(({ id }) => id)
      .toSorted(evenSampleFirst);
    if (flows.includes("owner")) {
      const exact = new Tally(explain);
      const old = new Tally(explain);
      for (const bot of bots) {
        const [inLog] = all<{ count: number }>(
          `SELECT count(*) AS count FROM orchestration_events
           WHERE stream_id = ? AND aggregate_kind = 'thread' AND application_event_version = 2
             AND sequence > ? AND sequence <= ?`,
          bot,
          prunedThrough,
          head,
        );
        const count = inLog?.count ?? 0;
        if (performance.now() - started > seconds * 1000) {
          threads.leftOut += 1;
          events.leftOut += count;
          continue;
        }
        const log = readThread(db, bot, prunedThrough, head, windowStart);
        threads.read += 1;
        events.read += count;
        replayOwner(log, since, restarts, machine, exact);
        replayOldOwnerMessages(log, since, windowStart, machine, old);
      }
      explained.push(...exact.explained, ...old.explained);
      reports.owner = [exact.report("events"), old.report("rows")];
    }
    const fromRows = (flow: Flow, read: (tally: Tally) => void) => {
      if (!flows.includes(flow)) return;
      if (!hasMachine(`core_${flow}`)) {
        reports[flow] = "this core.wasm has no such machine yet";
        return;
      }
      const tally = new Tally(explain);
      read(tally);
      reports[flow] = [tally.report("kept")];
      explained.push(...tally.explained);
    };
    fromRows("wakes", (tally) => replayWakes(db, since, call, tally));
    fromRows("answers", (tally) => replayAnswers(db, since, bots, call, tally));
    if (flows.includes("work"))
      reports.work = "not compared: cards, open work and routines keep only their last state";
    return {
      days,
      exactHours: Math.round(Math.max(0, now - Math.max(logStart, since)) / 3_600_000),
      threads,
      events,
      milliseconds: Math.round(performance.now() - started),
      flows: reports,
      ...(explain === undefined ? {} : { explained }),
    };
  } finally {
    close();
  }
};

const BASIS: Record<Basis, string> = {
  events: "exact, from the event log",
  rows: "older days, from the rows as they are now",
  kept: "all days, from rows that are kept",
};

export const printed = (report: Report): string => {
  const lines = [
    `${report.days} days asked, ${report.exactHours} hours of them in the event log. ${report.threads.read} Bots and ${report.events.read} events read in ${(report.milliseconds / 1000).toFixed(1)} s.`,
  ];
  if (report.threads.leftOut > 0)
    lines.push(
      `Left out by the time limit: ${report.threads.leftOut} Bots with ${report.events.leftOut} events, an even sample.`,
    );
  for (const [flow, found] of Object.entries(report.flows)) {
    if (typeof found === "string") {
      lines.push("", `${flow}: ${found}`);
      continue;
    }
    for (const part of found) {
      const different = part.compared - part.equal;
      const skipped = Object.values(part.notComparable).reduce((sum, count) => sum + count, 0);
      lines.push(
        "",
        `${flow}, ${BASIS[part.basis]}: ${part.compared} compared, ${part.equal} equal, ${different} different, ${skipped} not comparable`,
      );
      if (part.guessedWant > 0)
        lines.push(
          `  ${part.guessedWant} waited without a recorded reason; read as "queued on purpose", so a wrong wait among them would not show`,
        );
      for (const [event, { compared, equal }] of Object.entries(part.byEvent).toSorted())
        lines.push(`  ${event}: ${equal} of ${compared} equal`);
      for (const [why, count] of Object.entries(part.notComparable))
        lines.push(`  not comparable, ${why}: ${count}`);
      for (const [judge, group] of Map.groupBy(
        part.differences,
        (difference) => difference.judge,
      )) {
        lines.push(`  ${judge}`);
        for (const difference of group) {
          lines.push(
            `    ${difference.count} x${difference.messages === undefined ? "" : ` (${difference.messages} different messages)`} ${difference.event}: core says "${difference.expected}", server did "${difference.recorded}"`,
            `      ${Object.entries(difference.decidedBy)
              .map(([name, value]) => `${name}=${value}`)
              .join(" ")}`,
            `      --explain ${difference.examples.join(",")}`,
          );
        }
      }
    }
  }
  if (report.explained?.length === 0) lines.push("", "No compared decision has such a reference.");
  for (const { reference, event, expected, recorded, judge, facts } of report.explained ?? [])
    lines.push(
      "",
      `${reference} ${event}: core says "${expected}", server did "${recorded}" (${judge})`,
      NodeUtil.inspect(facts, { depth: 8, breakLength: 160, maxArrayLength: 40 }),
    );
  return lines.join("\n");
};

const main = () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      db: { type: "string" },
      days: { type: "string", default: "14" },
      flow: { type: "string", default: "all" },
      json: { type: "string" },
      seconds: { type: "string", default: "300" },
      explain: { type: "string" },
      "explain-all": { type: "string" },
    },
  });
  const days = Number(values.days);
  const seconds = Number(values.seconds);
  const flows = values.flow === "all" ? FLOWS : FLOWS.filter((flow) => flow === values.flow);
  const ofEachKind = Number(values["explain-all"] ?? 0);
  if (
    values.db === undefined ||
    !(days > 0) ||
    !(seconds > 0) ||
    !(ofEachKind >= 0) ||
    flows.length === 0
  ) {
    console.error(USAGE);
    return 2;
  }
  const references = values.explain?.split(/[\s,]+/u).filter((reference) => reference !== "");
  const explain =
    references === undefined && ofEachKind === 0
      ? undefined
      : { references: references ?? [], ofEachKind };
  const report = replay({ db: values.db, days, seconds, flows, explain });
  if (values.json !== undefined)
    NodeFS.writeFileSync(values.json, `${JSON.stringify(report, null, 2)}\n`);
  console.log(printed(report));
  const differs = Object.values(report.flows).some(
    (found) => typeof found !== "string" && found.some(({ compared, equal }) => compared > equal),
  );
  return differs ? 1 : 0;
};

const OUR_MESSAGES = /^(?:There is no database|The core's )/u;

const withoutData = (error: unknown) => {
  if (!(error instanceof Error)) return "The replay failed.";
  const at = error.stack?.split("\n").find((line) => /^\s+at .*core-replay/u.test(line));
  return OUR_MESSAGES.test(error.message)
    ? error.message
    : `The replay failed: ${error.name}${at === undefined ? "" : ` ${at.trim()}`}`;
};

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(withoutData(error));
    process.exitCode = 2;
  }
}
