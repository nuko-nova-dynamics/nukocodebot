// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone tooling that runs with plain node.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const USAGE = `Checks from the event log alone what became of the messages the owner wrote to a Bot.
It uses no code of the server or its core. Prints counts, reasons and references. Never a text, a title, a name or an id.

node scripts/nuko/line-check.ts --db <copy of state.sqlite> [--hours 24] [--until <ISO time>] [--explain <reference>,<reference>]

Reads a copy without its -wal file. Exits with 0 when nothing is unexplained since the core is on, 1 when something is, 2 on an error.`;

const MINUTE = 60_000;
const ARRIVED_TOGETHER_MS = 1_000;
const MAY_WAIT_IDLE_MS = 3 * MINUTE;
const OVERNIGHT_MS = 6 * 60 * MINUTE;
const ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);
const TAKES_BACK = new Set(["queued-run.cancel", "queued-run.edit", "thread.rollback"]);
const STOPS = new Set(["run.interrupt", "thread.stop"]);
const NAMES_ONE = new Set(["queued-message.promote-to-steer", "queued-run.start"]);
const CHANGES_THE_ORDER = new Set([...NAMES_ONE, "queued-run.reorder"]);
const JOINS = new Set(["steer", "promoted_queued_to_steer"]);
const CORE_JOIN = "command:core-join:";
const CHIEF_CARD = "nuko-chief-question:";
const CARD_ANSWER = "nuko-question-answer:";

interface Run {
  readonly id: string;
  readonly status: string;
  readonly message: string;
  readonly model: string;
  readonly held: boolean;
  readonly waitsFor: string | null;
  readonly ownTurn: boolean;
  readonly nextTurn: boolean;
  readonly goesOn: boolean;
  readonly workspaceHeld: boolean;
  readonly inLine: boolean;
  readonly joinsWhenReady: boolean;
  readonly attempt: string | null;
  readonly position: number;
}
interface Message {
  readonly id: string;
  readonly isOwners: boolean;
  readonly isMaintenance: boolean;
  readonly at: number;
  readonly by: string;
  readonly attachments: number;
  readonly isCommand: boolean;
}
interface Item {
  readonly message: string | null;
  readonly run: string | null;
  readonly status: string;
  readonly intent: string | null;
}
interface Turn {
  readonly id: string;
  readonly attempt: string;
  readonly ran: boolean;
}
type Row = { readonly sequence: number; readonly at: number; readonly command: string | null } & (
  | { readonly kind: "run"; readonly value: Run }
  | { readonly kind: "message"; readonly value: Message }
  | { readonly kind: "item"; readonly value: Item }
  | { readonly kind: "turn"; readonly value: Turn }
  | { readonly kind: "life"; readonly value: { readonly isOver: boolean } }
);

export interface Finding {
  readonly what: string;
  readonly reference: string;
  readonly withTheCore: boolean;
  readonly facts: Record<string, string | number | boolean>;
}
export interface Waiting {
  readonly reference: string;
  readonly by: string;
  readonly hours: number;
  readonly held: boolean;
}
export interface LineReport {
  readonly hours: number;
  readonly bots: number;
  readonly ownersMessages: number;
  readonly becameOfThem: Record<string, number>;
  readonly wentBefore: Record<string, number>;
  readonly unexplained: ReadonlyArray<Finding>;
  readonly coreHours: number | undefined;
  readonly placedByTheCore: number;
  readonly notPlacedByTheCore: number;
  readonly notInTheCoresLine: ReadonlyArray<Waiting>;
  readonly timelines: ReadonlyArray<string>;
  readonly seen: {
    readonly restarts: number;
    readonly failedTurns: number;
    readonly usageLimits: number;
    readonly stops: number;
    readonly waitedOvernight: number;
  };
}

const referenceOf = (id: string) =>
  NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 12);
const seconds = (ms: number) => Math.round(ms / 1000);
const add = (counts: Record<string, number>, name: string) => {
  counts[name] = (counts[name] ?? 0) + 1;
};

const RUN_FIELDS = `json_object(
  'id', json_extract(payload_json, '$.id'),
  'status', json_extract(payload_json, '$.status'),
  'message', json_extract(payload_json, '$.userMessageId'),
  'model', json_extract(payload_json, '$.providerInstanceId') || ' ' || coalesce(json_extract(payload_json, '$.modelSelection.model'), ''),
  'held', json_extract(payload_json, '$.queueHeld') IS 1,
  'waitsFor', json_extract(payload_json, '$.nukoWaitsFor'),
  'nextTurn', json_extract(payload_json, '$.nukoOwnTurnFrom') IS NOT NULL,
  'ownTurn', json_extract(payload_json, '$.nukoOwnTurnFrom') IS NOT NULL
    OR (json_extract(payload_json, '$.nukoWaitsFor') IS NULL
      AND json_extract(payload_json, '$.steerWhenReadyRunId') IS NULL
      AND json_extract(payload_json, '$.userMessageId') NOT LIKE '${CARD_ANSWER}%'),
  'goesOn', coalesce(json_extract(payload_json, '$.restartContinuationOfRunId'),
    json_extract(payload_json, '$.usageLimitContinuationOfRunId'),
    json_extract(payload_json, '$.manualContinuationOfRunId'),
    json_extract(payload_json, '$.backgroundContinuationOfRunId')) IS NOT NULL,
  'workspaceHeld', json_extract(payload_json, '$.nukoWorkspaceHeld') IS 1,
  'inLine', json_extract(payload_json, '$.nukoInLine') IS 1,
  'joinsWhenReady', json_extract(payload_json, '$.steerWhenReadyRunId') IS NOT NULL,
  'attempt', json_extract(payload_json, '$.activeAttemptId'),
  'position', coalesce(json_extract(payload_json, '$.queuePosition'), json_extract(payload_json, '$.ordinal'), 0))`;
const MESSAGE_FIELDS = `json_object(
  'id', json_extract(payload_json, '$.id'),
  'isOwners', json_extract(payload_json, '$.createdBy') IS 'user'
    AND json_extract(payload_json, '$.creationSource') IS NOT 'server'
    AND json_type(payload_json, '$.scheduledTaskId') IS NULL
    AND json_type(payload_json, '$.context.guest') IS NULL
    AND json_type(payload_json, '$.senderThreadId') IS NULL
    AND json_type(payload_json, '$.linkedSender') IS NULL
    AND json_type(payload_json, '$.nukoBotGroup') IS NULL,
  'isMaintenance', json_type(payload_json, '$.idleCompaction') IS NOT NULL,
  'by', CASE
    WHEN json_extract(payload_json, '$.id') LIKE '${CARD_ANSWER}%' THEN 'the answer to a card'
    WHEN json_extract(payload_json, '$.id') LIKE '${CHIEF_CARD}%' THEN 'a card for the chief'
    WHEN json_type(payload_json, '$.delegatedCompletion') IS NOT NULL THEN 'a finished task'
    WHEN json_type(payload_json, '$.notification') IS NOT NULL THEN 'a notice: ' || coalesce(json_extract(payload_json, '$.notification.source.kind'), '')
    WHEN json_type(payload_json, '$.scheduledTaskId') IS NOT NULL THEN 'a scheduled task'
    WHEN json_type(payload_json, '$.linkedSender') IS NOT NULL THEN 'an agent on another machine'
    WHEN json_type(payload_json, '$.senderThreadId') IS NOT NULL THEN 'an agent'
    WHEN json_extract(payload_json, '$.creationSource') IS 'server' THEN 'the server'
    WHEN json_extract(payload_json, '$.createdBy') IS 'user' THEN 'typed by the owner'
    ELSE 'something else' END,
  'attachments', coalesce(json_array_length(payload_json, '$.attachments'), 0),
  'isCommand', substr(ltrim(coalesce(json_extract(payload_json, '$.text'), '')), 1, 1) IS '/',
  'at', json_extract(payload_json, '$.createdAt'))`;
const ITEM_FIELDS = `json_object(
  'message', json_extract(payload_json, '$.messageId'),
  'run', json_extract(payload_json, '$.runId'),
  'status', json_extract(payload_json, '$.status'),
  'intent', json_extract(payload_json, '$.inputIntent'))`;
const TURN_FIELDS = `json_object(
  'id', json_extract(payload_json, '$.id'),
  'attempt', json_extract(payload_json, '$.runAttemptId'),
  'ran', json_extract(payload_json, '$.status') IS NOT 'pending' AND json_extract(payload_json, '$.promptDropped') IS NOT 1)`;
const LIFE_EVENTS = "'thread.archived', 'thread.unarchived', 'thread.deleted'";
const LIFE_FIELDS = `json_object('isOver', event_type IN ('thread.archived', 'thread.deleted'))`;
const LOG = `
  SELECT sequence, occurred_at AS at, command_id AS command,
    CASE WHEN event_type IN ('run.created', 'run.updated') THEN 'run'
      WHEN event_type = 'message.updated' THEN 'message'
      WHEN event_type = 'provider-turn.updated' THEN 'turn'
      WHEN event_type IN (${LIFE_EVENTS}) THEN 'life' ELSE 'item' END AS kind,
    CASE WHEN event_type IN ('run.created', 'run.updated') THEN ${RUN_FIELDS}
      WHEN event_type = 'message.updated' THEN ${MESSAGE_FIELDS}
      WHEN event_type = 'provider-turn.updated' THEN ${TURN_FIELDS}
      WHEN event_type IN (${LIFE_EVENTS}) THEN ${LIFE_FIELDS} ELSE ${ITEM_FIELDS} END AS fields
  FROM orchestration_events
  WHERE stream_id = ? AND aggregate_kind = 'thread' AND application_event_version = 2
    AND occurred_at <= ?
    AND (event_type IN ('run.created', 'run.updated', 'provider-turn.updated', ${LIFE_EVENTS})
      OR (event_type = 'message.updated' AND json_extract(payload_json, '$.role') = 'user')
      OR (event_type = 'turn-item.updated' AND json_extract(payload_json, '$.type') IN ('user_message', 'notification')))
  ORDER BY sequence`;

const openCopy = (file: string) => {
  const url = NodeURL.pathToFileURL(NodePath.resolve(file));
  url.searchParams.set("immutable", "1");
  return new NodeSqlite.DatabaseSync(url, { readOnly: true });
};

export const checkLine = (
  db: NodeSqlite.DatabaseSync,
  {
    hours,
    until,
    explain = [],
  }: {
    readonly hours: number;
    readonly until: number;
    readonly explain?: ReadonlyArray<string>;
  },
): LineReport => {
  const all = <Fields>(sql: string, ...values: ReadonlyArray<string>) =>
    db.prepare(sql).all(...values) as unknown as ReadonlyArray<Fields>;
  const from = until - hours * 60 * MINUTE;
  const isIn = (at: number) => at >= from && at <= until;
  const commands = new Map(
    all<{ id: string; type: string }>(
      `SELECT command_id AS id, command_type AS type FROM orchestration_command_receipts
       WHERE aggregate_kind = 'thread' AND status = 'accepted'`,
    ).map(({ id, type }) => [id, type]),
  );
  const bots = all<{ id: string; isOver: number }>(
    `SELECT thread_id AS id, coalesce(archived_at <= ?1, 0) OR coalesce(deleted_at <= ?1, 0) AS isOver
     FROM orchestration_v2_projection_threads
     WHERE json_type(payload_json, '$.botConfig') = 'object'
       AND json_extract(payload_json, '$.botConfig.standbyOf') IS NULL
       AND json_extract(payload_json, '$.lineage.parentThreadId') IS NULL`,
    new Date(until).toISOString(),
  );
  const becameOfThem: Record<string, number> = {};
  const wentBefore: Record<string, number> = {};
  const found: Array<Omit<Finding, "withTheCore"> & { readonly at: number }> = [];
  const placed: Array<{ readonly at: number; readonly byTheCore: boolean }> = [];
  const timelines: Array<string> = [];
  const seen = { restarts: 0, failedTurns: 0, usageLimits: 0, stops: 0, waitedOvernight: 0 };
  let ownersMessages = 0;
  const notInTheCoresLine: Array<Waiting> = [];

  for (const { id: bot, isOver: isOverInTheEnd } of bots) {
    const log = all<{
      sequence: number;
      at: string;
      command: string | null;
      kind: Row["kind"];
      fields: string;
    }>(LOG, bot, new Date(until).toISOString()).map(({ at, kind, fields, ...row }) => {
      const value = JSON.parse(fields) as Record<string, unknown>;
      for (const name of [
        "held",
        "ownTurn",
        "nextTurn",
        "isOver",
        "goesOn",
        "workspaceHeld",
        "inLine",
        "ran",
        "isOwners",
        "isMaintenance",
        "joinsWhenReady",
        "isCommand",
      ])
        if (name in value) value[name] = value[name] === 1;
      if (kind === "message") value.at = Date.parse(value.at as string);
      return { ...row, at: Date.parse(at), kind, value } as unknown as Row;
    });
    const firstChange = log.find((row) => row.kind === "life");
    let isOver = firstChange?.kind === "life" ? !firstChange.value.isOver : isOverInTheEnd === 1;
    const runs = new Map<string, Run>();
    const messages = new Map<string, Message>();
    const items = new Map<string, Item>();
    const waitsSince = new Map<string, number>();
    const idleSince = new Map<string, number>();
    const readIn = new Map<string, Map<string, boolean>>();
    const attemptsOf = new Map<string, Set<string>>();
    const turnsOf = new Map<string, Map<string, boolean>>();
    const movedAhead = new Set<string>();
    const created: Array<{ readonly at: number; readonly run: Run }> = [];
    const lastCommand = new Map<string, string | null>();
    const waiting = () => [...runs.values()].filter(({ status }) => status === "queued");
    const hasRun = (run: string) =>
      [...(attemptsOf.get(run) ?? [])].some((id) =>
        [...(turnsOf.get(id)?.values() ?? [])].includes(true),
      );
    const turnsThatRead = (message: string) =>
      [...(readIn.get(message) ?? [])]
        .filter(([run, joined]) => joined || hasRun(run))
        .map(([run]) => run);
    const order = () =>
      waiting()
        .toSorted((left, right) => left.position - right.position)
        .map(({ message }) => message);
    const pairsAhead = (line: ReadonlyArray<string>) =>
      line.flatMap((first, index) => line.slice(index + 1).map((second) => `${first} ${second}`));
    const active = () => [...runs.values()].find(({ status }) => ACTIVE.has(status));
    const report = (what: string, message: string, at: number, facts: Finding["facts"] = {}) =>
      found.push({
        what,
        at,
        reference: referenceOf(message),
        facts: { "hours before the end": Math.round((until - at) / 360_000) / 10, ...facts },
      });

    const goes = (row: Row, message: string, how: "started a turn" | "joined a turn", run: Run) => {
      const mover = messages.get(message);
      for (const other of waiting()) {
        const passed = messages.get(other.message);
        if (passed?.isOwners !== true || other.held || passed.id === message) continue;
        if (mover?.isOwners === true && mover.at <= passed.at) continue;
        const mayJoinPastOne =
          mover?.isOwners === true || (message.startsWith(CHIEF_CARD) && !other.nextTurn);
        const command = row.command ?? "";
        const isNamed =
          NAMES_ONE.has(commands.get(command) ?? "") && !command.startsWith(CORE_JOIN);
        const reason =
          row.at - passed.at <= ARRIVED_TOGETHER_MS
            ? "both came at the same moment"
            : run.goesOn
              ? "a cut turn went on first"
              : mover?.isMaintenance === true
                ? "the Bot tidied up its memory first"
                : isNamed
                  ? "somebody sent the other one now"
                  : movedAhead.has(`${message} ${passed.id}`)
                    ? "somebody moved the other one ahead"
                    : other.waitsFor === "limit"
                      ? "the earlier one waits for a usage limit"
                      : other.workspaceHeld
                        ? "the earlier one waits for its files"
                        : how === "joined a turn" && other.ownTurn && mayJoinPastOne
                          ? "the owner's was queued for a turn of its own"
                          : undefined;
        if (!isIn(row.at)) continue;
        if (reason !== undefined) {
          add(wentBefore, reason);
          continue;
        }
        report("another message went before one of the owner's", passed.id, row.at, {
          "it came":
            mover === undefined
              ? "at an unknown time"
              : mover.at === passed.at
                ? "at the same moment"
                : mover.at > passed.at
                  ? "later"
                  : "earlier",
          "it is": message.startsWith(CHIEF_CARD)
            ? "a card for the chief"
            : mover?.isOwners === true
              ? "the owner's too"
              : "from somebody else",
          how,
          "seconds the owner's had waited": seconds(row.at - passed.at),
        });
      }
    };
    const endIdle = (message: string, at: number) => {
      const since = idleSince.get(message);
      idleSince.delete(message);
      if (since === undefined || at - since <= MAY_WAIT_IDLE_MS || !isIn(at)) return;
      if (messages.get(message)?.isOwners === true)
        report("one of the owner's waited although the Bot was free", message, at, {
          "seconds it waited like that": seconds(at - since),
        });
    };
    const noteIdle = (at: number) => {
      const isIdle = active() === undefined;
      for (const run of waiting()) {
        const isStuck =
          isIdle && !isOver && !run.held && !run.workspaceHeld && run.waitsFor !== "limit";
        if (!isStuck) endIdle(run.message, at);
        else if (!idleSince.has(run.message)) idleSince.set(run.message, at);
      }
    };

    let orderBefore: ReadonlyArray<string> = [];
    for (const [index, row] of log.entries()) {
      const changesTheOrder =
        CHANGES_THE_ORDER.has(commands.get(row.command ?? "") ?? "") &&
        row.command?.startsWith(CORE_JOIN) !== true;
      if (changesTheOrder && log[index - 1]?.command !== row.command) orderBefore = order();
      if (row.kind === "life") isOver = row.value.isOver;
      else if (row.kind === "turn") {
        const { id, attempt, ran } = row.value;
        turnsOf.set(attempt, (turnsOf.get(attempt) ?? new Map<string, boolean>()).set(id, ran));
      } else if (row.kind === "message") {
        if (!messages.has(row.value.id)) messages.set(row.value.id, row.value);
      } else if (row.kind === "item") {
        const { message, run: runId, status, intent } = row.value;
        if (message === null || runId === null) continue;
        const before = items.get(message);
        const run = runs.get(runId);
        items.set(message, row.value);
        lastCommand.set(message, row.command);
        if (before?.run !== runId && JOINS.has(intent ?? "") && run !== undefined)
          goes(row, message, "joined a turn", run);
        if (status === "completed")
          readIn.set(
            message,
            (readIn.get(message) ?? new Map<string, boolean>()).set(runId, JOINS.has(intent ?? "")),
          );
      } else {
        const before = runs.get(row.value.id);
        const run = row.value;
        if (before === undefined && !run.goesOn) created.push({ at: row.at, run });
        runs.set(run.id, run);
        if (run.attempt !== null)
          attemptsOf.set(run.id, (attemptsOf.get(run.id) ?? new Set<string>()).add(run.attempt));
        const begins =
          ACTIVE.has(run.status) && (before === undefined || before.status === "queued");
        if (run.status === "queued") {
          if (!waitsSince.has(run.message)) waitsSince.set(run.message, row.at);
        } else {
          const since = waitsSince.get(run.message);
          waitsSince.delete(run.message);
          endIdle(run.message, row.at);
          if (since !== undefined && row.at - since >= OVERNIGHT_MS && isIn(row.at))
            seen.waitedOvernight += 1;
        }
        if (begins) goes(row, run.message, "started a turn", run);
        if (before?.status !== run.status && isIn(row.at)) {
          if (run.status === "failed") seen.failedTurns += 1;
          if (run.status === "interrupted" && STOPS.has(commands.get(row.command ?? "") ?? ""))
            seen.stops += 1;
        }
        lastCommand.set(run.id, row.command);
      }
      if (changesTheOrder && log[index + 1]?.command !== row.command) {
        const wasAhead = new Set(pairsAhead(orderBefore));
        for (const pair of pairsAhead(order())) {
          if (wasAhead.has(pair)) continue;
          movedAhead.add(pair);
          movedAhead.delete(pair.split(" ").toReversed().join(" "));
        }
      }
      noteIdle(row.at);
    }

    for (const { at, run } of created)
      if (messages.get(run.message)?.isMaintenance === false)
        placed.push({ at, byTheCore: run.inLine });
    for (const message of messages.values())
      if (explain.includes(referenceOf(message.id)))
        timelines.push(timelineOf(message, log, messages, commands));
    const now = active();
    for (const run of waiting()) {
      const message = messages.get(run.message);
      if (!run.inLine)
        notInTheCoresLine.push({
          reference: referenceOf(run.message),
          by: message?.by ?? "written before the log begins",
          hours: Math.round((until - (message?.at ?? from)) / 360_000) / 10,
          held: run.held,
        });
    }
    for (const message of messages.values()) {
      if (!message.isOwners || !isIn(message.at)) continue;
      ownersMessages += 1;
      const item = items.get(message.id);
      const own = [...runs.values()].filter((run) => run.message === message.id);
      const queued = own.find(({ status }) => status === "queued");
      const took = turnsThatRead(message.id);
      if (took.length > 1)
        report("one of the owner's was read in more than one turn", message.id, message.at, {
          turns: took.length,
        });
      const cancelledBy =
        commands.get(lastCommand.get(own.at(-1)?.id ?? "") ?? "") ??
        commands.get(lastCommand.get(message.id) ?? "") ??
        "";
      const became =
        queued !== undefined
          ? queued.held
            ? "waits: held by a Stop or a failed turn"
            : now !== undefined
              ? "waits: a turn runs"
              : queued.waitsFor === "limit"
                ? "waits: for a usage limit"
                : queued.workspaceHeld
                  ? "waits: for its files"
                  : isOver
                    ? "waits: the Bot is archived"
                    : until - (idleSince.get(message.id) ?? until) <= MAY_WAIT_IDLE_MS
                      ? "waits: its turn comes next"
                      : undefined
          : item?.status === "completed" && took.includes(item.run ?? "")
            ? "read"
            : now !== undefined && item?.run === now.id
              ? "on its way into the running turn"
              : TAKES_BACK.has(cancelledBy)
                ? "taken back"
                : STOPS.has(cancelledBy)
                  ? "ended with a Stop"
                  : undefined;
      if (became !== undefined) add(becameOfThem, became);
      else
        report(
          queued === undefined
            ? "one of the owner's was not read and does not wait"
            : "one of the owner's waits and nothing holds it",
          message.id,
          message.at,
          {
            "how it ended": item?.status ?? "no turn knows it",
            "its last turn": own.at(-1)?.status ?? "none",
          },
        );
    }
  }
  seen.usageLimits = Number(
    all<{ count: number }>(
      `SELECT count(*) AS count FROM orchestration_events
       WHERE event_type = 'turn-item.updated' AND occurred_at >= ? AND occurred_at <= ?
         AND json_extract(payload_json, '$.type') = 'error'
         AND json_extract(payload_json, '$.failure.class') = 'usage_limit'`,
      new Date(from).toISOString(),
      new Date(until).toISOString(),
    )[0]?.count ?? 0,
  );
  seen.restarts = all<{ at: string }>(
    `SELECT updated_at AS at FROM orchestration_v2_projection_metadata
     WHERE projection_name LIKE 'event-log-run:%' AND last_sequence > 0`,
  ).filter(({ at }) => isIn(Date.parse(at))).length;
  const coreSince = placed
    .filter(({ byTheCore }) => byTheCore)
    .reduce((first, { at }) => Math.min(first, at), Number.POSITIVE_INFINITY);
  const sinceThen = placed.filter(({ at }) => at >= coreSince && isIn(at));
  const unexplained = found.map(({ at, ...finding }): Finding => ({
    ...finding,
    withTheCore: at >= coreSince,
  }));
  return {
    hours,
    coreHours:
      coreSince === Number.POSITIVE_INFINITY
        ? undefined
        : Math.round((until - Math.max(coreSince, from)) / 360_000) / 10,
    placedByTheCore: sinceThen.filter(({ byTheCore }) => byTheCore).length,
    notPlacedByTheCore: sinceThen.filter(({ byTheCore }) => !byTheCore).length,
    timelines,
    bots: bots.length,
    ownersMessages,
    becameOfThem,
    wentBefore,
    unexplained,
    notInTheCoresLine,
    seen,
  };
};

const timelineOf = (
  about: Message,
  log: ReadonlyArray<Row>,
  messages: ReadonlyMap<string, Message>,
  commands: ReadonlyMap<string, string>,
) => {
  const names = new Map<string, string>();
  const turn = (id: string | null) => {
    if (id === null) return "no turn";
    if (!names.has(id)) names.set(id, `turn ${names.size + 1}`);
    return names.get(id)!;
  };
  const who = (id: string | null) =>
    id === null
      ? "a notice without a message"
      : id === about.id
        ? "IT"
        : `${referenceOf(id).slice(0, 4)} (${messages.get(id)?.by ?? "from before the log"})`;
  const runs = new Map<string, Run>();
  const lines: Array<string> = [];
  let hasBegun = false;
  for (const row of log) {
    const before = row.kind === "run" ? runs.get(row.value.id) : undefined;
    if (row.kind === "run") runs.set(row.value.id, row.value);
    const isAboutIt = (row.kind === "run" || row.kind === "item") && row.value.message === about.id;
    if ((hasBegun && !isAboutIt) || row.at < about.at - MINUTE) continue;
    const command = commands.get(row.command ?? "");
    const by = command === undefined ? "" : ` [${command}]`;
    const say = (text: string) =>
      lines.push(
        `  ${seconds(row.at - about.at) >= 0 ? "+" : ""}${seconds(row.at - about.at)} s  ${text}${by}`,
      );
    if (row.kind === "message" && row.value.at === row.at) say(`${who(row.value.id)} arrives`);
    if (row.kind === "item")
      say(
        `${who(row.value.message)} is ${row.value.status} in ${turn(row.value.run)} as ${row.value.intent ?? "a notice"}`,
      );
    if (row.kind === "run") {
      const run = row.value;
      const isSame =
        before?.status === run.status &&
        before.held === run.held &&
        before.waitsFor === run.waitsFor &&
        before.position === run.position;
      if (!isSame)
        say(
          `${turn(run.id)} of ${who(run.message)}: ${run.status}${
            run.status === "queued"
              ? ` at place ${run.position}${run.held ? ", held" : ""}${run.ownTurn ? ", wants its own turn" : ""}${run.joinsWhenReady ? ", joins when the turn is ready" : ""}, waits for ${run.waitsFor ?? "nothing recorded"}`
              : run.goesOn
                ? ", goes on with a cut turn"
                : ""
          }`,
        );
      if (isAboutIt && run.status !== "queued") hasBegun = true;
    }
    if (row.kind === "item" && isAboutIt && row.value.status === "completed") hasBegun = true;
  }
  const own = [...runs.values()].find(({ message }) => message === about.id);
  const models = new Set([...runs.values()].slice(-40).map(({ model }) => model));
  return [
    `${referenceOf(about.id)}: ${about.by}, ${about.attachments} attachments, ${about.isCommand ? "starts with /" : "no command"}, ${models.size} models among the last turns, its own model is ${own === undefined || [...runs.values()].filter(({ model }) => model === own.model).length > 1 ? "one that other turns use" : "used by no other turn"}`,
    ...lines.slice(0, 120),
  ].join("\n");
};

const listed = (counts: Record<string, number>) =>
  Object.entries(counts)
    .toSorted(([, left], [, right]) => right - left)
    .map(([name, count]) => `  ${count} x ${name}`);

const findingsOf = (title: string, findings: ReadonlyArray<Finding>) => [
  `${title}: ${new Set(findings.map(({ reference }) => reference)).size} messages, ${findings.length} times`,
  ...findings.map(
    ({ what, reference, facts }) =>
      `  ${reference} ${what}; ${Object.entries(facts)
        .map(([name, value]) => `${name}: ${value}`)
        .join("; ")}`,
  ),
];

export const printed = (report: LineReport) =>
  [
    `The last ${report.hours} hours of ${report.bots} Bots: ${report.ownersMessages} messages of the owner's.`,
    report.coreHours === undefined
      ? "THE CORE WAS NOT ON in these hours."
      : `THE CORE WAS ON for the last ${report.coreHours} of these hours. Since then it placed ${report.placedByTheCore} messages, and ${report.notPlacedByTheCore} came past it.`,
    "What became of them:",
    ...listed(report.becameOfThem),
    "Another message went before one of the owner's, with a reason:",
    ...(Object.keys(report.wentBefore).length === 0 ? ["  never"] : listed(report.wentBefore)),
    ...findingsOf(
      "UNEXPLAINED with the core",
      report.unexplained.filter(({ withTheCore }) => withTheCore),
    ),
    ...findingsOf(
      "Unexplained before the core was on",
      report.unexplained.filter(({ withTheCore }) => !withTheCore),
    ),
    `Messages that wait and were never in the core's line: ${report.notInTheCoresLine.length}`,
    ...report.notInTheCoresLine.map(
      ({ reference, by, hours, held }) =>
        `  ${reference} ${by}, ${hours} hours old${held ? ", held" : ""}`,
    ),
    `In these hours: ${report.seen.restarts} restarts, ${report.seen.failedTurns} failed turns, ${report.seen.usageLimits} usage limits, ${report.seen.stops} Stops, ${report.seen.waitedOvernight} messages that waited 6 hours or more.`,
    ...report.timelines.flatMap((timeline) => ["", timeline]),
  ].join("\n");

const main = () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      db: { type: "string" },
      hours: { type: "string", default: "24" },
      until: { type: "string" },
      explain: { type: "string", default: "" },
    },
  });
  const hours = Number(values.hours);
  if (values.db === undefined || !(hours > 0)) {
    console.error(USAGE);
    return 2;
  }
  const db = openCopy(values.db);
  try {
    const [last] = db
      .prepare("SELECT occurred_at AS at FROM orchestration_events ORDER BY sequence DESC LIMIT 1")
      .all() as unknown as ReadonlyArray<{ readonly at: string }>;
    const until = Date.parse(values.until ?? last?.at ?? "");
    if (!Number.isFinite(until)) throw new Error("The log is empty or --until is not a time.");
    const explain = values.explain.split(",").filter((reference) => reference !== "");
    const report = checkLine(db, { hours, until, explain });
    console.log(printed(report));
    return report.unexplained.some(({ withTheCore }) => withTheCore) ? 1 : 0;
  } finally {
    db.close();
  }
};

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : "It failed.");
    process.exitCode = 2;
  }
}
