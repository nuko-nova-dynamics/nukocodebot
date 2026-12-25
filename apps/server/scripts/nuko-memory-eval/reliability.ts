// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Stand-in engines and a writer process own their timers.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  type MemorySettings,
  readGraphitiConfig,
  readHonchoConfig,
  readMemoryConfig,
} from "../../src/nuko/memory/config.ts";
import { makeTurnMemory } from "../../src/nuko/memory/turnMemory.ts";
import { parseInjected } from "./score.ts";

type Engine = "hindsight" | "graphiti" | "honcho";

interface Mode {
  /** How long a search waits before it answers. */
  delayMs: number;
  /** A status other than 200 fails the request. */
  status: number;
  /** Writes fail with 503 while set. */
  rejectWrites: boolean;
}

interface StandIn {
  readonly url: string;
  readonly mode: Mode;
  /** Ids of the writes the engine accepted. */
  readonly accepted: Set<string>;
  /** Writes it refused. */
  refused: number;
  readonly close: () => Promise<void>;
}

const now = () => new Date().toISOString();

function answer(
  engine: Engine,
  path: string,
  body: Record<string, unknown>,
  standIn: StandIn,
): { status: number; json: unknown; write?: true } {
  const write =
    (engine === "graphiti" && path === "/v1/episodes") ||
    (engine === "honcho" && /\/messages$/u.test(path));
  if (write) {
    if (standIn.mode.rejectWrites) {
      standIn.refused += 1;
      return { status: 503, json: { error: "stand-in refuses writes" }, write: true };
    }
    if (engine === "graphiti") standIn.accepted.add(String(body.id));
    else {
      for (const message of (body.messages as Array<{ metadata: { nuko_message_id: string } }>) ??
        []) {
        standIn.accepted.add(message.metadata.nuko_message_id);
      }
    }
    return { status: 200, json: engine === "graphiti" ? { added: true } : [], write: true };
  }
  if (engine === "hindsight") {
    return {
      status: 200,
      json: {
        results: [
          { id: "h1", text: "The deploy target is Railway.", type: "world", mentioned_at: now() },
        ],
      },
    };
  }
  if (engine === "graphiti") {
    return {
      status: 200,
      json: {
        facts: [
          {
            uuid: "g1",
            fact: "The release train leaves on Thursdays.",
            valid_at: null,
            invalid_at: null,
            created_at: now(),
            authors: [],
          },
        ],
      },
    };
  }
  if (path.endsWith("/conclusions/query")) {
    return { status: 200, json: [{ content: "Alex prefers short answers.", session_id: null }] };
  }
  if (path.includes("/messages/list")) return { status: 200, json: { items: [] } };
  return { status: 200, json: {} };
}

async function standIn(engine: Engine): Promise<StandIn> {
  const self: StandIn = {
    url: "",
    mode: { delayMs: 0, status: 200, rejectWrites: false },
    accepted: new Set(),
    refused: 0,
    close: async () => {},
  };
  const server = NodeHttp.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://stand-in").pathname;
      let body: Record<string, unknown> = {};
      try {
        body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
      } catch {
        body = {};
      }
      const reply = answer(engine, path, body, self);
      const isWrite = reply.write === true;
      setTimeout(
        () => {
          const status = isWrite ? reply.status : self.mode.status;
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(status === 200 ? reply.json : { error: "stand-in" }));
        },
        isWrite ? 0 : self.mode.delayMs,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return Object.assign(self, {
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}

function settingsFor(urls: Record<Engine, string>): MemorySettings {
  return {
    hindsight: readMemoryConfig({
      NUKO_HINDSIGHT_URL: urls.hindsight,
      NUKO_HINDSIGHT_SHARED_BANK: "shared",
      NUKO_HINDSIGHT_BANK_PREFIX: "bot-",
    }),
    honcho: readHonchoConfig({ NUKO_HONCHO_URL: urls.honcho }),
    graphiti: readGraphitiConfig({ NUKO_GRAPHITI_URL: urls.graphiti }),
  };
}

let messages = 0;
const ownerSays = (text: string, tag = "turn") => {
  messages += 1;
  return {
    id: MessageId.make(`reliability-${tag}-${messages}`),
    role: "user" as const,
    text,
    runId: RunId.make(`reliability-run-${messages}`),
    streaming: false,
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
};

const BOT = ThreadId.make("reliability-bot");
const PROMPT = "Answer the owner.";

export interface ReliabilityRow {
  readonly scenario: string;
  readonly ms: number;
  readonly lines: number;
  readonly missed: string;
  readonly notice: string;
  readonly result: string;
}

async function turn(settings: MemorySettings, withMemory?: ReturnType<typeof makeTurnMemory>) {
  const run = withMemory ?? makeTurnMemory(settings, { background: () => Effect.void });
  const started = performance.now();
  const prompt = await Effect.runPromise(run(BOT, ownerSays("where do we deploy?"), [], PROMPT));
  const injected = parseInjected(prompt, PROMPT);
  return {
    ms: performance.now() - started,
    lines: injected.memory.length + injected.owner.length,
    missed: injected.missed.join(", ") || "–",
    notice: injected.outage ? "memory unavailable" : "–",
  };
}

/** A refused port: a server that was listening and is now closed. */
async function deadUrl() {
  const server = await standIn("hindsight");
  await server.close();
  return server.url;
}

/** What a slow, failing or restarted engine does to a turn. */
export async function reliabilityReport(entry: string): Promise<ReliabilityRow[]> {
  const rows: ReliabilityRow[] = [];
  const servers = {
    hindsight: await standIn("hindsight"),
    graphiti: await standIn("graphiti"),
    honcho: await standIn("honcho"),
  };
  const urls = {
    hindsight: servers.hindsight.url,
    graphiti: servers.graphiti.url,
    honcho: servers.honcho.url,
  };
  try {
    const healthy = await turn(settingsFor(urls));
    rows.push({ scenario: "all engines healthy", ...healthy, result: "baseline" });

    servers.hindsight.mode.delayMs = 10_000;
    const slow = await turn(settingsFor(urls));
    rows.push({
      scenario: "Hindsight answers after 10 s",
      ...slow,
      result:
        slow.ms < 3_500 && slow.lines >= 2
          ? "turn waited only Hindsight's 3 s budget"
          : "turn held too long",
    });
    servers.hindsight.mode.delayMs = 0;

    const graphitiDown = await turn(settingsFor({ ...urls, graphiti: await deadUrl() }));
    rows.push({
      scenario: "Graphiti refuses connections",
      ...graphitiDown,
      result: graphitiDown.lines >= 2 ? "other engines answered" : "other engines lost",
    });

    servers.honcho.mode.status = 500;
    const honchoFails = await turn(settingsFor(urls));
    rows.push({
      scenario: "Honcho answers 500",
      ...honchoFails,
      result: honchoFails.lines >= 2 ? "other engines answered" : "other engines lost",
    });
    servers.honcho.mode.status = 200;

    const dead = await deadUrl();
    const allDown = settingsFor({ hindsight: dead, graphiti: dead, honcho: dead });
    const shared = makeTurnMemory(allDown, { background: () => Effect.void });
    const first = await turn(allDown, shared);
    const second = await turn(allDown, shared);
    rows.push({
      scenario: "every engine down, two turns",
      ...first,
      notice: `${first.notice} / ${second.notice}`,
      result: first.notice !== "–" && second.notice === "–" ? "said so once" : "notice wrong",
    });

    rows.push(await restartMidWrite(entry, servers, urls));
  } finally {
    await Promise.all(Object.values(servers).map((server) => server.close()));
  }
  return rows;
}

const WRITES = 5;
// A whole line the writer prints once every turn has queued its writes; logs never print it.
const QUEUED = "MEMORY-EVAL-WRITER-QUEUED";

/** Nuko is killed while the learning engines refuse writes; a new Nuko starts once they recover. */
async function restartMidWrite(
  entry: string,
  servers: Record<Engine, StandIn>,
  urls: Record<Engine, string>,
): Promise<ReliabilityRow> {
  servers.graphiti.mode.rejectWrites = true;
  servers.honcho.mode.rejectWrites = true;
  const writer = NodeChildProcess.spawn(
    process.execPath,
    [entry, "--writer", JSON.stringify({ urls, count: WRITES, tag: "before" })],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const killed = new Promise((resolve) => writer.once("exit", resolve));
  let queued = false;
  writer.stdout.on("data", (chunk: Buffer) => {
    if (chunk.toString().split("\n").includes(QUEUED)) queued = true;
  });
  // Kill it once every turn has queued its writes and each engine has refused a send.
  for (let waited = 0; waited < 20_000; waited += 100) {
    if (queued && servers.graphiti.refused > 0 && servers.honcho.refused > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const bothRefused = queued && servers.graphiti.refused > 0 && servers.honcho.refused > 0;
  writer.kill("SIGKILL");
  await killed;
  servers.graphiti.mode.rejectWrites = false;
  servers.honcho.mode.rejectWrites = false;
  // A new Nuko process starts against the recovered engines and teaches them one new message.
  const restarted = NodeChildProcess.spawn(
    process.execPath,
    [entry, "--writer", JSON.stringify({ urls, count: 1, tag: "after" })],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const code = await new Promise<number | null>((resolve) => restarted.once("exit", resolve));
  const held = (tag: string) =>
    [servers.graphiti, servers.honcho].reduce(
      (sum, server) => sum + [...server.accepted].filter((id) => id.includes(`-${tag}-`)).length,
      0,
    );
  const working = bothRefused && code === 0 && held("after") === 2;
  return {
    scenario: `Nuko restarts while ${WRITES} writes wait in the outbox`,
    ms: Number.NaN,
    lines: 0,
    missed: "–",
    notice: "–",
    result: working
      ? `${held("before")} of ${WRITES * 2} queued writes reached Graphiti and Honcho after the restart; the new process's own write reached both`
      : "the stand-ins did not behave as set up; no result",
  };
}

/** The writer process for the restart scenario: teach `count` messages, then wait to be killed. */
export async function runWriter(raw: string) {
  const { urls, count, tag } = JSON.parse(raw) as {
    urls: Record<Engine, string>;
    count: number;
    tag: string;
  };
  const withMemory = makeTurnMemory(settingsFor(urls));
  for (let index = 0; index < count; index++) {
    await Effect.runPromise(
      withMemory(BOT, ownerSays(`message ${index} to remember`, tag), [], PROMPT),
    );
  }
  if (tag === "after") {
    // Long enough for the outbox to send to healthy stand-ins.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return;
  }
  console.log(QUEUED);
  await new Promise(() => {});
}
