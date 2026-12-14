// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- A command-line eval prints and writes a report.
/**
 * Nuko's memory eval; docs/nuko/research/memory-eval-2026-12.md explains each suite and number.
 * Every live call is a read. `coverage`, `traffic` and `replay` need a copy of Nuko's database.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";

import { memoryEngines } from "../../src/nuko/memory/BotMemory.ts";
import {
  honchoOwnerPeer,
  type MemorySettings,
  readGraphitiConfig,
  readHonchoConfig,
  readMemoryConfig,
} from "../../src/nuko/memory/config.ts";
import { type BotAlias, BOTS, CASES } from "./cases.ts";
import { coverageReport } from "./coverage.ts";
import { dreamingReport, graphsSearchWouldChange } from "./dreaming.ts";
import { type TurnSample, toolSample, turnSample } from "./live.ts";
import { reliabilityReport, runWriter } from "./reliability.ts";
import { replayReport } from "./replay.ts";
import { mean, percentile } from "./score.ts";
import { trafficReport } from "./traffic.ts";

const { values: args } = NodeUtil.parseArgs({
  // `vp run nuko:memory-eval -- --suite ...` forwards the separator too.
  args: process.argv.slice(2).filter((arg, index) => index !== 0 || arg !== "--"),
  options: {
    suite: { type: "string", default: "live,reliability,dreaming" },
    runs: { type: "string", default: "3" },
    env: { type: "string", default: NodePath.join(NodeOS.homedir(), ".nuko", "service.env") },
    case: { type: "string" },
    out: { type: "string" },
    "state-db": { type: "string" },
    /** The owner's name as Settings has it; gives the Honcho peer when NUKO_HONCHO_USER_PEER is unset. */
    "owner-name": { type: "string" },
    since: { type: "string" },
    limit: { type: "string", default: "80" },
    bot: { type: "string", default: "nico" },
    days: { type: "string", default: "14" },
    model: { type: "string" },
    writer: { type: "string" },
    /** Comma-separated subset of hindsight,honcho,graphiti; the others are left out. */
    engines: { type: "string" },
  },
});

if (args.writer !== undefined) {
  await runWriter(args.writer);
  process.exit(0);
}

/** `service.env` holds one literal KEY=value per line; values are never printed. */
function readEnv(path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.NUKO_HINDSIGHT_URL !== undefined || !NodeFS.existsSync(path)) return env;
  for (const line of NodeFS.readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim());
    if (match !== null) env[match[1]!] = match[2]!.replace(/^"(.*)"$/u, "$1");
  }
  return env;
}

const env = readEnv(args.env);
const warn = (message: string) => console.warn(message);
const chosen = new Set((args.engines ?? "hindsight,honcho,graphiti").split(","));
for (const name of chosen) {
  if (!["hindsight", "honcho", "graphiti"].includes(name)) {
    throw new Error(`--engines takes hindsight, honcho and graphiti, not ${name}.`);
  }
}
const settings: MemorySettings = {
  hindsight: chosen.has("hindsight") ? readMemoryConfig(env, warn) : undefined,
  honcho: chosen.has("honcho") ? readHonchoConfig(env, warn) : undefined,
  graphiti: chosen.has("graphiti") ? readGraphitiConfig(env, warn) : undefined,
};
const suites = new Set(args.suite.split(","));
if (
  args.engines !== undefined &&
  [...suites].some((suite) => suite !== "live" && suite !== "traffic")
) {
  throw new Error("--engines applies to the live and traffic suites only.");
}

const runs = Math.max(1, Number(args.runs) || 3);
const cases = CASES.filter(
  ({ id }) => args.case === undefined || args.case.split(",").includes(id),
);
const report: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  runs,
  engines: [...chosen],
};
const lines: string[] = [];
const say = (line = "") => {
  lines.push(line);
  console.log(line);
};

const ms = (value: number) => (Number.isNaN(value) ? "–" : `${Math.round(value)}`);
const pct = (value: number) => (Number.isNaN(value) ? "–" : `${(value * 100).toFixed(0)}%`);

function latencyRows(samples: ReadonlyArray<TurnSample>, label: string) {
  const rows: string[] = [];
  const row = (name: string, values: number[], timeouts: number, total: number) =>
    rows.push(
      `| ${label} | ${name} | ${values.length} | ${ms(percentile(values, 50))} | ${ms(percentile(values, 95))} | ${ms(percentile(values, 99))} | ${total === 0 ? "–" : pct(timeouts / total)} |`,
    );
  for (const pass of ["cold", "warm"] as const) {
    const chosen = samples.filter((sample) => (pass === "cold") === (sample.pass === 1));
    if (chosen.length === 0) continue;
    row(
      `end to end (${pass})`,
      chosen.map((sample) => sample.ms),
      chosen.filter((sample) => sample.engines.some((entry) => entry.missed > 0 || entry.down))
        .length,
      chosen.length,
    );
    for (const engine of ["hindsight", "graphiti", "honcho"] as const) {
      const engineSamples = chosen.flatMap((sample) =>
        sample.engines.filter((entry) => entry.engine === engine),
      );
      if (engineSamples.length === 0) continue;
      row(
        `${engine} (${pass})`,
        engineSamples.map((entry) => entry.ms),
        engineSamples.filter((entry) => entry.missed > 0 || entry.down).length,
        engineSamples.length,
      );
    }
  }
  return rows;
}

function accuracyRows(samples: ReadonlyArray<TurnSample>, label: string) {
  const byCase = new Map<string, TurnSample[]>();
  for (const sample of samples)
    byCase.set(sample.caseId, [...(byCase.get(sample.caseId) ?? []), sample]);
  const answerable = [...byCase.values()].filter((list) => list[0]!.score.recall !== undefined);
  const all = [...byCase.values()].flat();
  const hitAt = (k: number) =>
    mean(
      answerable
        .flat()
        .map((sample) =>
          sample.score.firstHit !== undefined && sample.score.firstHit <= k ? 1 : 0,
        ),
    );
  const staleCases = [...byCase.values()].filter((list) =>
    list.some((sample) => sample.score.stale.length > 0),
  );
  return [
    `| ${label} | ${pct(hitAt(1))} | ${pct(hitAt(3))} | ${pct(hitAt(10))} | ${pct(mean(answerable.flat().map((sample) => sample.score.recall ?? 0)))} | ${pct(mean(all.flatMap((sample) => (sample.score.precision === undefined ? [] : [sample.score.precision]))))} | ${staleCases.length} of ${[...byCase.values()].filter((list) => (CASES.find(({ id }) => id === list[0]!.caseId)?.stale ?? []).length > 0).length} | ${mean(all.map((sample) => sample.score.duplicatePairs)).toFixed(2)} | ${mean(all.map((sample) => sample.score.lines)).toFixed(1)} | ${Math.round(mean(all.map((sample) => sample.injectedChars)) / 4)} |`,
  ];
}

/**
 * Searching a Graphiti graph builds its missing indexes, so the live suites run only when every
 * graph they could search (each eval Bot's, the shared one, and the chief's mapped Bots') has them.
 */
async function readOnlySettings(): Promise<MemorySettings> {
  if (settings.graphiti === undefined) return settings;
  const bots = new Set([...Object.values(BOTS), ...(settings.hindsight?.bots.keys() ?? [])]);
  const groups = [
    "nuko-shared",
    ...[...bots].map((bot) => `nuko-bot-${bot.replace(/[^A-Za-z0-9_-]/gu, "-")}`.slice(0, 100)),
  ];
  const changed = await graphsSearchWouldChange(groups, settings.graphiti.url);
  if (changed === undefined) {
    say(
      "Graphiti is left out: its graph store is not on this machine, so the eval cannot check that a search would only read.",
    );
    return { ...settings, graphiti: undefined };
  }
  if (changed.length > 0) {
    throw new Error(
      `A search would build indexes in these Graphiti graphs: ${changed.join(", ")}. Nothing was searched.`,
    );
  }
  return settings;
}
const liveSettings =
  suites.has("live") || suites.has("traffic") ? await readOnlySettings() : settings;

if (suites.has("live")) {
  const engines = memoryEngines(liveSettings);
  if (engines.length === 0) throw new Error("No memory engine is configured; check --env.");
  const samples: TurnSample[] = [];
  for (let pass = 1; pass <= runs; pass++) {
    for (const evalCase of cases) {
      samples.push(
        await Effect.runPromise(turnSample(liveSettings, engines, evalCase, pass, false)),
      );
    }
  }
  for (const evalCase of cases) {
    samples.push(await Effect.runPromise(turnSample(liveSettings, engines, evalCase, 1, true)));
    samples.push(await Effect.runPromise(toolSample(liveSettings, engines, evalCase, 1)));
  }
  const turn = samples.filter(({ path }) => path === "turn");
  const uncapped = samples.filter(({ path }) => path === "turn-uncapped");
  const tool = samples.filter(({ path }) => path === "tool");
  say("## Accuracy");
  say();
  say(
    "| Path | hit@1 | hit@3 | hit@10 | recall | precision | stale leaked | duplicate pairs per answer | lines per answer | memory tokens per answer (chars ÷ 4) |",
  );
  say("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  say(accuracyRows(turn, "pre-turn recall (live budgets)")[0]);
  say(accuracyRows(uncapped, "pre-turn recall (no deadline)")[0]);
  say(accuracyRows(tool, "t3_bot_recall")[0]);
  say();
  say("## Speed (ms)");
  say();
  say("| Path | Step | n | p50 | p95 | p99 | not searched (late or failed) |");
  say("| --- | --- | --- | --- | --- | --- | --- |");
  for (const row of latencyRows(turn, "pre-turn recall")) say(row);
  for (const row of latencyRows(uncapped, "no deadline")) say(row);
  for (const row of latencyRows(tool, "t3_bot_recall")) say(row);
  say();
  say("## Per case (pre-turn recall, live budgets)");
  say();
  say("| Case | Kind | first hit | recall | stale | not searched | p50 ms |");
  say("| --- | --- | --- | --- | --- | --- | --- |");
  for (const evalCase of cases) {
    const list = turn.filter(({ caseId }) => caseId === evalCase.id);
    say(
      `| ${evalCase.id} | ${evalCase.kind} | ${list.map(({ score }) => score.firstHit ?? "–").join(",")} | ${list.map(({ score }) => (score.recall === undefined ? "–" : pct(score.recall))).join(",")} | ${list.reduce((sum, { score }) => sum + score.stale.length, 0)} | ${list.filter(({ engines }) => engines.some((entry) => entry.missed > 0 || entry.down)).length}/${list.length} | ${ms(
        percentile(
          list.map((sample) => sample.ms),
          50,
        ),
      )} |`,
    );
  }
  report.live = samples;
}

if (suites.has("traffic")) {
  if (args["state-db"] === undefined) throw new Error("--suite traffic needs --state-db <copy>.");
  const traffic = await trafficReport(
    liveSettings,
    memoryEngines(liveSettings),
    args["state-db"],
    Math.max(1, Number(args.limit) || 80),
  );
  say();
  say("## Real traffic (recent messages that started Bot turns, live budgets)");
  say();
  for (const line of traffic.lines) say(line);
  report.traffic = traffic.data;
}

if (suites.has("reliability")) {
  const reliability = await reliabilityReport(import.meta.filename);
  say();
  say("## Reliability (stand-in engines)");
  say();
  say("| Scenario | turn ms | lines | named as missed | notice | result |");
  say("| --- | --- | --- | --- | --- | --- |");
  for (const row of reliability) {
    say(
      `| ${row.scenario} | ${ms(row.ms)} | ${row.lines} | ${row.missed} | ${row.notice} | ${row.result} |`,
    );
  }
  report.reliability = reliability;
}

if (suites.has("dreaming")) {
  const dreaming = await dreamingReport();
  say();
  say("## Dreaming (the engines' own consolidation)");
  say();
  for (const line of dreaming.lines) say(line);
  report.dreaming = dreaming.data;
}

if (suites.has("coverage")) {
  if (args["state-db"] === undefined) throw new Error("--suite coverage needs --state-db <copy>.");
  // The engine writes as NUKO_HONCHO_USER_PEER, else as a peer named after the owner.
  const ownerPeer =
    env.NUKO_HONCHO_USER_PEER?.trim() ||
    (args["owner-name"] === undefined ? undefined : honchoOwnerPeer(args["owner-name"]));
  if (ownerPeer === undefined)
    throw new Error(
      "--suite coverage needs the owner's Honcho peer: set NUKO_HONCHO_USER_PEER in the env file or pass --owner-name.",
    );
  const coverage = await coverageReport(args["state-db"], args.since, ownerPeer);
  say();
  say("## Write coverage (the owner's messages that reached the learning engines)");
  say();
  for (const line of coverage.lines) say(line);
  report.coverage = coverage.data;
}

if (suites.has("replay")) {
  if (args["state-db"] === undefined) throw new Error("--suite replay needs --state-db <copy>.");
  if (!(args.bot in BOTS)) throw new Error(`--bot is one of ${Object.keys(BOTS).join(", ")}.`);
  const replay = await replayReport({
    stateDb: args["state-db"],
    bot: args.bot as BotAlias,
    days: Math.max(1, Number(args.days) || 14),
    model: args.model,
    hindsight: settings.hindsight,
  });
  say();
  say("## Replay: one dream over recent chat, nothing written");
  say();
  for (const line of replay.lines) say(line);
  report.replay = replay.data;
}

const out =
  args.out ??
  NodePath.join(
    import.meta.dirname,
    "../../../../evals/runs/memory",
    `${new Date().toISOString().replace(/[:.]/gu, "-")}.json`,
  );
NodeFS.mkdirSync(NodePath.dirname(out), { recursive: true });
NodeFS.writeFileSync(out, JSON.stringify({ ...report, summary: lines }, null, 2));
console.log(`\nReport: ${out}`);
