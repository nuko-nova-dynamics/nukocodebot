import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { type BoxGitState, gitCheckCommand, lostWork, parseGitCheck } from "./boxGit.ts";
import { type BoxShellResult, runOnBox } from "./boxShell.ts";
import { type InstaboxClientShape, redact } from "./instabox.ts";
import type { BoxThreadState } from "./lifetime.ts";

const BOX_SSH_TIMEOUT_MS = 60_000;
const GIT_CHECK_TIMEOUT_MS = 2 * 60_000;
/** A box kept for its work is probed again at most this often, so it can still pause when idle. */
export const KEPT_RECHECK_MS = 30 * 60_000;

/**
 * Every thread on the box, side chats included, read over `instabox ssh` from the box server's
 * own projection (read-only), also while the box is closed to clients. A live run or background
 * work counts as busy. Open is an unsettled top-level thread that `t3_thread_list` shows.
 */
const SCRIPT = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.HOME + "/.nuko/userdata/statev2.sqlite", { readOnly: true });
const rows = db.prepare(\`
  SELECT t.thread_id AS id, t.updated_at AS updated,
    (EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
        AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting'))
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads p
        WHERE p.provider_thread_id = t.active_provider_thread_id
          AND json_array_length(p.payload_json, '$.pendingBackgroundTasks') > 0)) AS busy,
    (t.archived_at IS NULL
      AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
      AND json_extract(t.payload_json, '$.handoff.state') IS NOT 'departed'
      AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
      AND json_extract(t.payload_json, '$.lineage.workflowStep') IS NOT 1) AS open,
    (SELECT r.run_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
      ORDER BY r.ordinal LIMIT 1) AS run
  FROM orchestration_v2_projection_threads t
  WHERE t.deleted_at IS NULL
  ORDER BY t.created_at
\`).all();
for (const row of rows) console.log(["@@THREAD", row.id, row.updated, row.busy ? 1 : 0, row.open ? 1 : 0, row.run ?? ""].join("\\t"));
console.log("@@THREADS" + "DONE");
`;

/** The command: the script goes as base64 to `node -`, so no shell quoting touches it. */
export const boxThreadsCommand = `echo ${btoa(SCRIPT)} | base64 -d | node -`;

/** The threads the command listed, oldest first, or null when it did not finish. */
export const parseBoxThreads = (stdout: string): ReadonlyArray<BoxThreadState> | null => {
  const lines = stdout.split("\n").map((line) => line.trim());
  if (!lines.includes("@@THREADSDONE")) return null;
  return lines.flatMap((line) => {
    const [tag, threadId, updatedAt, busy, open, firstRunId] = line.split("\t");
    return tag === "@@THREAD" && threadId !== undefined && updatedAt !== undefined
      ? [
          {
            threadId,
            updatedAt,
            busy: busy === "1",
            open: open === "1",
            ...(firstRunId ? { firstRunId } : {}),
          },
        ]
      : [];
  });
};

/**
 * Closes the box to every client, the owner's link and clients paired with the box alike: nginx
 * fronts the box's published port, and stopping it drops open connections too. Work already
 * running goes on. The box stays closed through the unlink, `instabox rm` and their retries.
 */
export const closeBoxCommand = "sudo -n systemctl stop nginx && echo @@CLOSED";
/** Opens the box again when its delete stops before the checkpoint. */
export const openBoxCommand = "sudo -n systemctl start nginx && echo @@OPENED";

/** No thread on the box runs, and none appeared or changed since `before`. */
export const threadsUnchanged = (
  before: ReadonlyArray<BoxThreadState>,
  after: ReadonlyArray<BoxThreadState>,
) => {
  if (after.some((thread) => thread.busy) || after.length !== before.length) return false;
  const seen = new Map(before.map((thread) => [thread.threadId, thread.updatedAt]));
  return after.every((thread) => seen.get(thread.threadId) === thread.updatedAt);
};

export const launchedThread = (threads: ReadonlyArray<BoxThreadState>) =>
  threads.find((thread) => thread.threadId.startsWith("mcp:launch:"));

export const sharedBox = (threads: ReadonlyArray<BoxThreadState>, ownThreadId: string | null) =>
  threads.some((thread) => thread.open && thread.threadId !== ownThreadId);

const ended = (
  result:
    | { readonly _tag: "Failure"; readonly failure: { readonly message: string } }
    | { readonly _tag: "Success"; readonly success: BoxShellResult },
) =>
  result._tag === "Failure"
    ? result.failure.message
    : `exit ${result.success.exitCode}: ${redact(result.success.stderr.slice(-400)) || "no output"}`;

/**
 * The guard before any box is removed: `remove` (box closed) only when no thread runs, git is
 * clean, and once closed the threads are unchanged and git is still clean; else `keep`, the box
 * open again (a checkpointed box stays closed). A kept box is probed again only after 30 minutes.
 */
export const makeBoxSettle = (instabox: InstaboxClientShape) => {
  const keptAt = new Map<string, number>();
  const onBox = (boxId: string, command: string, marker: string) =>
    runOnBox(instabox, boxId, command, BOX_SSH_TIMEOUT_MS).pipe(
      Effect.map((result) => result.stdout.includes(marker)),
      Effect.orElseSucceed(() => false),
    );
  const threadsOn = (boxId: string) =>
    runOnBox(instabox, boxId, boxThreadsCommand, BOX_SSH_TIMEOUT_MS).pipe(Effect.result);
  const gitOn = (requestId: string, boxId: string) =>
    runOnBox(instabox, boxId, gitCheckCommand(requestId, null), GIT_CHECK_TIMEOUT_MS).pipe(
      Effect.result,
    );

  const check = Effect.fn("Nuko.boxSettleCheck")(function* (
    requestId: string,
    boxId: string,
    checkpointed: boolean,
    churnArchived: boolean,
    ownThreadId: string | null,
  ) {
    let threads: ReadonlyArray<BoxThreadState> | null = null;
    const keep = (reason: string, git: BoxGitState | null = null) =>
      ({ _tag: "keep", reason, lost: git !== null, git, threads }) as const;
    if (checkpointed && !(yield* onBox(boxId, closeBoxCommand, "@@CLOSED")))
      return keep("the box could not be closed to new work");
    // Git alone cannot see running work: a run or background work on any thread there, side
    // chats included, keeps the box, as does a list that did not finish.
    const listed = yield* threadsOn(boxId);
    threads = listed._tag === "Success" ? parseBoxThreads(listed.success.stdout) : null;
    if (threads === null) return keep(`its threads could not be listed (${ended(listed)})`);
    if (threads.some((thread) => thread.busy)) return keep("a thread there is still running");
    const mayBeShared = !checkpointed && ownThreadId !== null;
    if (mayBeShared && sharedBox(threads, ownThreadId))
      return keep("another thread there is still open");
    const gitState = Effect.fn("Nuko.boxSettleGit")(function* () {
      const checked = yield* gitOn(requestId, boxId);
      const git = checked._tag === "Success" ? parseGitCheck(checked.success.stdout) : null;
      if (git === null)
        return keep(
          `the git check did not finish (${ended(checked)}), so it may hold unsaved work`,
        );
      const lost = lostWork(git, churnArchived);
      return lost === null ? git : keep(`deleting it would lose ${lost}`, git);
    });
    const first = yield* gitState();
    if ("_tag" in first) {
      if (!mayBeShared || !first.lost) return first;
      const again = yield* threadsOn(boxId);
      const now = again._tag === "Success" ? parseBoxThreads(again.success.stdout) : null;
      if (now === null) return keep(`its threads could not be listed (${ended(again)})`);
      return sharedBox(now, ownThreadId) ? keep("another thread there is still open") : first;
    }
    if (checkpointed) return { _tag: "remove", reopen: Effect.void, git: first, threads } as const;
    const reopen = onBox(boxId, openBoxCommand, "@@OPENED").pipe(
      Effect.flatMap((opened) =>
        opened ? Effect.void : Effect.logWarning("Could not open a Nuko box again.", { boxId }),
      ),
    );
    // Closed to every client, then listed and checked again: a run a client started after the
    // first look, or a file saved through the box's terminal, keeps the box, which opens again.
    if (!(yield* onBox(boxId, closeBoxCommand, "@@CLOSED"))) {
      yield* reopen;
      return keep("the box could not be closed to new work");
    }
    const relisted = yield* threadsOn(boxId);
    const before = threads;
    threads = relisted._tag === "Success" ? parseBoxThreads(relisted.success.stdout) : null;
    if (threads === null || !threadsUnchanged(before, threads)) {
      yield* reopen;
      return keep("a thread there changed while it was being closed");
    }
    const last = yield* gitState();
    if ("_tag" in last) {
      yield* reopen;
      return last;
    }
    return { _tag: "remove", reopen, git: last, threads } as const;
  });

  /**
   * `churnArchived`: the caller writes the returned git state to an archive before removal.
   * `ownThreadId`: the ledger's thread; any other open one keeps the box.
   * `threads`: what runs or ran there, or null when the box did not say.
   */
  return Effect.fn("Nuko.boxSettle")(function* (
    requestId: string,
    boxId: string,
    checkpointed: boolean,
    churnArchived = false,
    ownThreadId: string | null = null,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const kept = keptAt.get(boxId);
    if (kept !== undefined && nowMs - kept < KEPT_RECHECK_MS) return { _tag: "later" } as const;
    const settled = yield* check(requestId, boxId, checkpointed, churnArchived, ownThreadId);
    if (settled._tag === "keep") keptAt.set(boxId, nowMs);
    else keptAt.delete(boxId);
    return settled;
  });
};
