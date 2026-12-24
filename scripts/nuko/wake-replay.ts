// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone tooling that runs with Node built-ins only, on a machine without a checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

const USAGE = `Replays the notices that woke threads and says which ones the wake rule keeps, and what each turn did.
Prints counts, kinds and tool names, never message text or thread names.

node scripts/nuko/wake-replay.ts [--db <statev2.sqlite>] [--hours 24] [--before 2026-12-24T15:00Z] [--github]

--github asks gh what each check-back's pull request and its checks looked like then.
The database is opened read-only.`;

const THREADS = "orchestration_v2_projection_threads";
const RUNS = "orchestration_v2_projection_runs";
const MESSAGES = "orchestration_v2_projection_messages";
const ITEMS = "orchestration_v2_projection_turn_items";

type Fate = "wake" | "later" | "never";
type Did = "changed something" | "sent a message" | "only bookkeeping" | "only read" | "nothing";

interface ReplayedPart {
  readonly kind: string;
  readonly fate: Fate;
  readonly because?: string;
}
interface ReplayedWake {
  readonly at: string;
  readonly toBot: boolean;
  readonly parts: ReadonlyArray<ReplayedPart>;
  readonly kept: boolean;
  readonly did: Did;
  readonly shared: boolean;
  readonly tools: ReadonlyArray<string>;
}

const READING_TOOLS =
  /^(t3_thread_(read|list|search|wait)|t3_bot_(list|note_read|note_search|open_work_list|approval)|t3_environment_(links|read)|t3_(project|worktree)_(list|read|status)|t3_pending_request|task_status|orchestrator_capabilities|pull_request_(read|list)|ci_logs|list_.*|read_.*|ToolSearch|Read|Grep|Glob|LS|WebFetch|WebSearch|ListAgents|Skill)$/u;
const BOOKKEEPING_TOOLS =
  /^((un)?watch_pull_request|(un)?link_pull_requests?|link_issue|t3_background_wait|t3_bot_watch_\w+|t3_bot_open_work_(reported|close)|t3_bot_note_\w+|t3_bot_check_back|t3_thread_organize|TaskStop|TodoWrite)$/u;
const SENDING_TOOLS =
  /^(t3_bot_message|t3_thread_send(_attachments)?|send_to_user|t3_thread_launch|create_threads|delegate_task)$/u;
const READING_COMMAND =
  /^\s*(cd\s+\S+\s*(&&|;)\s*)?((sudo\s+)?(gh\s+(pr\s+(view|list|checks|diff|status)|run\s+(view|list)|issue\s+(view|list)|api(?!.*(-X|--method|-f\s|-F\s)))|git\s+(status|log|diff|show|fetch|rev-parse|branch\s+(-a|--list|-r)|ls-remote|merge-base)|ls|cat|head|tail|rg|grep|fd|find|jq|jaq|wc|sed\s+-n|date|sleep|echo|ps|df|free|stat|curl\s+-s\S*\s+http)\b)/u;

const bareTool = (name: string) => name.split("__").at(-1)!.split(".").at(-1)!;

const didOf = (
  items: ReadonlyArray<{ type: string; tool: string | null; input: string | null }>,
): Did => {
  let did: Did = "nothing";
  const rank: ReadonlyArray<Did> = [
    "nothing",
    "only read",
    "only bookkeeping",
    "sent a message",
    "changed something",
  ];
  const at = (next: Did) => {
    if (rank.indexOf(next) > rank.indexOf(did)) did = next;
  };
  for (const { type, tool, input } of items) {
    if (type === "file_change") at("changed something");
    else if (type === "command_execution")
      at(READING_COMMAND.test(input ?? "") ? "only read" : "changed something");
    else if (type === "file_search" || type === "web_search") at("only read");
    else if (type === "dynamic_tool" && tool !== null) {
      const name = bareTool(tool);
      if (SENDING_TOOLS.test(name)) at("sent a message");
      else if (BOOKKEEPING_TOOLS.test(name)) at("only bookkeeping");
      else at(READING_TOOLS.test(name) ? "only read" : "changed something");
    }
  }
  return did;
};

const LATER_WAIT_MINUTES = 30;
const BASE_MOVED = new Set(["merge conflict", "rebase required"]);

interface CheckThen {
  readonly name: string;
  readonly at: string;
  readonly conclusion: string;
}
interface PullRequestThen {
  readonly endedAt: string | null;
  readonly checksAt: (at: string) => ReadonlyArray<CheckThen>;
}
type AskGitHub = (url: string) => PullRequestThen | undefined;

const gh = (...args: ReadonlyArray<string>): unknown =>
  JSON.parse(
    NodeChildProcess.execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    }),
  );

const askGitHub = (): AskGitHub => {
  const pulls = new Map<string, PullRequestThen | undefined>();
  const heads = new Map<string, ReadonlyArray<CheckThen>>();
  const checksOf = (repository: string, head: string) => {
    const known = heads.get(head);
    if (known !== undefined) return known;
    const pages = gh(
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/commits/${head}/check-runs?filter=all&per_page=100`,
    ) as ReadonlyArray<{
      check_runs: ReadonlyArray<{ name: string; completed_at: string | null; conclusion: string }>;
    }>;
    const checks = pages.flatMap(({ check_runs: runs }) =>
      runs.flatMap(({ name, completed_at: at, conclusion }) =>
        at === null ? [] : [{ name, at, conclusion }],
      ),
    );
    heads.set(head, checks);
    return checks;
  };
  return (url) => {
    if (pulls.has(url)) return pulls.get(url);
    let answer: PullRequestThen | undefined;
    try {
      const repository = /github\.com\/([^/]+\/[^/]+)\/pull/u.exec(url)![1]!;
      const { closedAt, headRefName } = gh("pr", "view", url, "--json", "closedAt,headRefName") as {
        closedAt: string | null;
        headRefName: string;
      };
      const { workflow_runs: runs } = gh(
        "api",
        `repos/${repository}/actions/runs?per_page=100&branch=${encodeURIComponent(headRefName)}`,
      ) as { workflow_runs: ReadonlyArray<{ head_sha: string; created_at: string }> };
      answer = {
        endedAt: closedAt,
        checksAt: (at) => {
          const head = runs
            .filter((run) => run.created_at <= at)
            .toSorted((left, right) => right.created_at.localeCompare(left.created_at))[0];
          return head === undefined
            ? []
            : checksOf(repository, head.head_sha).filter((check) => check.at <= at);
        },
      };
    } catch {
      answer = undefined;
    }
    pulls.set(url, answer);
    return answer;
  };
};

const PASSED = new Set(["success", "neutral", "skipped"]);
const onlyCancelled = (checks: ReadonlyArray<CheckThen>) => {
  const results = Map.groupBy(checks, ({ name }) => name);
  let cancelled = false;
  for (const all of results.values()) {
    const [newest] = all
      .filter(({ conclusion }) => conclusion !== "cancelled")
      .toSorted((left, right) => right.at.localeCompare(left.at));
    if (newest === undefined) cancelled = true;
    else if (!PASSED.has(newest.conclusion)) return false;
  }
  return cancelled;
};

const WANTS_MORE_AFTER_IT =
  /\b(?:after|once|when)\b[^.;,\n]{0,30}\b(?:merged|merges|merging|the merge)\b|\b(?:after|post)[- ]merge\b|\bmerge\b(?:[\s\S]*\bthen\b|[^.\n]*(?:\band\b|[&+]))/iu;
function replayWakes(
  file: string,
  from: string,
  to: string,
  ask: AskGitHub = () => undefined,
): ReadonlyArray<ReplayedWake> {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const query = <Row>(sql: string) => {
      const statement = db.prepare(sql);
      return (...values: ReadonlyArray<string>) =>
        statement.all(...values) as unknown as ReadonlyArray<Row>;
    };
    const has = (table: string) =>
      query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")(table).length > 0;

    type Thread = {
      id: string;
      bot: number;
      lead: string | null;
      remoteLead: string | null;
      gone: number;
    };
    const threads = new Map(
      query<Thread>(`
        SELECT thread_id AS id, json_extract(payload_json, '$.botConfig.enabled') IS 1 AS bot,
          json_extract(payload_json, '$.groupedUnderThreadId') AS lead,
          json_extract(payload_json, '$.linkOrigin.nukoBotThreadId') AS remoteLead,
          (deleted_at IS NOT NULL OR archived_at IS NOT NULL) AS gone
        FROM ${THREADS}
      `)().map((thread) => [thread.id, thread] as const),
    );
    const isBot = (id: string | null | undefined) => id != null && threads.get(id)?.bot === 1;

    type Message = { id: string; thread: string; run: string; at: string; payload: string };
    const wakes = query<Message>(`
      SELECT m.message_id AS id, m.thread_id AS thread, m.run_id AS run, m.created_at AS at,
        m.payload_json AS payload
      FROM ${THREADS} AS t JOIN ${MESSAGES} AS m ON m.thread_id = t.thread_id
      JOIN ${RUNS} AS r ON r.run_id = m.run_id
      WHERE t.updated_at >= ? AND m.created_at >= ? AND m.created_at < ? AND m.role = 'user'
        AND json_extract(m.payload_json, '$.notification') IS NOT NULL
        AND json_extract(r.payload_json, '$.userMessageId') = m.message_id
        AND json_extract(r.payload_json, '$.startedAt') IS NOT NULL
      ORDER BY m.created_at
    `)(from, from, to);

    const itemsOf = query<{ type: string; tool: string | null; input: string | null }>(`
      SELECT type, json_extract(payload_json, '$.toolName') AS tool,
        CASE WHEN type = 'command_execution'
          THEN substr(json_extract(payload_json, '$.input'), 1, 400) END AS input
      FROM ${ITEMS} WHERE run_id = ? ORDER BY ordinal
    `);
    const inputsOf = query<{ n: number }>(
      `SELECT count(*) AS n FROM ${MESSAGES} WHERE run_id = ? AND role = 'user'`,
    );

    const mergesOf = query<{ at: string; input: string | null }>(`
      SELECT updated_at AS at, json_extract(payload_json, '$.input') AS input FROM ${ITEMS}
      WHERE thread_id = ? AND type IN ('dynamic_tool', 'command_execution') AND status = 'completed'
        AND updated_at >= ? AND updated_at <= ?
        AND (json_extract(payload_json, '$.toolName') LIKE '%pull_request_merge'
            AND json_extract(payload_json, '$.output') LIKE '%merged%'
          OR (type = 'command_execution' AND json_extract(payload_json, '$.input') LIKE '%gh pr merge%'
            AND json_extract(payload_json, '$.input') NOT LIKE '%--auto%'))
    `);
    const mergedIt = (thread: string, number: number, since: string, until: string) =>
      mergesOf(thread, since, until).some(({ input }) =>
        new RegExp(`(^|\\D)${number}(\\D|$)`, "u").test(String(input ?? "")),
      );

    const sentToLocal = query<{ at: string | null }>(`
      SELECT max(created_at) AS at FROM ${MESSAGES}
      WHERE thread_id = ? AND role = 'user' AND created_at < ?
        AND json_extract(payload_json, '$.senderThreadId') = ?
    `);
    const sentToLinked = query<{ at: string | null }>(`
      SELECT max(updated_at) AS at FROM ${ITEMS}
      WHERE thread_id = ? AND type = 'dynamic_tool' AND status = 'completed' AND updated_at < ?
        AND (json_extract(payload_json, '$.toolName') LIKE '%t3_thread_send%'
          OR json_extract(payload_json, '$.toolName') LIKE '%t3_thread_launch')
        AND instr(payload_json, ?) > 0
    `);
    const heardFrom = query<{ at: string }>(`
      SELECT created_at AS at FROM ${MESSAGES}
      WHERE thread_id = ? AND role = 'user' AND created_at > ? AND created_at < ?
        AND ? IN (json_extract(payload_json, '$.senderThreadId'),
          json_extract(payload_json, '$.linkedSender.threadId'))
      LIMIT 1
    `);
    const wakesTable = has("nuko_bot_wakes");
    const endTold = wakesTable
      ? query<{ at: number }>(`
          SELECT sent_at AS at FROM nuko_bot_wakes
          WHERE bot_thread_id = ? AND is_terminal = 1 AND instr(worker_key, ?) > 0
            AND sent_at IS NOT NULL
        `)
      : undefined;

    const heardSinceAsked = (bot: string, worker: string, at: string) => {
      const asked =
        (threads.has(worker) ? sentToLocal(worker, at, bot) : sentToLinked(bot, at, worker))[0]
          ?.at ?? "";
      if (heardFrom(bot, asked, at, worker).length > 0) return "its report";
      const askedMs = asked === "" ? 0 : Date.parse(asked);
      const atMs = Date.parse(at);
      return (endTold?.(bot, worker) ?? []).some((end) => end.at > askedMs && end.at < atMs - 1_000)
        ? "an earlier end"
        : undefined;
    };

    const watchChanges = query<{ tool: string }>(`
      SELECT json_extract(payload_json, '$.toolName') AS tool FROM ${ITEMS}
      WHERE thread_id = ? AND type = 'dynamic_tool' AND status = 'completed' AND updated_at < ?
        AND (json_extract(payload_json, '$.toolName') LIKE '%t3_bot_watch_remove'
          OR json_extract(payload_json, '$.toolName') LIKE '%t3_bot_watch_add')
        AND instr(json_extract(payload_json, '$.input'), ?) > 0
      ORDER BY updated_at DESC LIMIT 1
    `);
    const tookWatchOff = (bot: string, worker: string, at: string) =>
      watchChanges(bot, at, worker)[0]?.tool.endsWith("t3_bot_watch_remove") === true;

    const readsOf = query<{ at: string; input: string; output: string }>(`
      SELECT updated_at AS at, json_extract(payload_json, '$.input') AS input,
        json_extract(payload_json, '$.output') AS output FROM ${ITEMS}
      WHERE thread_id = ? AND type = 'dynamic_tool' AND status = 'completed'
        AND updated_at >= ? AND updated_at <= ?
        AND json_extract(payload_json, '$.toolName') LIKE '%t3_thread_read'
      ORDER BY updated_at DESC
    `);
    const turnStart = query<{ at: string }>(
      `SELECT json_extract(payload_json, '$.startedAt') AS at FROM ${RUNS} WHERE run_id = ?`,
    );
    const wakeRuns = wakesTable
      ? query<{ key: string }>("SELECT wake_key AS key FROM nuko_bot_wakes WHERE batch_id = ?")
      : undefined;
    const readTheEnd = (wake: Message, worker: string): string | undefined => {
      const batch = wake.id.slice("bot-wake:".length);
      const run = (wakeRuns?.(batch) ?? [])
        .map(({ key }) => endedRunOf(key, wake.thread, worker))
        .find((id) => id !== undefined);
      if (run === undefined) return undefined;
      const started = turnStart(wake.run)[0]?.at ?? wake.at;
      const since = new Date(Date.parse(wake.at) - 6 * 3_600_000).toISOString();
      const read = readsOf(wake.thread, since, started).find(({ input, output }) => {
        if (!String(input).includes(worker)) return false;
        const result = (JSON.parse(output) as { structuredContent?: ThreadRead }).structuredContent;
        const { beforePosition, afterPosition, itemId } = JSON.parse(String(input)) as {
          beforePosition?: number;
          afterPosition?: number;
          itemId?: string;
        };
        return (
          result !== undefined &&
          beforePosition == null &&
          itemId == null &&
          (afterPosition == null || result.hasMore === false) &&
          holdsTheEnd(result, run)
        );
      });
      if (read === undefined) return undefined;
      return read.at <= wake.at
        ? "it had read that turn's last message before the notice came"
        : "it read that turn's last message while the notice waited";
    };

    const checkBacks = new Map(
      has("nuko_check_backs")
        ? query<{ wake: string; until: string | null; created: string; note: string }>(
            "SELECT wake_id AS wake, until_json AS until, created_at AS created, note FROM nuko_check_backs",
          )().map((row) => [row.wake, row] as const)
        : [],
    );

    const lastHead = new Map<string, string>();
    const pullRequestParts = (wake: Message): ReadonlyArray<ReplayedPart> => {
      const { notification } = JSON.parse(wake.payload) as {
        notification: {
          summary: string;
          source: {
            pullRequest?: { number: number; headSha: string | null };
            otherPullRequests?: ReadonlyArray<{ number: number; headSha: string | null }>;
          };
        };
      };
      const thread = threads.get(wake.thread);
      const bot = isBot(wake.thread);
      const led = !bot && (isBot(thread?.lead) || thread?.remoteLead != null);
      const who = bot ? "Bot's own watch" : led ? "worker" : "thread without a Bot";
      const heads = new Map(
        [
          ...(notification.source.pullRequest ? [notification.source.pullRequest] : []),
          ...(notification.source.otherPullRequests ?? []),
        ].map((stamp) => [stamp.number, stamp.headSha]),
      );
      return notification.summary.split("; ").map((part) => {
        const number = Number(/^#(\d+)/u.exec(part)?.[1] ?? 0);
        const news = part.replace(/^#\d+: /u, "").split(", ");
        const kind = `${who}: ${news.join(", ")}`;
        const key = `${wake.thread} ${number}`;
        const head = heads.get(number) ?? null;
        const pushed = head !== null && lastHead.has(key) && lastHead.get(key) !== head;
        if (head !== null) lastHead.set(key, head);
        if (news[0] === "merged" || news[0] === "closed") {
          if (mergedIt(wake.thread, number, from, wake.at))
            return { kind, fate: "never", because: "the thread merged or closed it itself" };
          return { kind, fate: led && news[0] === "merged" ? "later" : "wake" };
        }
        if (led && !pushed && news.every((item) => BASE_MOVED.has(item)))
          return { kind, fate: "later" };
        return { kind, fate: "wake" };
      });
    };

    const ownTurnFor = query<{ status: string }>(`
      SELECT r.status AS status FROM ${MESSAGES} AS m JOIN ${RUNS} AS r ON r.run_id = m.run_id
      WHERE m.thread_id = ? AND m.message_id LIKE 'message:pr-watch:%'
        AND m.created_at >= ? AND m.created_at <= ?
        AND json_extract(m.payload_json, '$.notification.summary') = ?
      ORDER BY m.created_at DESC LIMIT 1
    `);
    const workerHadATurn = (worker: string, at: string, news: string) => {
      const status = ownTurnFor(
        worker,
        new Date(Date.parse(at) - 120_000).toISOString(),
        at,
        news,
      )[0]?.status;
      return (
        threads.get(worker)?.gone === 0 &&
        status !== undefined &&
        !["failed", "cancelled", "interrupted", "queued"].includes(status)
      );
    };

    const botPart = (wake: Message, text: string): ReplayedPart => {
      const about = /threadId "?([\w:-]+)"?/u.exec(text)?.[1] ?? "";
      const linked = /^Linked worker|environmentId "/mu.test(text);
      const place = linked ? "linked worker" : "worker";
      if (text.startsWith("Open work update")) {
        if (!/ ended \(/u.test(text)) return { kind: "open work: looks stalled", fate: "wake" };
        const toBot = isBot(about);
        const asked = / asked for it/u.test(text);
        return {
          kind: `open work: ended, ${toBot ? "another Bot" : "a worker"}${asked ? ", the person asked for it" : ""}`,
          fate: toBot && !asked ? "later" : "wake",
        };
      }
      const pullRequest = /: pull request (?:\w+)\. (#[^\n]*)/u.exec(text)?.[1];
      if (pullRequest !== undefined) {
        const news = pullRequest.replaceAll(/#\d+: /gu, "").replace(/\.$/u, "");
        return workerHadATurn(about, wake.at, pullRequest.trim())
          ? {
              kind: `worker's pull request: ${news}`,
              fate: "never",
              because: "the worker was woken for it, and the end of its turn reaches the Bot",
            }
          : { kind: `worker's pull request: ${news}`, fate: "wake" };
      }
      if (/replied and is still working/u.test(text)) {
        const heard = heardSinceAsked(wake.thread, about, wake.at);
        return {
          kind: `${place} replied, still working${heard === undefined ? "" : `, after ${heard}`}`,
          fate: "wake",
        };
      }
      const end = /(?:Linked worker's turn |: turn )(\w+)/u.exec(text)?.[1];
      if (end === undefined) {
        return {
          kind: /asks a question|waits for|requested an?|approval/u.test(text)
            ? "question or approval"
            : /no activity|stalled|stuck/iu.test(text)
              ? "worker went silent"
              : "other update",
          fate: "wake",
        };
      }
      if (end !== "completed") return { kind: `${place}'s turn ${end}`, fate: "wake" };
      const read = readTheEnd(wake, about);
      if (read !== undefined)
        return {
          kind: `${place}'s turn completed, the Bot had read it`,
          fate: "never",
          because: read,
        };
      const heard = heardSinceAsked(wake.thread, about, wake.at);
      if (heard === "an earlier end" && tookWatchOff(wake.thread, about, wake.at))
        return {
          kind: `${place}'s turn completed, the Bot had taken its watch off`,
          fate: "never",
          because: "it had its answer, and asked to hear no more",
        };
      return {
        kind: `${place}'s turn completed${heard === undefined ? "" : `, after ${heard}`}`,
        fate: "wake",
      };
    };

    const partsOf = (wake: Message): ReadonlyArray<ReplayedPart> => {
      if (wake.id.startsWith("message:pr-watch:")) return pullRequestParts(wake);
      const { text } = JSON.parse(wake.payload) as { text: string };
      if (wake.id.startsWith("bot-wake:")) {
        const several = /^\d+ updates arrived together/u.test(text);
        return (several ? text.split("\n\n").slice(1) : [text])
          .filter((part) => /^(Watch|Open work) update/u.test(part) || !several)
          .map((part) => botPart(wake, part));
      }
      const checkBack = checkBacks.get(wake.id);
      if (checkBack !== undefined) {
        const until =
          checkBack.until === null
            ? undefined
            : (JSON.parse(checkBack.until) as { type: string; pr?: string });
        const number = Number(/\/pull\/(\d+)/u.exec(until?.pr ?? "")?.[1] ?? 0);
        const kind = `check-back${until === undefined ? "" : `: ${until.type}`}`;
        if (until?.type !== "pr_checks_done" || until.pr === undefined)
          return [{ kind, fate: "wake" }];
        const started = turnStart(wake.run)[0]?.at ?? wake.at;
        const then = ask(until.pr);
        const endedAt = then?.endedAt ?? null;
        const over =
          mergedIt(wake.thread, number, checkBack.created, started) ||
          (endedAt !== null &&
            Date.parse(endedAt) > Date.parse(checkBack.created) &&
            Date.parse(endedAt) <= Date.parse(started));
        if (over && WANTS_MORE_AFTER_IT.test(checkBack.note))
          return [{ kind: `${kind}, merged, wants more after it`, fate: "wake" }];
        if (over) return [{ kind: `${kind}, already merged or closed`, fate: "later" }];
        const checks = then?.checksAt(wake.at) ?? [];
        if (!onlyCancelled(checks)) return [{ kind, fate: "wake" }];
        const halfAnHourOn = new Date(
          Date.parse(wake.at) + LATER_WAIT_MINUTES * 60_000,
        ).toISOString();
        return [
          onlyCancelled(then!.checksAt(halfAnHourOn))
            ? { kind: `${kind}, cancelled for 30 min`, fate: "wake" }
            : {
                kind: `${kind}, a check was only cancelled`,
                fate: "never",
                because: "a new run or commit came within 30 min, and its result wakes the Bot",
              },
        ];
      }
      const prefix = /^[a-z-]+(?::[a-z][a-z_-]*)?/u.exec(wake.id)?.[0] ?? "other";
      return [{ kind: `not changed here: ${prefix}`, fate: "wake" }];
    };

    const startsAfter = query<{ run: string; at: string }>(`
      SELECT run_id AS run, json_extract(payload_json, '$.startedAt') AS at FROM ${RUNS}
      WHERE thread_id = ? AND json_extract(payload_json, '$.startedAt') > ?
      ORDER BY at LIMIT 40
    `);
    const judged = wakes.map((wake) => ({ wake, parts: partsOf(wake) }));
    const noTurn = new Set(
      judged
        .filter(({ parts }) => parts.length > 0 && parts.every(({ fate }) => fate !== "wake"))
        .map(({ wake }) => wake.run),
    );
    const settle = (wake: Message, part: ReplayedPart): ReplayedPart => {
      if (part.fate !== "later") return part;
      const next = startsAfter(wake.thread, wake.at).find(
        ({ run }) => run !== wake.run && !noTurn.has(run),
      );
      const minutes =
        next === undefined ? Infinity : (Date.parse(next.at) - Date.parse(wake.at)) / 60_000;
      return minutes <= LATER_WAIT_MINUTES
        ? { ...part, because: `its next turn read it ${Math.ceil(minutes)} min later` }
        : { kind: `${part.kind}, no turn for ${LATER_WAIT_MINUTES} min`, fate: "wake" };
    };

    return judged.map(({ wake, parts: found }) => {
      const parts = found.map((part) => settle(wake, part));
      const items = itemsOf(wake.run);
      return {
        at: wake.at,
        toBot: isBot(wake.thread),
        parts,
        kept: parts.length === 0 || parts.some((part) => part.fate === "wake"),
        did: didOf(items),
        shared: (inputsOf(wake.run)[0]?.n ?? 1) > 1,
        tools: [
          ...new Set(
            items.flatMap(({ type, tool }) =>
              tool !== null ? [bareTool(tool)] : /command|file_change/u.test(type) ? [type] : [],
            ),
          ),
        ].toSorted(),
      };
    });
  } finally {
    db.close();
  }
}

const endedRunOf = (key: string, bot: string, worker: string): string | undefined => {
  if (!key.startsWith("["))
    return key.startsWith("run:") &&
      key.endsWith(`:${bot}`) &&
      key.includes(encodeURIComponent(worker))
      ? key.slice("run:".length, -`:${bot}`.length)
      : undefined;
  const [, thread, , what] = JSON.parse(key) as ReadonlyArray<string>;
  return thread === worker && what?.startsWith("run:") ? what.slice("run:".length) : undefined;
};

interface ThreadRead {
  readonly recentRuns?: ReadonlyArray<{
    readonly runId: string;
    readonly ordinal: number;
    readonly status: string;
  }>;
  readonly hasMore?: boolean;
  readonly items?: ReadonlyArray<{
    readonly position: number;
    readonly runId: string | null;
    readonly type: string;
    readonly textTruncated: boolean;
  }>;
}

const holdsTheEnd = ({ recentRuns, items }: ThreadRead, run: string) => {
  const last = items?.toSorted((left, right) => right.position - left.position)[0];
  const newest = recentRuns?.toSorted((left, right) => right.ordinal - left.ordinal)[0];
  return (
    newest?.runId === run &&
    newest.status === "completed" &&
    last?.runId === run &&
    last.type === "assistant_message" &&
    !last.textTruncated
  );
};

const count = (values: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].toSorted((left, right) => right[1] - left[1]);
};

function report(wakes: ReadonlyArray<ReplayedWake>): string {
  const lines: Array<string> = [];
  const useful = (wake: ReplayedWake) =>
    wake.did === "changed something" || wake.did === "sent a message";
  for (const toBot of [true, false]) {
    const all = wakes.filter((wake) => wake.toBot === toBot);
    const dropped = all.filter((wake) => !wake.kept);
    lines.push(
      `${toBot ? "Bots" : "Other threads"}: ${all.length} wakes before, ${all.length - dropped.length} after, ${dropped.length} dropped`,
    );
    for (const [title, group] of [
      ["dropped", dropped],
      ["kept", all.filter((wake) => wake.kept)],
    ] as const) {
      lines.push(`  ${title}:`);
      for (const [kind, n] of count(
        group.map((wake) =>
          [...new Set(wake.parts.map((part) => part.kind))].toSorted().join(" + "),
        ),
      )) {
        const same = group.filter(
          (wake) =>
            [...new Set(wake.parts.map((part) => part.kind))].toSorted().join(" + ") === kind,
        );
        const did = count(same.map((wake) => wake.did))
          .map(([what, times]) => `${times} ${what}`)
          .join(", ");
        lines.push(`    ${n}  ${kind}  [${did}]`);
      }
    }
    lines.push("  why nothing is lost in the dropped ones:");
    for (const [because, n] of count(
      dropped.flatMap(({ parts }) =>
        parts.map((part) => (part.because ?? "?").replace(/\d+ min later/u, "within 30 min")),
      ),
    ))
      lines.push(`    ${n}  ${because}`);
    lines.push("  dropped, but the turn did something:");
    for (const wake of dropped.filter(useful))
      lines.push(
        `    ${wake.at}  ${wake.parts.map((part) => `${part.kind} (${part.because})`).join(" + ")}  [${wake.did}${wake.shared ? ", someone else wrote into it too" : ""}]  ${wake.tools.join(", ")}`,
      );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  try {
    const { values } = NodeUtil.parseArgs({
      options: {
        db: { type: "string" },
        hours: { type: "string", default: "24" },
        before: { type: "string" },
        github: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    });
    if (values.help) console.log(USAGE);
    else {
      const to = values.before === undefined ? Date.now() : Date.parse(values.before);
      const file =
        values.db ?? NodePath.join(NodeOS.homedir(), ".nuko", "userdata", "statev2.sqlite");
      console.log(
        report(
          replayWakes(
            file,
            new Date(to - Number(values.hours) * 3_600_000).toISOString(),
            new Date(to).toISOString(),
            values.github ? askGitHub() : undefined,
          ),
        ),
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
