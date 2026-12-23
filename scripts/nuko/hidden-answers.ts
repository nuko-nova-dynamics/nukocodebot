// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone tooling that runs with Node built-ins only, on a machine without a checkout.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

const USAGE = `Finds finished Bot turns that came from something the owner wrote and whose answer never reached them.
Prints run ids and counts, never message text. Exits with 0 when there are none, 1 when there are, 2 on an error.

node scripts/nuko/hidden-answers.ts --since 2026-12-23T17:30 [--db <statev2.sqlite>]

--since is this machine's local time. The database is opened read-only.`;

const SETTLE_MS = 2 * 60_000;
const DELIVERIES_KEPT_MS = 6 * 24 * 60 * 60_000;

export interface HiddenAnswer {
  readonly bot: string;
  readonly runId: string;
  readonly endedAt: string;
  readonly why: "stored as private" | "never delivered";
  readonly sentToUser: boolean;
}

interface Links {
  readonly thread: string;
  readonly byOwner: boolean;
  readonly continued: string | null;
  readonly results: ReadonlyArray<string>;
  readonly answeredBy: ReadonlyArray<{ readonly run: string; readonly textGoesBack: boolean }>;
  readonly questions: ReadonlyArray<{ readonly from: string; readonly run: string }>;
  readonly unsent: ReadonlyArray<string>;
}

type Asked = (asker: string, answering: string) => ReadonlyArray<string>;

const RUNS = "orchestration_v2_projection_runs";
const MESSAGES = "orchestration_v2_projection_messages";
const ITEMS = "orchestration_v2_projection_turn_items";
const field = (table: string, path: string) => `json_extract(${table}.payload_json, '$.${path}')`;

export function hiddenAnswers(
  file: string,
  since: string,
  now: number,
): ReadonlyArray<HiddenAnswer> {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const query = <Row>(sql: string) => {
      const statement = db.prepare(sql);
      return (...values: ReadonlyArray<string>) =>
        statement.all(...values) as unknown as ReadonlyArray<Row>;
    };
    const iso = (at: number) => new Date(at).toISOString();

    const bots = new Map(
      query<{ id: string; title: string }>(`
        SELECT thread_id AS id, title FROM orchestration_v2_projection_threads AS bot
        WHERE ${field("bot", "botConfig.enabled")} = 1
          AND ${field("bot", "botConfig.standbyOf")} IS NULL
          AND ${field("bot", "lineage.parentThreadId")} IS NULL
          AND bot.deleted_at IS NULL AND bot.archived_at IS NULL
      `)().map((bot) => [bot.id, bot.title]),
    );

    const startedWorkflow = new Map<string, Array<string>>();
    if (
      query("PRAGMA table_info(nuko_bot_wakes)")().some(
        (column) => (column as { name: string }).name === "origin_run_id",
      )
    )
      for (const wake of query<{ batch: string; run: string }>(
        "SELECT batch_id AS batch, origin_run_id AS run FROM nuko_bot_wakes WHERE batch_id IS NOT NULL AND origin_run_id IS NOT NULL",
      )())
        startedWorkflow.set(wake.batch, [...(startedWorkflow.get(wake.batch) ?? []), wake.run]);

    const runningAt = query<{ run: string }>(`
      SELECT run_id AS run FROM ${RUNS} AS run
      WHERE thread_id = ? AND ${field("run", "startedAt")} <= ?
        AND (completed_at IS NULL OR completed_at >= ?)
      ORDER BY ordinal DESC LIMIT 1
    `);
    const turnAt = (thread: string, at: string) => runningAt(thread, at, at).map(({ run }) => run);

    const inputsOf = query<{
      thread: string;
      continued: string | null;
      message: string | null;
      at: string;
      byOwner: number;
      source: string | null;
      sender: string | null;
      answerBy: string | null;
      delegatedBy: string | null;
      background: string | null;
    }>(`
      SELECT run.thread_id AS thread,
        CASE WHEN COALESCE(${field("run", "restartBackgroundWorkOnly")}, 0) = 1 THEN NULL
          ELSE COALESCE(${field("run", "restartContinuationOfRunId")},
            ${field("run", "usageLimitContinuationOfRunId")},
            ${field("run", "manualContinuationOfRunId")}) END AS continued,
        input.message_id AS message, input.created_at AS at,
        ${field("input", "createdBy")} = 'user' AND ${field("input", "senderThreadId")} IS NULL
          AND ${field("input", "linkedSender")} IS NULL
          AND ${field("input", "scheduledTaskId")} IS NULL
          AND ${field("input", "idleCompaction")} IS NULL
          AND input.message_id NOT LIKE 'pre-compact-flush:%'
          AND input.message_id NOT LIKE 'idle-compact:%' AS byOwner,
        ${field("input", "creationSource")} AS source,
        CASE WHEN ${field("input", "nukoBotGroup")} IS NULL
          THEN ${field("input", "senderThreadId")} END AS sender,
        ${field("input", "nukoAnswerBy")} AS answerBy,
        ${field("input", "delegatedCompletion.parentRunId")} AS delegatedBy,
        CASE WHEN input.message_id = ${field("run", "userMessageId")}
          AND COALESCE(${field("input", "notification.outcome")}, 'updated') <> 'updated'
          THEN ${field("run", "backgroundContinuationOfRunId")} END AS background
      FROM ${RUNS} AS run
      LEFT JOIN ${MESSAGES} AS input
        ON input.thread_id = run.thread_id AND input.run_id = run.run_id AND input.role = 'user'
      WHERE run.run_id = ?
    `);
    const answeredCard = query(`
      SELECT 1 FROM ${ITEMS} AS item
      WHERE run_id = ? AND +type = 'user_input_request'
        AND ${field("item", "questionAnswer")} IS NOT NULL
        AND COALESCE(${field("item", "responseMode")}, '') <> 'message' LIMIT 1
    `);

    const read = new Map<string, Links>();
    const linksOf = (run: string): Links => {
      const known = read.get(run);
      if (known !== undefined) return known;
      const inputs = inputsOf(run);
      const thread = inputs[0]?.thread ?? "";
      const links: Links = {
        thread,
        byOwner: inputs.some((input) => input.byOwner === 1) || answeredCard(run).length > 0,
        continued: inputs[0]?.continued ?? null,
        results: inputs.flatMap(({ delegatedBy, background, message }) => [
          ...(delegatedBy === null ? [] : [delegatedBy]),
          ...(background === null ? [] : [background]),
          ...(startedWorkflow.get(message?.replace(/^bot-wake:/u, "") ?? "") ?? []),
        ]),
        answeredBy: inputs.flatMap(({ message, sender, source, at, answerBy }) => {
          const reply = /^nuko-bot-reply:(?:owner:)?(.+)$/u.exec(message ?? "")?.[1];
          if (reply?.endsWith(`:${thread}`) === true)
            return [{ run: reply.slice(0, -thread.length - 1), textGoesBack: false }];
          return sender !== null && source === "mcp" && bots.has(sender)
            ? turnAt(sender, at).map((sending) => ({
                run: sending,
                textGoesBack: answerBy !== "tool",
              }))
            : [];
        }),
        questions: inputs.flatMap(({ sender, source, at }) =>
          sender !== null && source === "mcp"
            ? turnAt(sender, at).map((run) => ({ from: sender, run }))
            : [],
        ),
        unsent: inputs.flatMap(
          ({ message }) =>
            /^nuko-list-only:shared-turn(?:-working)?:(.+)$/u.exec(message ?? "")?.[1] ?? [],
        ),
      };
      read.set(run, links);
      return links;
    };

    const resultsIn = (run: string, answers: Links["answeredBy"], asked: Asked) => [
      ...linksOf(run).results,
      ...answers.flatMap((answer) => asked(linksOf(run).thread, answer.run)),
    ];
    const cameFrom = (run: string, asked: Asked): ReadonlyArray<string> => {
      const { continued, answeredBy } = linksOf(run);
      return [...(continued === null ? [] : [continued]), ...resultsIn(run, answeredBy, asked)];
    };
    const walk = (
      start: ReadonlyArray<string>,
      before: (run: string) => ReadonlyArray<string>,
      visit: (run: string) => boolean,
    ) => {
      const seen = new Set<string>();
      const left = [...start];
      while (left.length > 0) {
        const run = left.pop()!;
        if (seen.has(run)) continue;
        seen.add(run);
        if (visit(run)) return true;
        left.push(...before(run));
      }
      return false;
    };
    const askers = new Map<string, ReadonlyArray<string>>();
    const origins = new Map<string, ReadonlyArray<string>>();
    const askedIn: Asked = (asker, answering) => {
      const keyOf = (by: string, turn: string) => `${by} ${turn}`;
      const open = [{ asker, answering }];
      const opened = new Set([keyOf(asker, answering)]);
      while (open.length > 0) {
        const current = open.at(-1)!;
        const key = keyOf(current.asker, current.answering);
        if (askers.has(key)) {
          open.pop();
          continue;
        }
        let complete = true;
        const asking = new Set<string>();
        const missing: Array<(typeof open)[number]> = [];
        const asked: Asked = (by, turn) => {
          const known = askers.get(keyOf(by, turn));
          if (known === undefined) complete = false;
          if (known === undefined && !opened.has(keyOf(by, turn)))
            missing.push({ asker: by, answering: turn });
          return known ?? [];
        };
        const answeredLater = (run: string) =>
          linksOf(run).unsent.flatMap((notice) =>
            notice.endsWith(`:${current.asker}`)
              ? [notice.slice(0, -current.asker.length - 1)]
              : [],
          );
        walk(
          [current.answering],
          (run) => {
            complete = true;
            const known = origins.get(run) ?? cameFrom(run, asked);
            if (complete) origins.set(run, known);
            return [...known, ...answeredLater(run)];
          },
          (run) => {
            for (const question of linksOf(run).questions)
              if (question.from === current.asker) asking.add(question.run);
            return missing.length > 0;
          },
        );
        const next = missing[0];
        if (next === undefined) askers.set(key, [...asking]);
        else {
          open.push(next);
          opened.add(keyOf(next.asker, next.answering));
        }
      }
      return askers.get(keyOf(asker, answering)) ?? [];
    };
    const isForOwner = (run: string) => {
      const seen = new Set<string>();
      for (let turn: string | null = run; turn !== null && !seen.has(turn);) {
        seen.add(turn);
        const { byOwner, answeredBy, continued }: Links = linksOf(turn);
        const results = resultsIn(
          turn,
          answeredBy.filter((answer) => !answer.textGoesBack),
          askedIn,
        );
        if (
          byOwner ||
          walk(
            results,
            (from) => cameFrom(from, askedIn),
            (from) => linksOf(from).byOwner,
          )
        )
          return true;
        turn = continued;
      }
      return false;
    };

    return query<{
      thread: string;
      runId: string;
      endedAt: string;
      private: number;
      sentToUser: number;
    }>(`
      SELECT * FROM (
        SELECT run.thread_id AS thread, run.run_id AS runId, run.completed_at AS endedAt,
          ${field("run", "nukoVisibility")} = 'private' AS private,
          CASE WHEN delivery.delivery_id IS NULL THEN run.completed_at >= ?
            ELSE delivery.thread_delivered_at IS NULL END AS undelivered,
          EXISTS (SELECT 1 FROM ${ITEMS} AS item
            WHERE item.run_id = run.run_id AND +item.type = 'dynamic_tool'
              AND item.status = 'completed'
              AND ${field("item", "toolName")} LIKE '%send_to_user') AS sentToUser
        FROM ${RUNS} AS run
        LEFT JOIN nuko_user_delivery_outbox AS delivery
          ON delivery.delivery_id = 'turn_reply:' || run.thread_id || ':' || run.run_id
        WHERE run.status = 'completed' AND run.requested_at >= ? AND run.completed_at < ?
          AND ${field("run", "nukoVisibility")} IS NOT NULL
          AND EXISTS (SELECT 1 FROM ${ITEMS} AS item
            WHERE item.run_id = run.run_id AND +item.type = 'assistant_message'
              AND item.status = 'completed'
              AND COALESCE(${field("item", "phase")}, 'final_answer') = 'final_answer'
              AND COALESCE(${field("item", "delivery")}, '') <> 'async'
              AND (${field("item", "textOmitted")} = 1 OR trim(${field("item", "text")}) <> ''))
      ) WHERE private = 1 OR undelivered = 1 ORDER BY endedAt
    `)(iso(now - DELIVERIES_KEPT_MS), since, iso(now - SETTLE_MS)).flatMap((turn) => {
      const bot = bots.get(turn.thread);
      return bot === undefined || !isForOwner(turn.runId)
        ? []
        : [
            {
              bot,
              runId: turn.runId,
              endedAt: turn.endedAt,
              why:
                turn.private === 1 ? ("stored as private" as const) : ("never delivered" as const),
              sentToUser: turn.sentToUser === 1,
            },
          ];
    });
  } finally {
    db.close();
  }
}

function main() {
  const { values } = NodeUtil.parseArgs({
    options: { since: { type: "string" }, db: { type: "string" } },
  });
  const since = Date.parse(values.since ?? "");
  if (Number.isNaN(since)) {
    console.error(USAGE);
    return 2;
  }
  const file = values.db ?? NodePath.join(NodeOS.homedir(), ".nuko", "userdata", "statev2.sqlite");
  const hidden = hiddenAnswers(file, new Date(since).toISOString(), Date.now());
  if (hidden.length === 0) {
    console.log("none");
    return 0;
  }
  console.log(`${hidden.length} finished turns for the owner never reached them:`);
  for (const [bot, turns] of Map.groupBy(hidden, (turn) => turn.bot)) {
    console.log(`\n${bot}: ${turns.length}`);
    for (const { endedAt, runId, why, sentToUser } of turns)
      console.log(`  ${endedAt}  ${runId}  ${why}${sentToUser ? ", also used send_to_user" : ""}`);
  }
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
