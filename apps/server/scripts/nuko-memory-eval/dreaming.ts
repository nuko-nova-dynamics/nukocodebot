// oxlint-disable effecttsgo/node-builtin-import -- Read-only queries to the memory host's databases.
/**
 * What the engines' own consolidation produced and cost: Hindsight's observations, Honcho's
 * dreams, Graphiti's ended facts. Every query runs in a read-only transaction or a read-only graph
 * query. Paths default to the memory host's layout in scripts/nuko/README.md.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { nearDuplicate } from "../../src/nuko/memory/hygiene.ts";
import { overlapping } from "./score.ts";

const MEMORY = NodePath.join(NodeOS.homedir(), ".nuko", "memory");
const PG_SOCKET = process.env.NUKO_MEMORY_PG_SOCKET ?? NodePath.join(MEMORY, "socket");
const PG_PORT = process.env.NUKO_MEMORY_PG_PORT ?? "55479";
const REDIS_CLI = NodePath.join(MEMORY, "graphiti", ".venv", "bin", "redis-cli");
const FALKOR_SOCKET = NodePath.join(MEMORY, "socket", "falkordb.sock");

export function sql(database: string, query: string): string[][] {
  const output = NodeChildProcess.execFileSync(
    "psql",
    ["-h", PG_SOCKET, "-p", PG_PORT, "-d", database, "-X", "-A", "-t", "-F", "\t", "-c", query],
    {
      encoding: "utf8",
      env: { ...process.env, PGOPTIONS: "-c default_transaction_read_only=on" },
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return output
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("\t"));
}

export function graphQuery(graph: string, query: string): string[] {
  return NodeChildProcess.execFileSync(
    REDIS_CLI,
    ["-s", FALKOR_SOCKET, "GRAPH.RO_QUERY", graph, query],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).split("\n");
}

// The indexes graphiti-core 0.32.1 builds in each graph; its driver builds any that are missing
// when it opens the graph, a search included. A different set fails closed.
const GRAPHITI_INDEXES = [
  "Community uuid:RANGE name:FULLTEXT group_id:FULLTEXT",
  "Entity uuid:RANGE group_id:RANGE group_id:FULLTEXT name:RANGE name:FULLTEXT created_at:RANGE summary:FULLTEXT",
  "Episodic uuid:RANGE group_id:RANGE group_id:FULLTEXT created_at:RANGE valid_at:RANGE content:FULLTEXT source:FULLTEXT source_description:FULLTEXT",
  "Saga uuid:RANGE group_id:RANGE name:RANGE",
  "HAS_EPISODE uuid:RANGE group_id:RANGE",
  "HAS_MEMBER uuid:RANGE",
  "MENTIONS uuid:RANGE group_id:RANGE",
  "NEXT_EPISODE uuid:RANGE group_id:RANGE",
  "RELATES_TO uuid:RANGE group_id:RANGE group_id:FULLTEXT name:RANGE name:FULLTEXT created_at:RANGE expired_at:RANGE valid_at:RANGE invalid_at:RANGE fact:FULLTEXT",
].map(canonicalIndex);

/** One index row as "Label prop:TYPE ...", sorted, so field order does not matter. */
function canonicalIndex(row: string) {
  const [label = "", ...fields] = row.split(" ");
  return [label, ...fields.toSorted()].join(" ");
}

function graphIndexes(group: string) {
  const lines = graphQuery(group, "CALL db.indexes() YIELD label, types RETURN label, types");
  const rows: string[] = [];
  for (let index = 2; index + 1 < lines.length; index += 2) {
    const label = lines[index]!.trim();
    if (label === "" || label.startsWith("Cached execution")) break;
    const fields = [...lines[index + 1]!.matchAll(/(\w+): \[([A-Z, ]+)\]/gu)].flatMap(
      ([, field, types]) => types!.split(", ").map((type) => `${field}:${type}`),
    );
    rows.push(canonicalIndex([label, ...fields].join(" ")));
  }
  return rows.toSorted();
}

/**
 * The graphs among `groups` that a search would change: absent, or without exactly Graphiti's
 * indexes. Undefined when this machine's graph store is not the one `graphitiUrl` searches.
 */
export async function graphsSearchWouldChange(
  groups: ReadonlyArray<string>,
  graphitiUrl: URL,
): Promise<string[] | undefined> {
  if (!NodeFS.existsSync(REDIS_CLI) || !NodeFS.existsSync(FALKOR_SOCKET)) return undefined;
  // Only this machine's Graphiti service, on this socket, is checked here.
  const local = new Set(
    Object.values(NodeOS.networkInterfaces()).flatMap((entries) =>
      (entries ?? []).map(({ address }) => address),
    ),
  );
  const addresses = await NodeDnsPromises.lookup(graphitiUrl.hostname, { all: true }).catch(
    () => [],
  );
  if (addresses.length === 0 || !addresses.every(({ address }) => local.has(address))) {
    return undefined;
  }
  const serviceEnv = NodePath.join(MEMORY, "graphiti.env");
  const socketLine = NodeFS.existsSync(serviceEnv)
    ? NodeFS.readFileSync(serviceEnv, "utf8")
        .split("\n")
        .find((line) => line.startsWith("GRAPHITI_FALKORDB_SOCKET="))
    : undefined;
  if (
    socketLine?.slice("GRAPHITI_FALKORDB_SOCKET=".length).replace(/^"|"$/gu, "") !== FALKOR_SOCKET
  ) {
    return undefined;
  }
  const expected = GRAPHITI_INDEXES.toSorted().join("\n");
  const listed = new Set(
    NodeChildProcess.execFileSync(REDIS_CLI, ["-s", FALKOR_SOCKET, "GRAPH.LIST"], {
      encoding: "utf8",
    }).split("\n"),
  );
  return groups.filter(
    (group) => !listed.has(group) || graphIndexes(group).join("\n") !== expected,
  );
}

const NUMBER = /\d+(?:[.,:]\d+)*/gu;
// Consolidation dates an observation from its facts' timestamps, so a date is not a made-up detail.
const DATE =
  /\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?|\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?|(?:19|20)\d{2})\b/gu;

/** Numbers in an observation that none of its source facts says: a detail the merge made up. */
export function unsupportedNumbers(observation: string, sources: ReadonlyArray<string>) {
  const numbers = (text: string) => text.replace(DATE, " ").match(NUMBER) ?? [];
  const said = new Set(sources.flatMap(numbers));
  return [...new Set(numbers(observation))].filter((value) => !said.has(value));
}

interface BankStats {
  readonly bank: string;
  readonly raw: number;
  readonly observations: number;
  readonly strictRepeats: number;
  readonly looseRepeats: number;
  readonly unsupported: number;
  readonly orphaned: number;
  readonly failed: number;
  readonly samples: ReadonlyArray<string>;
}

function hindsightStats(): BankStats[] {
  const banks = sql(
    "hindsight",
    "select bank_id, count(*) filter (where fact_type <> 'observation'), count(*) filter (where fact_type = 'observation'), count(*) filter (where consolidation_failed_at is not null) from memory_units where bank_id like 'nuko-%' group by 1 order by 3 desc",
  );
  return banks.map(([bank, raw, observations, failed]) => {
    const rows = sql(
      "hindsight",
      `select o.id, replace(o.text, E'\\n', ' '), coalesce(json_agg(replace(s.text, E'\\n', ' ')) filter (where s.id is not null), '[]') from memory_units o left join memory_units s on s.id = any(o.source_memory_ids) where o.bank_id = '${bank!.replace(/'/gu, "''")}' and o.fact_type = 'observation' group by o.id, o.text`,
    );
    const texts = rows.map((row) => row[1]!);
    let strictRepeats = 0;
    let looseRepeats = 0;
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        if (nearDuplicate(texts[i]!, texts[j]!)) strictRepeats += 1;
        else if (overlapping(texts[i]!, texts[j]!, 0.7)) looseRepeats += 1;
      }
    }
    const samples: string[] = [];
    let unsupported = 0;
    let orphaned = 0;
    for (const [, text, sourcesJson] of rows) {
      const sources = JSON.parse(sourcesJson!) as string[];
      if (sources.length === 0) {
        orphaned += 1;
        continue;
      }
      const extra = unsupportedNumbers(text!, sources);
      if (extra.length > 0) {
        unsupported += 1;
        if (samples.length < 4)
          samples.push(`${text!.slice(0, 160)} [not in sources: ${extra.join(", ")}]`);
      }
    }
    return {
      bank: bank!,
      raw: Number(raw),
      observations: Number(observations),
      strictRepeats,
      looseRepeats,
      unsupported,
      orphaned,
      failed: Number(failed),
      samples,
    };
  });
}

export async function dreamingReport() {
  const lines: string[] = [];
  const data: Record<string, unknown> = {};
  if (!NodeFS.existsSync(PG_SOCKET)) {
    return { lines: ["Skipped: the memory host's database socket is not on this machine."], data };
  }
  const banks = hindsightStats();
  data.hindsight = banks;
  lines.push("Hindsight observations (consolidated from raw facts):", "");
  lines.push(
    "| Bank | raw facts | observations | repeats (same words) | repeats (70% word overlap) | numbers not in sources | no sources | failed |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const bank of banks) {
    lines.push(
      `| ${bank.bank} | ${bank.raw} | ${bank.observations} | ${bank.strictRepeats} | ${bank.looseRepeats} | ${bank.unsupported} | ${bank.orphaned} | ${bank.failed} |`,
    );
  }
  const samples = banks.flatMap((bank) => bank.samples.map((sample) => `${bank.bank}: ${sample}`));
  if (samples.length > 0)
    lines.push(
      "",
      "Observations with a number none of their facts says:",
      ...samples.map((sample) => `- ${sample}`),
    );

  const cost = sql(
    "hindsight",
    "select operation, coalesce(model, 'embedding or reranker'), count(*), coalesce(sum(input_tokens), 0), coalesce(sum(output_tokens), 0), round(avg(duration_ms)) from llm_requests where started_at > now() - interval '24 hours' and status = 'success' group by 1, 2 order by 1, 2",
  );
  data.hindsightCost24h = cost;
  lines.push("", "Hindsight model calls in the last 24 hours:", "");
  lines.push(
    "| Operation | Model | calls | input tokens | output tokens | avg ms |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const row of cost) lines.push(`| ${row.join(" | ")} |`);

  const dreams = sql(
    "honcho",
    "select to_char(started_at, 'YYYY-MM-DD HH24:MI'), dream_type, trigger_reason, status, created_count, removed_count, round(extract(epoch from finished_at - started_at)) from dream_runs order by started_at",
  );
  const levels = sql(
    "honcho",
    "select level, count(*) from documents where deleted_at is null group by 1 order by 1",
  );
  data.honcho = { dreams, levels };
  lines.push("", "Honcho dreams:", "");
  lines.push(
    "| Started | type | trigger | status | created | removed | seconds |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const row of dreams) lines.push(`| ${row.join(" | ")} |`);
  lines.push(
    "",
    `Honcho conclusions by level: ${levels.map(([level, count]) => `${level} ${count}`).join(", ")}`,
  );

  if (NodeFS.existsSync(REDIS_CLI) && NodeFS.existsSync(FALKOR_SOCKET)) {
    const graphs = NodeChildProcess.execFileSync(REDIS_CLI, ["-s", FALKOR_SOCKET, "GRAPH.LIST"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((name) => name.startsWith("nuko-"));
    const count = (graph: string, query: string) => Number(graphQuery(graph, query)[1] ?? 0);
    const rows = graphs
      .map((graph) => ({
        graph,
        episodes: count(graph, "MATCH (e:Episodic) RETURN count(e)"),
        facts: count(graph, "MATCH ()-[r:RELATES_TO]->() RETURN count(r)"),
        ended: count(
          graph,
          "MATCH ()-[r:RELATES_TO]->() WHERE r.invalid_at IS NOT NULL RETURN count(r)",
        ),
      }))
      .filter((row) => row.episodes >= 20 || row.graph === "nuko-shared")
      .sort((a, b) => b.episodes - a.episodes);
    data.graphiti = rows;
    lines.push("", "Graphiti graphs with at least 20 episodes, and the shared graph:", "");
    lines.push("| Graph | episodes | facts | ended facts |", "| --- | --- | --- | --- |");
    for (const row of rows)
      lines.push(`| ${row.graph} | ${row.episodes} | ${row.facts} | ${row.ended} |`);
  }
  return { lines, data };
}
