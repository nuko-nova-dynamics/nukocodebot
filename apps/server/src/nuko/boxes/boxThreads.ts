import type { BoxThreadState } from "./lifetime.ts";

/**
 * Every thread on the box, side chats included, read over `instabox ssh` from the box server's
 * own projection (read-only). It works while the box is closed to clients, and sees side chats,
 * which `t3_thread_list` leaves out and a client paired through "Connect to interact" can start.
 * A run in a live state, or background work, counts as busy.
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
          AND json_array_length(p.payload_json, '$.pendingBackgroundTasks') > 0)) AS busy
  FROM orchestration_v2_projection_threads t
  WHERE t.deleted_at IS NULL
\`).all();
for (const row of rows) console.log(["@@THREAD", row.id, row.updated, row.busy ? 1 : 0].join("\\t"));
console.log("@@THREADS" + "DONE");
`;

/** The command: the script goes as base64 to `node -`, so no shell quoting touches it. */
export const boxThreadsCommand = `echo ${btoa(SCRIPT)} | base64 -d | node -`;

/** The threads the command listed, or null when it did not finish. */
export const parseBoxThreads = (stdout: string): ReadonlyArray<BoxThreadState> | null => {
  const lines = stdout.split("\n").map((line) => line.trim());
  if (!lines.includes("@@THREADSDONE")) return null;
  return lines.flatMap((line) => {
    const [tag, threadId, updatedAt, busy] = line.split("\t");
    return tag === "@@THREAD" && threadId !== undefined && updatedAt !== undefined
      ? [{ threadId, updatedAt, busy: busy === "1" }]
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
