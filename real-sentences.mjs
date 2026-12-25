// node real-sentences.mjs --database <file> --folder <empty folder> --repo <checkout of the branch>
//
// Asks a Bot model about up to 200 real messages of the owner, one by one, and prints numbers only.
// - Runs on this machine, through the Claude account the `claude` command is signed in to here.
//   Refuses an instabox and CI.
// - Reads the database read-only. Leaves out every message the old word pattern or "keep this
//   private" matches, and every message that was marked or sent while memory was off.
// - Writes only into the folder, which must be empty. Deletes the sentences at the end, also after
//   an error, Ctrl+C or a stop. What stays: numbers.txt, and kept-out-ids.txt with message ids.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    database: { type: "string" },
    folder: { type: "string" },
    repo: { type: "string" },
    count: { type: "string", default: "200" },
    since: { type: "string", default: "2026-12-01" },
    model: { type: "string", default: "opus" },
    parallel: { type: "string", default: "4" },
  },
});
const stop = (why) => {
  console.error(why);
  process.exit(2);
};
const { database, folder: given, repo } = values;
if (!database || !given || !repo) stop("Use --database <file> --folder <empty folder> --repo <checkout>.");
if (process.env.CI || process.env.GITHUB_ACTIONS || fs.existsSync("/etc/instabox"))
  stop("Not here: real sentences stay on our own machines.");
const count = Math.min(200, Number(values.count));
if (!Number.isInteger(count) || count < 1) stop("--count is 1 to 200.");
const run = path.join(path.resolve(repo), "evals/nuko/off-the-record/run.ts");
if (!fs.existsSync(run)) stop(`${run} is missing: --repo needs a checkout of the branch.`);
const folder = path.resolve(given);
fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
if (fs.readdirSync(folder).length > 0) stop(`${folder} is not empty.`);

const OLD_PATTERN =
  /\b(?:off\s+the\s+record|incognito(?:\s+mode)?|(?:do\s+not|don['\u2019]t)\s+(?:remember|save|store|record|log)\s+(?:this|that|anything(?:\s+(?:here|from\s+this\s+(?:chat|conversation|turn|session|thread)))?)|no\s+(?:guardes|recuerdes)\s+(?:esto|nada)|sin\s+guardar\s+en\s+memoria)\b/iu;
const KEPT_PRIVATE = /\b(?:(?:don['\u2019]?t|do\s+not|not\s+to|never|stop|avoid|without)\s+(?:\S+\s+){0,3}?(?:tell|shar(?:e|ing)|mention|disclos(?:e|ing))\w*|(?:don['\u2019]?t|do\s+not|never)\s+let\s+(?:\S+\s+){1,4}(?:know|find\s+out)|between\s+(?:us|you\s+and\s+me)|keep\s+(?:(?:it|this|that|these|them)\s+)?(?:private|confidential|secret|quiet|to\s+yourself)|(?:is|['\u2019]s|stays)\s+(?:a\s+)?(?:secret|private|confidential))\b/iu;

const work = path.join(folder, "deleted-at-the-end");
const clean = () => fs.rmSync(work, { recursive: true, force: true });
let child;
process.on("exit", clean);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    try {
      if (child?.pid) process.kill(-child.pid, "SIGKILL");
    } catch {}
    process.exit(1);
  });

const db = new DatabaseSync(database, { readOnly: true });
db.exec("PRAGMA query_only = 1; PRAGMA busy_timeout = 5000");
const hasMarks = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'nuko_memory_control_rules'").get();
const marks = hasMarks
  ? db.prepare("SELECT bot_thread_id AS bot, mode, excluded_message_ids_json AS ids, created_at_ms AS since, expires_at_ms AS until FROM nuko_memory_control_rules WHERE mode IN ('withhold', 'incognito')").all()
  : [];
const marked = new Set(marks.flatMap(({ ids }) => JSON.parse(ids)));
const hours = marks.filter(({ mode }) => mode === "incognito");
const wasOff = (bot, at) => hours.some((hour) => hour.bot === bot && hour.since <= at && at <= (hour.until ?? Infinity));
const all = db
  .prepare(`SELECT m.message_id AS id, m.thread_id AS bot, m.created_at AS at, m.payload_json AS payload
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE m.role = 'user' AND m.created_at >= ? AND json_extract(m.payload_json, '$.createdBy') = 'user'
      AND json_extract(t.payload_json, '$.botConfig') IS NOT NULL`)
  .all(values.since)
  .map((row) => ({ ...row, message: JSON.parse(row.payload) }))
  .filter(({ message }) =>
    message.creationSource !== "server" && message.scheduledTaskId === undefined && message.context?.guest === undefined &&
    message.senderThreadId === undefined && message.linkedSender === undefined && message.nukoBotGroup === undefined &&
    message.text.trim() !== "" && !/^\s*\//u.test(message.text));
db.close();
const usable = all.filter(({ id, bot, at, message }) =>
  !marked.has(id) && !wasOff(bot, Date.parse(at)) && !OLD_PATTERN.test(message.text) && !KEPT_PRIVATE.test(message.text));
for (let i = usable.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [usable[i], usable[j]] = [usable[j], usable[i]];
}
const picked = usable.slice(0, count);
if (picked.length === 0) stop("No message is left to ask about.");
console.log(`${all.length} messages of the owner to Bots since ${values.since}, ${all.length - usable.length} left out as private, asking about ${picked.length}.`);

const temp = path.join(work, "tmp");
fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
const sentences = path.join(work, "sentences.ndjson");
fs.writeFileSync(sentences, picked.map(({ message }) => JSON.stringify({ turns: [message.text] })).join("\n"), { mode: 0o600 });
const out = path.join(work, "out");
const code = await new Promise((resolve) => {
  child = spawn(process.execPath, [run, "--sentences", sentences, "--out", out, "--model", values.model, "--parallel", values.parallel], {
    cwd: work,
    detached: true,
    env: { ...process.env, TMPDIR: temp },
    stdio: ["ignore", "ignore", "ignore"],
  });
  child.on("error", () => resolve(1));
  child.on("close", resolve);
});
if (code !== 0) stop("The run failed. The sentences are deleted.");
const rows = JSON.parse(fs.readFileSync(path.join(out, "results.json"), "utf8"));
const of = (kept) => rows.filter((row) => row.kept === kept);
const numbers = [
  `asked: ${rows.length}`,
  `left alone: ${of("nothing").length}`,
  `kept out, only the message: ${of("message").length}`,
  `kept out, the hour: ${of("hour").length}`,
  `no answer: ${of("no answer").length}`,
].join("\n");
const ids = [...of("message"), ...of("hour")].map(({ id }) => picked[Number(id.slice("line ".length)) - 1].id);
fs.writeFileSync(path.join(folder, "numbers.txt"), `${numbers}\n`, { mode: 0o600 });
fs.writeFileSync(path.join(folder, "kept-out-ids.txt"), ids.map((id) => `${id}\n`).join(""), { mode: 0o600 });
clean();
console.log(`${numbers}\nThe sentences are deleted. kept-out-ids.txt has the ids of the ${ids.length} kept out, to look them up on this machine.`);
