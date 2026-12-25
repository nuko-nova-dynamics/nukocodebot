import type * as NodeSqlite from "node:sqlite";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { coreMachine } from "../../apps/server/src/nuko/core/core.ts";
import type { Counter } from "./core-replay-tally.ts";

export type Call = (exportName: string, input: unknown) => unknown;

const ask = (exportName: string, input: unknown) =>
  Effect.runSync(Effect.result(coreMachine(exportName, Schema.Unknown, Schema.Unknown)(input)));

export const hasMachine = (exportName: string) => {
  const answer = ask(exportName, {});
  return Result.isSuccess(answer) || answer.failure.code !== "load";
};

export const callCore: Call = (exportName, input) => {
  const answer = ask(exportName, input);
  return Result.isSuccess(answer) ? answer.success : undefined;
};

const RUNS = "orchestration_v2_projection_runs";
const MESSAGES = "orchestration_v2_projection_messages";
const ITEMS = "orchestration_v2_projection_turn_items";
const field = (table: string, path: string) => `json_extract(${table}.payload_json, '$.${path}')`;
const reader =
  (db: NodeSqlite.DatabaseSync) =>
  <Row>(sql: string) => {
    const statement = db.prepare(sql);
    return (...values: ReadonlyArray<string | number>) =>
      statement.all(...values) as unknown as ReadonlyArray<Row>;
  };
const hasTable = (db: NodeSqlite.DatabaseSync, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").all(name).length > 0;

const OVER = new Set(["completed", "failed", "interrupted", "cancelled"]);
const CONTINUES = [
  "restartContinuationOfRunId",
  "usageLimitContinuationOfRunId",
  "manualContinuationOfRunId",
  "backgroundContinuationOfRunId",
].map((name) => field("next", name));
const CARRIED_ON = `(SELECT next.run_id FROM ${RUNS} AS next
  WHERE next.thread_id = run.thread_id AND next.ordinal > run.ordinal
    AND run.run_id IN (${CONTINUES.join(", ")}) ORDER BY next.ordinal LIMIT 1)`;

const WHAT: Record<string, string> = {
  completed: "Completed",
  failed: "Failed",
  interrupted: "Stopped",
  cancelled: "Stopped",
};

interface Wake {
  readonly key: string;
  readonly bot: string;
  readonly batch: string | null;
  readonly queued: number;
  readonly sent: number | null;
  readonly needsYou: number;
  readonly isEnd: number;
  readonly chars: number;
}

interface WakeStep {
  readonly actions: ReadonlyArray<{ readonly kind: string }>;
}

export const replayWakes = (
  db: NodeSqlite.DatabaseSync,
  since: number,
  call: Call,
  count: Counter,
) => {
  const wakesTable = "nuko_bot_wakes";
  if (!hasTable(db, wakesTable)) return;
  const query = reader(db);
  const wakes = query<Wake>(`
    SELECT wake_key AS key, bot_thread_id AS bot, batch_id AS batch, queued_at AS queued,
      sent_at AS sent, needs_you AS needsYou, is_terminal AS isEnd, length(text) AS chars
    FROM ${wakesTable} WHERE queued_at >= ? ORDER BY queued_at
  `)(since);
  const runOf = query<{ status: string; ordinal: number; next: string | null }>(`
    SELECT status, ordinal, ${CARRIED_ON} AS next FROM ${RUNS} AS run WHERE run_id = ?
  `);
  const carrierOf = query<{ run: string | null }>(
    `SELECT run_id AS run FROM ${MESSAGES} WHERE message_id = ?`,
  );
  const row = (what: string, run: number, told: string, asks: boolean, chars: number) => ({
    wake: { what, asks, worker: 1, run, chars, alone: false, known: false },
    told,
    held: false,
    failed: told === "Cut" ? 1 : 0,
    age_s: 86_400,
  });
  const step = (rows: ReadonlyArray<unknown>, event: Record<string, unknown>) =>
    call("core_wakes", {
      state: {
        rows,
        members: [],
        reports: [],
        owner_waits: false,
        asked: false,
        tries: 0,
        gone: false,
      },
      event: {
        row: rows.length,
        wake: row("News", 0, "No", false, 0).wake,
        turn: "News",
        ...event,
      },
    }) as WakeStep | undefined;

  for (const wake of wakes) {
    if (wake.isEnd !== 1) continue;
    const runId = /(?:^|[:"])run:([^@\s"\]]+)/u.exec(wake.key)?.[1];
    const run = runId === undefined ? undefined : runOf(runId)[0];
    const what = run === undefined ? undefined : WHAT[run.status];
    if (run === undefined || what === undefined) {
      count.skip("the worker's end is only in a text that is gone, or on another machine");
      continue;
    }
    const isKept = wake.batch !== null || wake.sent === null || wake.sent !== wake.queued;
    if (!isKept && what === "Completed") {
      count.skip("no row says whether the worker's last message was its report");
      continue;
    }
    const asks = wake.needsYou === 1 && what === "Completed";
    const answer = step([], {
      kind: "News",
      wake: row(what, run.ordinal, "No", asks, wake.chars).wake,
    });
    if (answer === undefined) {
      count.skip("the core failed");
      continue;
    }
    count.judged({
      name: "A worker's end arrives",
      eventId: `wake ${wake.bot} ${wake.key}`,
      expected: answer.actions.some(({ kind }) => kind === "Forget") ? "kept back" : "told",
      recorded: isKept ? "told" : "kept back",
      facts: { what, asks },
      judge: isKept
        ? undefined
        : "server's fault: a failure or a Stop hidden because the worker had just written (a proven bad state)",
    });
  }

  const batches = Map.groupBy(
    wakes.filter(({ batch, sent }) => batch !== null && sent !== null),
    ({ batch }) => batch!,
  );
  for (const [batch, rows] of batches) {
    let runId = (carrierOf(`bot-wake:${batch}`)[0] ?? carrierOf(batch)[0])?.run ?? undefined;
    if (runId === undefined) {
      count.skip("the message with the news is gone");
      continue;
    }
    let run = runOf(runId)[0];
    for (let hops = 0; run?.next != null && hops < 50; hops++) {
      runId = run.next;
      run = runOf(runId)[0];
    }
    if (run === undefined || !OVER.has(run.status)) {
      count.skip("the turn with the news is not over");
      continue;
    }
    const told = run.status === "completed" ? "Completed" : "Cut";
    const needs = rows.some(({ needsYou }) => needsYou === 1);
    const answer = step([row(needs ? "Question" : "News", 0, told, needs, 0)], { kind: "Look" });
    if (answer === undefined) {
      count.skip("the core failed");
      continue;
    }
    count.judged({
      name: "A turn with news ends",
      eventId: `batch ${batch}`,
      expected: answer.actions.some(({ kind }) => kind === "Ask") ? "told again" : "done",
      recorded: "done",
      facts: { turn: run.status, "something in it needs the Bot": needs },
      judge: "server's fault: news is lost with the turn that carried it (a proven bad state)",
    });
  }
};

interface AskerState {
  readonly questions: ReadonlyArray<{
    readonly end: string;
    readonly why: string;
    readonly reminding: boolean;
    readonly letter: number;
  }>;
  readonly letters: ReadonlyArray<{ readonly q: number; readonly kind: string }>;
}

const NOBODY = 255;
const MIXED = 254;
const HOW: Record<string, string> = {
  completed: "Completed",
  failed: "Failed",
  interrupted: "Stopped",
  cancelled: "Restarted",
};
const SHARED_TURN_NOTICES = `message_id >= 'nuko-list-only:shared-turn'
  AND message_id < 'nuko-list-only:shared-turo'`;
const BEFORE_REMINDERS =
  "planned, and today's server has the same rule by now: in a shared turn the asker's answer has to be sent on purpose";
const ANSWER_JUDGE = (asker: string, how: string, recorded: string, expected: string) => {
  if (recorded !== "nothing") return undefined;
  if (asker === "OwnWorker")
    return "planned, and today's server has the same rule by now: a Bot's own worker hears like any other asker (#452)";
  if (asker === "Owner" && how === "Completed" && expected === "remind")
    return "planned, new with the core: a turn of the owner's that says nothing gets one reminder";
  if (how !== "Completed" && expected.startsWith("no answer"))
    return asker === "Owner"
      ? "planned, and today's server has the same rule by now: the owner is told that nothing follows (#387, #431)"
      : "server's fault: an asker never hears of a turn that failed or was stopped (a proven bad state)";
  return undefined;
};

export const replayAnswers = (
  db: NodeSqlite.DatabaseSync,
  since: number,
  bots: ReadonlyArray<string>,
  call: Call,
  count: Counter,
) => {
  const query = reader(db);
  const isMark = `(instr(${field("m", "text")}, '?') > 0 OR instr(${field("m", "text")}, '？') > 0)`;
  const asks = `coalesce(${field("m", "nukoNeedsAnswer")}, ${isMark})`;
  const isHandOff = `(${field("m", "createdBy")} = 'agent' AND ${field("m", "creationSource")} = 'mcp'
    AND ${field("m", "nukoBotGroup")} IS NULL)`;
  const isOwners = `(${field("m", "createdBy")} = 'user' AND ${field("m", "creationSource")} <> 'server'
    AND ${field("m", "scheduledTaskId")} IS NULL AND ${field("m", "context.guest")} IS NULL
    AND ${field("m", "senderThreadId")} IS NULL AND ${field("m", "linkedSender")} IS NULL
    AND ${field("m", "nukoBotGroup")} IS NULL
    AND lower(trim(substr(${field("m", "text")}, 1, 20), ' ' || char(9, 10, 13))) NOT IN ('/compact', '/logout'))`;
  const runsOf = query<{
    run: string;
    status: string;
    started: string | null;
    completed: string | null;
    visibility: string | null;
    next: string | null;
    prompt: string;
    earlier: string | null;
    background: string | null;
    mixed: number;
    askedBy: string | null;
    answeredLive: number;
    text: number;
    toOwner: number;
  }>(`
    SELECT run.run_id AS run, status, ${field("run", "startedAt")} AS started,
      completed_at AS completed, ${field("run", "nukoVisibility")} AS visibility,
      ${CARRIED_ON} AS next, ${field("run", "userMessageId")} AS prompt,
      coalesce(${["restart", "usageLimit", "manual", "background"].map((name) => field("run", `${name}ContinuationOfRunId`)).join(", ")}) AS earlier,
      ${field("run", "backgroundContinuationOfRunId")} AS background,
      coalesce(${field("run", "nukoMixedWork")}, ${field("run", "nukoMixedOriginWake")}, 0) AS mixed,
      ${field("run", "nukoAskingRuns")} AS askedBy,
      EXISTS (SELECT 1 FROM ${ITEMS} AS item WHERE item.run_id = run.run_id
        AND +item.type = 'user_input_request'
        AND ${field("item", "questionAnswer")} IS NOT NULL) AS answeredLive,
      EXISTS (SELECT 1 FROM ${ITEMS} AS item WHERE item.run_id = run.run_id
        AND +item.type = 'assistant_message' AND item.status = 'completed'
        AND coalesce(${field("item", "phase")}, 'final_answer') = 'final_answer'
        AND (${field("item", "textOmitted")} = 1 OR trim(${field("item", "text")}) <> '')) AS text,
      EXISTS (SELECT 1 FROM ${ITEMS} AS item WHERE item.run_id = run.run_id
        AND +item.type = 'dynamic_tool' AND item.status = 'completed'
        AND ${field("item", "toolName")} LIKE '%send_to_user') AS toOwner
    FROM ${RUNS} AS run
    WHERE thread_id = ? AND requested_at >= ? AND completed_at IS NOT NULL
    ORDER BY ordinal
  `);
  const inputsOf = query<{
    id: string;
    run: string;
    sender: string | null;
    owners: number;
    handOff: number;
    asks: number;
    linked: number;
    answers: string | null;
    unread: number;
  }>(`
    SELECT m.message_id AS id, m.run_id AS run, ${field("m", "senderThreadId")} AS sender,
      ${isOwners} AS owners, ${isHandOff} AS handOff, ${asks} AS asks,
      ${field("m", "linkedSender")} IS NOT NULL AS linked,
      CASE WHEN ${field("m", "createdBy")} = 'agent' AND ${field("m", "creationSource")} = 'server'
        THEN ${field("m", "nukoAskingRuns")} END AS answers,
      EXISTS (SELECT 1 FROM ${ITEMS} AS item WHERE item.run_id = m.run_id
        AND +item.type = 'user_message' AND item.status <> 'completed'
        AND ${field("item", "messageId")} = m.message_id
        AND ${field("item", "inputIntent")} IN ('steer', 'promoted_queued_to_steer')) AS unread
    FROM ${MESSAGES} AS m
    WHERE m.thread_id = ? AND m.created_at >= ? AND m.role = 'user' AND m.run_id IS NOT NULL
  `);
  const sentTo = query<{ sender: string; at: string; asks: number; isAuto: number }>(`
    SELECT ${field("m", "senderThreadId")} AS sender, m.created_at AS at, ${asks} AS asks,
      ${field("m", "creationSource")} <> 'mcp' AS isAuto
    FROM ${MESSAGES} AS m
    WHERE m.thread_id = ? AND m.created_at >= ? AND m.role = 'user'
      AND ${field("m", "senderThreadId")} IS NOT NULL
  `);
  const replyOf = query<{ silent: number }>(`
    SELECT ${field("m", "text")} LIKE '% has not answered your message%' AS silent
    FROM ${MESSAGES} AS m WHERE m.message_id IN (?, ?)
  `);
  const noticesOf = query<{ id: string; at: string }>(`
    SELECT message_id AS id, created_at AS at FROM ${MESSAGES}
    WHERE thread_id = ? AND created_at >= ? AND ${SHARED_TURN_NOTICES}
  `);
  const [first] = query<{ at: string | null }>(
    `SELECT MIN(created_at) AS at FROM ${MESSAGES} WHERE ${SHARED_TURN_NOTICES}`,
  )();
  const workerOf = query<{ bot: string | null; isBot: number }>(`
    SELECT ${field("t", "groupedUnderThreadId")} AS bot,
      json_type(t.payload_json, '$.botConfig') = 'object' AS isBot
    FROM orchestration_v2_projection_threads AS t WHERE t.thread_id = ?
  `);
  const from = DateTime.formatIso(DateTime.makeUnsafe(since));
  const [end] = query<{ at: string }>(`SELECT MAX(completed_at) AS at FROM ${RUNS}`)();
  const hoursBefore = (at: string) =>
    Math.round((Date.parse(end!.at) - Date.parse(at)) / 360_000) / 10;
  type Sent = ReturnType<typeof sentTo>;
  const received = new Map<string, Sent>();
  const receivedBy = (thread: string) => {
    const known = received.get(thread) ?? sentTo(thread, from);
    received.set(thread, known);
    return known;
  };
  for (const bot of bots) receivedBy(bot);

  for (const bot of bots) {
    const inputs = Map.groupBy(inputsOf(bot, from), ({ run }) => run);
    const notices = noticesOf(bot, from);
    const runs = runsOf(bot, from);
    const byId = new Map(runs.map((run) => [run.run, run]));
    for (const run of runs) {
      const how = HOW[run.status];
      const turn = new Set<string>();
      for (let part: typeof run | undefined = run; part !== undefined && !turn.has(part.run);) {
        turn.add(part.run);
        const before: typeof run | undefined = byId.get(part.earlier ?? "");
        part = before?.status !== "completed" || part.background !== null ? before : undefined;
      }
      const answersThisTurn = ({ answers }: { readonly answers: string | null }) => {
        const asking = JSON.parse(answers ?? "[]") as ReadonlyArray<{
          readonly botThreadId: string;
          readonly originRunId: string;
        }>;
        return (
          asking.length > 0 &&
          asking.every(
            ({ botThreadId, originRunId }) => botThreadId === bot && turn.has(originRunId),
          )
        );
      };
      const messages = (inputs.get(run.run) ?? []).filter(
        ({ id, unread }) => unread === 0 && !(run.earlier !== null && id === run.prompt),
      );
      const isTheNext = (when: string) =>
        when >= run.completed! &&
        !runs.some(({ completed }) => completed! > run.completed! && completed! <= when);
      const wasReminded = (asker: string) =>
        notices.some(({ id, at }) => id.endsWith(`:${asker}`) && isTheNext(at));
      const isDuring = ({ at }: { readonly at: string }) =>
        run.started !== null && at >= run.started && at <= run.completed!;
      const askers = [
        ...new Set(
          messages.flatMap((message) =>
            message.owners === 1
              ? ["owner"]
              : message.handOff === 1 &&
                  message.asks === 1 &&
                  message.sender !== null &&
                  message.sender !== bot
                ? [message.sender]
                : [],
          ),
        ),
      ];
      if (how === undefined || askers.length === 0) continue;
      if (messages.some(({ linked }) => linked === 1)) {
        count.skip("somebody on another machine asked in the turn too");
        continue;
      }
      const waitingBots = (
        JSON.parse(run.askedBy ?? "[]") as ReadonlyArray<{ readonly botThreadId: string }>
      ).filter(({ botThreadId }) => botThreadId !== bot && !askers.includes(botThreadId)).length;
      const isSeenByTheOwner = run.visibility !== null && run.visibility !== "private";
      const isMoreThanTheirs =
        !askers.includes("owner") &&
        (isSeenByTheOwner || run.mixed === 1 || run.answeredLive === 1 || waitingBots > 0);
      const isShared =
        isMoreThanTheirs ||
        askers.length > 1 ||
        messages.some(
          (message) =>
            message.owners !== 1 &&
            !(message.handOff === 1 && message.sender === askers[0]) &&
            !answersThisTurn(message),
        );
      const asked = [...received].filter(
        ([thread, sent]) =>
          thread !== bot &&
          !askers.includes(thread) &&
          !messages.some((message) => message.sender === thread && answersThisTurn(message)) &&
          sent.some((message) => message.sender === bot && message.asks === 1 && isDuring(message)),
      );
      const index = (asker: string, at: number) => (asker === "owner" ? 0 : at + 1);
      const self = askers.length + 1;
      let state: unknown = {
        questions: [
          ...askers.map((asker, at) => ({ asker: index(asker, at), writer: self, run: 0 })),
          ...asked.map((_, at) => ({ asker: self, writer: self + 1 + at, from: 0 })),
        ],
        letters: [],
        runs: [
          {
            bot: self,
            work: 0,
            party: isShared ? MIXED : askers.length === 1 ? index(askers[0]!, 0) : NOBODY,
          },
        ],
      };
      const wroteTo = (asker: string) =>
        asker !== "owner" &&
        receivedBy(asker).some(
          (sent) => sent.sender === bot && sent.isAuto === 0 && isDuring(sent),
        );
      const events = [
        ...askers.flatMap((asker, at) =>
          wroteTo(asker) ? [{ what: "ToolAnswer", q: at, asker: index(asker, at), run: 0 }] : [],
        ),
        {
          what: "RunEnded",
          run: 0,
          how,
          wrote: run.text === 1 ? "Text" : run.toOwner === 1 ? "ToOwner" : "Nothing",
          more: run.next !== null,
        },
      ];
      for (const event of events)
        state = (call("core_answers", { state, event }) as { state: unknown } | undefined)?.state;
      if (state === undefined) {
        count.skip("the core failed");
        continue;
      }
      const { questions, letters } = state as AskerState;
      for (const [at, asker] of askers.entries()) {
        const question = questions[at]!;
        const expected =
          question.end === "Answered"
            ? "answer"
            : question.end === "Unanswered"
              ? `no answer, ${question.why}`
              : question.reminding
                ? "remind"
                : letters.some(({ q, kind }) => q === at && kind === "SoFar")
                  ? "so far"
                  : "waits";
        const kind =
          asker === "owner"
            ? "Owner"
            : ((worker) =>
                worker?.isBot === 1 ? "Bot" : worker?.bot === bot ? "OwnWorker" : "Thread")(
                workerOf(asker)[0],
              );
        const reply =
          asker === "owner"
            ? undefined
            : replyOf(
                `nuko-bot-reply:${run.run}:${asker}`,
                `nuko-bot-reply:owner:${run.run}:${asker}`,
              )[0];
        const recorded =
          asker === "owner"
            ? (run.text === 1 && run.visibility !== null && run.visibility !== "private") ||
              run.toOwner === 1
              ? how === "Completed"
                ? "answer"
                : "nothing"
              : "nothing"
            : wasReminded(asker)
              ? "remind"
              : wroteTo(asker)
                ? "answer"
                : reply === undefined
                  ? "nothing"
                  : reply.silent === 1
                    ? "no answer"
                    : "answer";
        if (asker === "owner" && run.visibility === null && how === "Completed") {
          count.skip("the turn is from before the server stored who may see it");
          continue;
        }
        count.judged({
          name: `A turn ends, ${how}`,
          eventId: `answer ${run.run} ${asker}`,
          expected,
          recorded,
          isEqual:
            expected === recorded ||
            (expected === "waits" && recorded === "nothing") ||
            (kind === "Owner" && expected === "so far" && recorded === "answer") ||
            (expected.startsWith("no answer") && recorded === "no answer"),
          facts: {
            asker: kind,
            how,
            wrote: run.text === 1 ? "Text" : run.toOwner === 1 ? "ToOwner" : "Nothing",
            shared: isShared,
            "goes on": run.next !== null,
            "asked others": asked.length > 0,
          },
          explain: () => ({
            "hours before the end of the log": hoursBefore(run.completed!),
            "hours since the first reminder in a shared turn":
              first?.at == null ? "none yet" : hoursBefore(first.at) - hoursBefore(run.completed!),
            "the owner wrote": messages.filter(({ owners }) => owners === 1).length,
            "askers wrote": messages.filter(({ handOff }) => handOff === 1).length,
            "answers the Bot had asked for": messages.filter(answersThisTurn).length,
            "others wrote": messages.filter(
              (message) =>
                message.owners !== 1 && message.handOff !== 1 && !answersThisTurn(message),
            ).length,
            "the owner can see the turn": isSeenByTheOwner,
            "the owner answered a question while it ran": run.answeredLive === 1,
            "work of several origins": run.mixed === 1,
            "other Bots that wait on it": waitingBots,
            "messages it never read": (inputs.get(run.run) ?? []).filter(
              ({ unread }) => unread === 1,
            ).length,
            "it goes on with an earlier turn": run.earlier !== null,
            "the Bot sent this asker a message": wroteTo(asker),
            "a closing text went to this asker": reply !== undefined && reply.silent !== 1,
            "a reminder followed": wasReminded(asker),
          }),
          judge:
            expected === "remind" &&
            recorded === "answer" &&
            isShared &&
            (first?.at == null || run.completed! < first.at)
              ? BEFORE_REMINDERS
              : expected === "so far" && recorded === "answer"
                ? "planned, new with the core: an interim text is told as interim, not as the answer"
                : ANSWER_JUDGE(kind, how, recorded, expected),
        });
      }
    }
  }
};
