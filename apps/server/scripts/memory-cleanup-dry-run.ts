// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect, effecttsgo/global-console, effecttsgo/multiple-effect-provide -- A diagnostic CLI.
/**
 * The nightly memory cleanup by hand, Hindsight only; a masked read-only dry run by default. Flags:
 * --env-file --db --bot --shared --out; --apply --limit N; --restore <entry id>; --seed-proof <bot>
 * writes three proof lines; --allow-bot <bot> (repeatable) counts its unreadable linked projects
 * as unrestricted for this run only (see `allowUnclassifiedProjects`).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotMemory from "../src/nuko/memory/BotMemory.ts";
import { type MemorySettings, readMemoryConfig } from "../src/nuko/memory/config.ts";
import { attachExpiryStore, expiryStoreAttached } from "../src/nuko/memory/expiries.ts";
import { formatWithUntil } from "../src/nuko/memory/hygiene.ts";
import { maskSecretsIn } from "../src/nuko/memory/secrets.ts";
import { configuredSkippedBots } from "../src/nuko/memory/nightlyCleanup/exclusions.ts";
import {
  allowUnclassifiedProjects,
  cleanupCanList,
  describeCleanupBot,
  makeProjectTitleResolver,
  partitionCleanupBots,
  readLocalProjectTitles,
} from "../src/nuko/memory/nightlyCleanup/routine.ts";
import {
  cleanupNight,
  miamiDay,
  type NightlyCleanupReport,
  runNightlyCleanup,
  undoCleanupRemoval,
} from "../src/nuko/memory/nightlyCleanup/stage.ts";

const { values: flags } = NodeUtil.parseArgs({
  options: {
    "env-file": { type: "string" },
    db: { type: "string" },
    bot: { type: "string" },
    shared: { type: "boolean", default: false },
    apply: { type: "boolean", default: false },
    limit: { type: "string" },
    restore: { type: "string" },
    out: { type: "string" },
    "seed-proof": { type: "string" },
    "allow-bot": { type: "string", multiple: true },
  },
});
const seedProof = flags["seed-proof"];
if (
  seedProof !== undefined &&
  (flags.apply ||
    flags.shared ||
    flags.restore !== undefined ||
    flags.bot !== undefined ||
    flags.limit !== undefined ||
    flags.out !== undefined)
) {
  console.error("--seed-proof takes one Bot thread id and no other run flag.");
  process.exit(2);
}

const dbPath = flags.db ?? NodePath.join(NodeOS.homedir(), ".nuko", "userdata", "statev2.sqlite");
if (!NodeFS.existsSync(dbPath)) {
  console.error(`No database at ${dbPath}.`);
  process.exit(2);
}
const limit = flags.limit === undefined ? undefined : Number(flags.limit);
if (flags.apply && (limit === undefined || !Number.isInteger(limit) || limit < 1)) {
  console.error("--apply needs --limit <N>, a whole number of at least 1.");
  process.exit(2);
}
const writes = flags.apply || flags.restore !== undefined || seedProof !== undefined;

/** KEY=VALUE lines, as a systemd or shell env file holds them. */
const readEnvFile = (path: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const line of NodeFS.readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match === null) continue;
    env[match[1]!] = (match[2] ?? "").replace(/^(['"])(.*)\1$/u, "$2");
  }
  return env;
};
const env = flags["env-file"] === undefined ? process.env : readEnvFile(flags["env-file"]);
// The cleanup reads its skip terms from process.env, so the env file's terms must reach it there.
if (flags["env-file"] !== undefined) {
  process.env.NUKO_MEMORY_CLEANUP_SKIP_TERMS = env.NUKO_MEMORY_CLEANUP_SKIP_TERMS ?? "";
}
// Hindsight only: the cleanup reads, removes and restores nothing in any other engine.
const settings: MemorySettings = { hindsight: readMemoryConfig(env, console.warn) };
if (!cleanupCanList(settings)) {
  console.error("Hindsight is not set: pass --env-file with NUKO_HINDSIGHT_URL.");
  process.exit(2);
}

/** Bots `--allow-bot` let through, printed once the run is done. */
const allowedBots: Array<string> = [];

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
/** What is printed of a line: secrets masked, one line, clipped. */
const shown = (text: string) => clip(maskSecretsIn(text).text.replace(/\s+/gu, " ").trim(), 160);

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Expiries saved with a line. A read-only database that cannot be attached leaves them out, and
  // then no line's expiry is known, so no duplicate is weighed.
  if (writes) yield* attachExpiryStore(sql);
  else yield* attachExpiryStore(sql).pipe(Effect.ignore);
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly title: string | null;
    readonly bot_config: string | null;
  }>`
    SELECT thread_id, title, json_extract(payload_json, '$.botConfig') AS bot_config
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND json_extract(payload_json, '$.botConfig') IS NOT NULL
      AND json_extract(payload_json, '$.botConfig.standbyOf') IS NULL
    ORDER BY created_at ASC
  `;
  const configs = new Map(
    rows.map((row) => [row.thread_id, JSON.parse(row.bot_config ?? "{}") as ThreadBotConfig]),
  );
  const names = new Map(rows.map((row) => [row.thread_id, row.title ?? row.thread_id]));
  const memory = BotMemory.make(settings, (threadId) => Effect.succeed(configs.get(threadId)), {
    listBots: () => Effect.succeed(rows.map((row) => ThreadId.make(row.thread_id))),
    botName: (threadId) => Effect.succeed(names.get(threadId)),
  });

  if (flags.restore !== undefined) {
    const result = yield* undoCleanupRemoval({ sql, memory, entryId: flags.restore });
    return { kind: "restore" as const, result };
  }

  // This machine's projects only: a linked machine's project cannot be read from here, so a Bot
  // with one is skipped as not classified.
  const environmentIdPath = NodePath.join(NodePath.dirname(dbPath), "environment-id");
  const resolveTitle = makeProjectTitleResolver({
    localEnvironmentId: NodeFS.existsSync(environmentIdPath)
      ? NodeFS.readFileSync(environmentIdPath, "utf8").trim() || undefined
      : undefined,
    localTitles: yield* readLocalProjectTitles(sql),
  });
  const described = yield* Effect.forEach(
    rows.filter((row) => flags.bot === undefined || row.thread_id === flags.bot),
    (row) =>
      describeCleanupBot(
        { id: row.thread_id, name: row.title ?? row.thread_id, config: configs.get(row.thread_id) },
        resolveTitle,
      ).pipe(
        Effect.map((description) => ({ threadId: ThreadId.make(row.thread_id), ...description })),
      ),
  );
  const allowance = allowUnclassifiedProjects(described, new Set(flags["allow-bot"] ?? []));
  allowedBots.push(...allowance.allowed);
  const { bots, skipped } = partitionCleanupBots(allowance.bots, configuredSkippedBots(env));

  if (seedProof !== undefined) {
    // One live Bot by its exact thread id, and only one the cleanup reads: nothing else.
    const bot = bots.find((candidate) => candidate.id === seedProof);
    if (bot === undefined) {
      return {
        kind: "seed-refused" as const,
        reason: "no live Bot the cleanup reads has that thread id",
      };
    }
    const today = miamiDay(Date.now());
    const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    const stamp = new Date()
      .toISOString()
      .replace(/[^0-9]/gu, "")
      .slice(0, 14);
    const work = "[cleanup proof] Deploys of the cleanup proof page go through Vercel.";
    const seeds = [
      { text: "[cleanup proof] The cleanup proof Vercel freeze is on", until: yesterday },
      { text: work, until: undefined },
      { text: work, until: undefined },
    ];
    const written: Array<{ readonly text: string; readonly saveId: string }> = [];
    for (const [index, seed] of seeds.entries()) {
      // The same path t3_bot_remember takes. The date goes as `until`, which Hindsight keeps in the
      // fact's metadata (`nuko_until`); the text's `(until …)` does not survive its extraction.
      const body = formatWithUntil(seed.text, seed.until) ?? seed.text;
      const saveId = `cleanup-proof-${stamp}-${index + 1}`;
      yield* memory.remember(bot.id, body, saveId, seed.until, { durable: true });
      written.push({ text: body, saveId });
    }
    return { kind: "seed" as const, bot: bot.name, written };
  }

  const owners = yield* sql<{ readonly bot_thread_id: string }>`
    SELECT bot_thread_id FROM nuko_routines WHERE kind = 'dream' ORDER BY bot_thread_id LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const ownerId = owners[0]?.bot_thread_id ?? rows[0]?.thread_id;
  const sharedAs =
    flags.bot !== undefined && !flags.shared
      ? null
      : ownerId === undefined
        ? null
        : { id: ThreadId.make(ownerId), name: names.get(ownerId) ?? ownerId };
  const startedAt = new Date().toISOString();
  const report = yield* runNightlyCleanup({
    sql,
    memory,
    occurrenceId: flags.apply ? `manual:${startedAt}` : `dry-run:${startedAt}`,
    startedAt,
    bots,
    skippedBots: skipped,
    sharedAs,
    mode: flags.apply ? "apply" : "dry-run",
    limit,
    ...(flags.apply
      ? {
          night: `${cleanupNight(startedAt)}-manual-${startedAt.slice(11, 19).replaceAll(":", "")}`,
        }
      : {}),
    // A hand run waits for slow engines longer than the nightly stage does.
    timeCapMs: 15 * 60_000,
  });
  return { kind: "run" as const, report };
});

const outcome = await Effect.runPromise(
  program.pipe(
    Effect.scoped,
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: !writes })),
    Effect.provide(Layer.mergeAll(NodeServices.layer)),
  ),
);

for (const name of allowedBots) {
  console.log(
    `allowed Bot: ${name} (--allow-bot: unreadable linked projects counted as unrestricted)`,
  );
}
if (outcome.kind === "seed-refused") {
  console.error(`--seed-proof refused: ${outcome.reason}.`);
  process.exit(2);
}
if (outcome.kind === "seed") {
  console.log(
    `Wrote ${outcome.written.length} proof lines into ${outcome.bot}'s own Hindsight memory:`,
  );
  for (const line of outcome.written) console.log(`  ${line.saveId}: ${shown(line.text)}`);
  process.exit(0);
}
if (outcome.kind === "restore") {
  const { result } = outcome;
  console.log(
    result.kind === "unavailable" || result.kind === "busy"
      ? `Not restored: ${result.message}`
      : result.kind === "not_found"
        ? "No such entry."
        : `${result.kind}: ${shown(result.entry.text)} (${result.entry.engine}, ${result.entry.memory}, ${result.entry.botName})`,
  );
  process.exit(result.kind === "restored" || result.kind === "already_restored" ? 0 : 1);
}

const report: NightlyCleanupReport = outcome.report;
// Only eligible candidates are ever named: excluded and ineligible lines are not counted or quoted.
const masked = {
  night: report.night,
  mode: report.mode,
  removed: report.removed,
  capped: report.capped,
  failed: report.failed,
  reconciled: report.reconciled,
  timedOut: report.timedOut,
  skippedBots: report.skippedBots,
  notChecked: report.notChecked,
  expiryStoreRead: expiryStoreAttached(),
  memories: report.memories.map((entry) => ({
    nightKey: entry.nightKey,
    bot: entry.bot.name,
    memory: entry.memory,
    eligible: entry.eligible,
    candidatesByReason: entry.candidatesByReason,
    rounds: entry.rounds,
    notChecked: entry.notChecked,
    outcomes: entry.outcomes.map((item) => ({
      status: item.status,
      round: item.round,
      entryId: item.entryId,
      engine: item.candidate.line.engine,
      reason: item.candidate.reason,
      detail: shown(item.candidate.detail),
      text: shown(item.candidate.line.text),
      kept: item.candidate.kept === null ? null : shown(item.candidate.kept.text),
      error: item.error === null ? null : shown(item.error),
    })),
  })),
};
console.log(
  `Memory cleanup ${report.mode} for the night of ${report.night}${report.timedOut ? " (stopped at the time cap)" : ""}`,
);
for (const note of report.notChecked) console.log(`not checked: ${note}`);
if (!masked.expiryStoreRead) {
  console.log("not checked: the expiry store was not read, so no duplicate was weighed");
}
for (const bot of report.skippedBots) console.log(`skipped Bot: ${bot.name} (${bot.reason})`);
for (const entry of masked.memories) {
  const reasons = Object.entries(entry.candidatesByReason)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
  console.log(
    `\n${entry.memory === "shared" ? "Shared memory" : entry.bot} (${entry.nightKey}): ${entry.eligible} eligible lines, candidates: ${reasons}; ${entry.rounds} search rounds`,
  );
  for (const note of entry.notChecked) console.log(`  not checked: ${note}`);
  for (const item of entry.outcomes) {
    console.log(
      `  [${item.status}] ${item.reason} (${item.engine}, round ${item.round}): ${item.text}\n      why: ${item.detail}${item.kept === null ? "" : `\n      kept: ${item.kept}`}${item.entryId === null ? "" : `\n      entry: ${item.entryId}`}${item.error === null ? "" : `\n      error: ${item.error}`}`,
    );
  }
}
const charsRead = report.memories.reduce((sum, entry) => sum + entry.charsRead, 0);
const wouldRemove = masked.memories.reduce(
  (sum, entry) => sum + entry.outcomes.filter((item) => item.status === "would-remove").length,
  0,
);
console.log(
  `\nTotals: ${report.mode === "dry-run" ? `would remove ${wouldRemove}` : `removed ${report.removed}`}, capped ${report.capped}, failed ${report.failed}${report.reconciled > 0 ? `, ${report.reconciled} earlier removals reconciled` : ""}.`,
);
console.log(
  `Tokens: 0 model tokens (the cleanup makes no model call); the eligible lines are about ${Math.ceil(charsRead / 4)} tokens.`,
);
if (flags.out !== undefined) {
  NodeFS.writeFileSync(flags.out, `${JSON.stringify(masked, null, 2)}\n`, { mode: 0o600 });
  NodeFS.chmodSync(flags.out, 0o600);
  console.log(`Report written to ${flags.out} (mode 600).`);
}
