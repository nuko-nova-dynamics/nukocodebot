import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as ServerConfig from "../src/config.ts";
import * as NukoBotChat from "../src/nuko/botChat/BotChatService.ts";
import { ensureBotWakeBatch } from "../src/nuko/botWakeBatch.ts";
import { setNukoOwner } from "../src/nuko/owner.ts";
import { RSI_APPROVAL_CARD_OPTIONS } from "../src/nuko/rsi/approvalCards.ts";
import { reportApprovedRules } from "../src/nuko/rsi/approvedRules.ts";
import * as RsiService from "../src/nuko/rsi/RsiService.ts";
import { chiefBot } from "../src/nuko/tellChief.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";

const arg = (name: string, or?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  const value = i < 0 ? or : process.argv[i + 1];
  if (value === undefined) throw new Error(`Pass --${name}`);
  return value;
};
const from = arg("db", `${process.env.HOME}/.nuko/userdata/statev2.sqlite`);
const folder = mkdtempSync(join(tmpdir(), "nuko-rules-preview-"));
const copyPath = join(folder, "copy.sqlite");
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const copyRows = () => {
  const live = new DatabaseSync(from, { readOnly: true });
  const copy = new DatabaseSync(copyPath);
  copy.exec("PRAGMA foreign_keys = OFF");
  const wanted = "(tbl_name LIKE 'nuko_rsi_%' OR tbl_name = 'nuko_bot_questions')";
  const put = (table: string, rows: ReadonlyArray<Record<string, unknown>>) => {
    for (const row of rows) {
      const keys = Object.keys(row);
      copy.prepare(`INSERT INTO ${quote(table)} (${keys.map(quote).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(Object.values(row) as Array<string>));
    }
  };
  const things = live.prepare(`SELECT type, name, sql FROM sqlite_master WHERE ${wanted} AND sql IS NOT NULL`).all() as Array<{ type: string; name: string; sql: string }>;
  for (const { name } of copy.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${wanted}`).all() as Array<{ name: string }>) copy.exec(`DROP TABLE ${quote(name)}`);
  for (const { sql } of things.filter(({ type }) => type === "table")) copy.exec(sql);
  copy.exec("BEGIN");
  for (const { name } of things.filter(({ type }) => type === "table")) put(name, live.prepare(`SELECT * FROM ${quote(name)}`).all() as never);
  const known = new Set((copy.prepare("SELECT name FROM pragma_table_info('orchestration_v2_projection_threads')").all() as Array<{ name: string }>).map(({ name }) => name));
  put("orchestration_v2_projection_threads", (live.prepare("SELECT * FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.botConfig') IS NOT NULL").all() as Array<Record<string, unknown>>).map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => known.has(key)))));
  copy.exec("COMMIT");
  for (const { sql } of things.filter(({ type }) => type !== "table")) copy.exec(sql);
  copy.close();
  live.close();
};

const preview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rsi = yield* RsiService.RsiService;
  const chat = yield* NukoBotChat.NukoBotChat;
  yield* ensureBotWakeBatch(sql);
  const ideas = sql<{ readonly id: string; readonly title: string; readonly stage: string; readonly bot: string | null; readonly why: string | null }>`
    SELECT i.id, i.title, i.stage, t.title AS bot, i.decision_reason AS why FROM nuko_rsi_improvements i
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = i.bot_thread_id ORDER BY i.title, bot`;
  const openCards = sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM nuko_bot_questions WHERE status = 'open' AND source_key LIKE 'rsi:approval:%'`.pipe(Effect.map(([row]) => row?.n ?? 0));
  const before = new Map((yield* ideas).map((idea) => [idea.id, idea.stage]));
  const show = Effect.fnUntraced(function* (heading: string) {
    console.log(`\n${heading}`);
    let changes = 0;
    for (const { id, title, stage, bot, why } of yield* ideas) {
      if (before.get(id) === stage) continue;
      changes += 1;
      console.log(`- ${title} (${bot ?? "?"}): ${before.get(id)} -> ${stage}${why === null ? "" : `. ${why}`}`);
      before.set(id, stage);
    }
    if (changes === 0) console.log("- nothing changed");
  });
  const count = (stage: string) => [...before.values()].filter((one) => one === stage).length;
  console.log(`Copied ${before.size} ideas: ${count("verified")} approved by the judge, ${count("evaluated")} waiting for a verdict. Open cards, one per idea: ${yield* openCards}.`);
  yield* rsi.reconcile();
  yield* show("1. Right after the upgrade");
  yield* rsi.reconcile();
  yield* show("2. After the new verdicts (this preview says yes to every idea; the real judge sees the Bot's instructions and will reject some)");
  console.log(`Open cards now: ${yield* openCards}.`);
  const nowMs = Date.now();
  const told = yield* reportApprovedRules(sql, yield* rsi.approvedRules(), nowMs);
  const wakes = yield* sql<{ readonly bot: string | null; readonly text: string }>`
    SELECT t.title AS bot, w.text FROM nuko_bot_wakes w LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = w.bot_thread_id`;
  console.log(`\n3. Messages: ${told ? wakes.length : 0}. A second one within a day: ${yield* reportApprovedRules(sql, yield* rsi.approvedRules(), nowMs + 3_600_000)}`);
  for (const { bot, text } of wakes) console.log(`To ${bot}:\n${text}`);
  yield* show("   Refused before anybody is asked");
  const chief = yield* chiefBot(sql, true);
  if (chief === null) console.log("\nNo Bot is named chief of staff, so nobody is told.");
  let titles = ((yield* rsi.approvedRules()) ?? []).map(({ title }) => title);
  if (chief === null || titles.length === 0) return console.log("\nNo rule waits, so no card.");
  const all = titles.length;
  let asked = yield* rsi.askAboutRules(chief, titles).pipe(Effect.option);
  while (asked._tag === "None" && titles.length > 1) {
    titles = titles.slice(0, -1);
    asked = yield* rsi.askAboutRules(chief, titles).pipe(Effect.option);
  }
  if (asked._tag === "None") return console.log("\nThe card could not be made.");
  const { questionId } = asked.value;
  const card = (yield* chat.openQuestions(ThreadId.make(chief))).find((one) => one.questionId === questionId);
  console.log(`\n4. The card (${titles.length} of ${all} rules fit):\n${card?.question}\n[${RSI_APPROVAL_CARD_OPTIONS.map(({ label, detail }) => `${label}: ${detail}`).join("] [")}]`);
  const applied = yield* rsi.applyApprovalCardAnswer({ botThreadId: chief, improvementId: "rules", questionId, revision: 1, answer: { option: 0 } });
  const [left] = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM nuko_rsi_improvements WHERE stage = 'verified' AND approval_question_id = ${questionId}`;
  yield* show(`5. After one yes: ${left?.n ?? 0} failures\nThe chief reads: ${applied.note ?? ""}`);
  const full = yield* sql<{ readonly bot: string | null; readonly rules: number; readonly chars: number }>`
    SELECT t.title AS bot, COUNT(*) AS rules, SUM(length(json_extract(s.value, '$.rule')) + 13) AS chars
    FROM nuko_rsi_policy_versions p, json_each(p.policy_json, '$.strategies') s
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.bot_thread_id
    WHERE p.active = 1 AND p.policy_kind = 'behavior' AND json_extract(s.value, '$.retiredAt') IS NULL
    GROUP BY p.bot_thread_id ORDER BY rules DESC`;
  console.log("\nLearned rules per Bot after the yes (limits: 10 rules, 1800 characters, here about):");
  for (const { bot, rules, chars } of full) console.log(`- ${bot}: ${rules} rules, ${chars} characters`);
  const [last] = yield* sql<{ readonly id: string; readonly bot_thread_id: string; readonly title: string }>`
    SELECT i.id, i.bot_thread_id, i.title FROM nuko_rsi_policy_versions p JOIN nuko_rsi_improvements i ON i.id = p.improvement_id
    WHERE p.active = 1 AND i.stage = 'adopted' ORDER BY p.created_at DESC, p.version DESC LIMIT 1`;
  if (last === undefined) return console.log("\nNothing to roll back.");
  const back = yield* rsi.decideImprovement({ botThreadId: ThreadId.make(last.bot_thread_id), improvementId: last.id, decision: "rollback" }).pipe(Effect.result);
  yield* show(`6. One rollback, "${last.title}": ${back._tag === "Success" ? "done" : back.failure.message}`);
});

setNukoOwner({ name: arg("owner", "the owner"), pronouns: "they" });
try {
  const file = SqlitePersistence.layerFromPath(copyPath);
  const services = Layer.merge(NodeServices.layer, NodeCrypto.layer);
  await Effect.runPromise(Effect.scoped(Layer.build(file.pipe(Layer.provide(services)))) as Effect.Effect<unknown>);
  copyRows();
  const layer = RsiService.makeLayer({ runVerifier: () => Effect.succeed({ verdict: "approved", verifierThreadId: "preview", verifierModel: "preview" }) }).pipe(
    Layer.provideMerge(Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({}))),
    Layer.provideMerge(file),
    Layer.provideMerge(ServerConfig.layerTest(folder, { prefix: "nuko-rules-preview-state-" })),
    Layer.provideMerge(services),
  );
  await Effect.runPromise(preview.pipe(Effect.provide(layer)) as Effect.Effect<void>);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
process.exit(0);
