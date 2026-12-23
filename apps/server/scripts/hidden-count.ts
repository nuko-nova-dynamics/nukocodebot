import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const arg = (name: string, or?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  const value = i < 0 ? or : process.argv[i + 1];
  if (value === undefined) throw new Error(`Pass --${name}`);
  return value;
};
const here = new URL("..", import.meta.url).pathname.replace(/\/$/u, "");
const live = `${arg("live").replace(/\/$/u, "")}/apps/server`;
const db = arg("db", `${process.env.HOME}/.nuko/userdata/statev2.sqlite`);
const DAY = 86_400_000;
const from = Date.parse(arg("from"));
const until = Date.parse(arg("until"));
const old = await import(`${live}/src/nuko/dayReview/collector.ts`);
const mine = await import(`${here}/src/nuko/dayReview/collector.ts`);
const { makePrivateThreads } = await import(`${here}/src/nuko/dayReview/privateThreads.ts`);
const RULES = ["own_words", "forgotten", "repeated", "private_time", "unread"];

const count = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const total = { threads: 0, live: 0, mine: 0, both: 0, onlyLive: 0, onlyMine: 0 };
  const byRule = new Map<string, { all: number; alone: number }>();
  console.log("day, threads, hidden live, hidden new, both, only live, only new, new by rule");
  for (let start = from; start < until; start += DAY) {
    const window = {
      machine: "here",
      environmentId: null,
      windowStart: new Date(start).toISOString(),
      windowEnd: new Date(Math.min(until, start + DAY)).toISOString(),
      maxThreads: 5_000,
    };
    const cpu = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1_000_000; };
    const zero = cpu();
    const before = yield* old.collectLocalThreads(sql, window);
    const middle = cpu();
    const after = yield* mine.collectLocalThreads(sql, window, yield* makePrivateThreads(sql, window.windowStart));
    const seconds = `CPU seconds live ${(middle - zero).toFixed(1)} new ${(cpu() - middle).toFixed(1)}`;
    const hiddenLive = new Set(before.filter((t: any) => t.title === "[withheld: private]").map((t: any) => t.threadId));
    const day = { threads: after.length, live: hiddenLive.size, mine: 0, both: 0, onlyLive: 0, onlyMine: 0 };
    const rules = new Map<string, number>();
    for (const { threadId, hiddenBy } of after) {
      const was = hiddenLive.has(threadId);
      if (hiddenBy !== null) {
        day.mine += 1;
        rules.set(hiddenBy, (rules.get(hiddenBy) ?? 0) + 1);
        const rule = byRule.get(hiddenBy) ?? { all: 0, alone: 0 };
        byRule.set(hiddenBy, { all: rule.all + 1, alone: rule.alone + (was ? 0 : 1) });
      }
      if (was && hiddenBy !== null) day.both += 1;
      else if (was) day.onlyLive += 1;
      else if (hiddenBy !== null) day.onlyMine += 1;
    }
    for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += day[key];
    console.log([window.windowStart.slice(0, 10), day.threads, day.live, day.mine, day.both, day.onlyLive, day.onlyMine, RULES.map((r) => `${r} ${rules.get(r) ?? 0}`).join(" "), seconds].join(", "));
  }
  console.log(`\nTotal (a thread counts once per day it changed): ${total.threads} threads. Hidden live ${total.live}, hidden new ${total.mine}, by both ${total.both}, only live ${total.onlyLive}, only new ${total.onlyMine}.`);
  for (const rule of RULES) { const { all, alone } = byRule.get(rule) ?? { all: 0, alone: 0 }; console.log(`- ${rule}: ${all}, of which not hidden live: ${alone}`); }
  const control = yield* Effect.promise(() => import(`${here}/src/nuko/memory/controlRules.ts`));
  const { isPrivateText } = yield* Effect.promise(() => import(`${here}/src/nuko/memory/privateText.ts`));
  const { readMessage } = yield* Effect.promise(() => import(`${here}/src/nuko/dayReview/privateThreads.ts`));
  const rows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
    SELECT m.thread_id, m.payload_json FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE json_extract(t.payload_json, '$.botConfig.enabled') = 1 AND m.role = 'user'
      AND m.created_at > ${new Date(from).toISOString()} AND m.created_at <= ${new Date(until).toISOString()}`;
  const rulesOf = new Map<string, any>();
  const said = { owner: 0, privateWords: 0, byId: 0, loose: 0, states: 0 };
  for (const row of rows) {
    const one = readMessage(row.payload_json);
    if (one?.byOwner !== true) continue;
    said.owner += 1;
    const rules = rulesOf.get(row.thread_id) ?? (yield* control.loadActiveControlRulesReadOnly(sql, row.thread_id as any));
    rulesOf.set(row.thread_id, rules);
    if (isPrivateText(one.text)) said.privateWords += 1;
    else if (rules.some((rule: any) => rule.excludedMessageIds.includes(one.id))) said.byId += 1;
    else if (control.isMessageSuppressedByControlRules(rules, undefined, one.text)) {
      said.loose += 1;
      if (control.isClaimForgotten(rules, one.text)) said.states += 1;
    }
  }
  console.log(`\nOwner messages to Bots here: ${said.owner}. Left out of the corrections reader for private words ${said.privateWords}, by message id ${said.byId}, by a rule's text ${said.loose}. Of those last, ${said.states} really state the claim and ${said.loose - said.states} only share its topic.`);
});
await Effect.runPromise(count.pipe(Effect.provide(NodeSqliteClient.layer({ filename: db, readonly: true }))) as Effect.Effect<void>);
