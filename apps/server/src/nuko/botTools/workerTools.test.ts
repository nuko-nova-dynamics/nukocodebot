import { assert, it } from "@effect/vitest";
import { type NukoBotTools, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  forgetWorkerTools,
  listWorkerTools,
  nukoGrantedTools,
  nukoHandedTools,
  nukoHandRefusal,
  readWorkerTools,
  saveWorkerTools,
} from "./workerTools.ts";

const machine = { kind: "machine" } as const;
const botTools: NukoBotTools = {
  skills: [{ name: "triage", from: machine }],
  mcpServers: [
    { name: "linear", from: machine },
    { name: "sentry", from: { kind: "nuko" } },
  ],
  secrets: ["LINEAR_TOKEN"],
};

it("hands a worker exactly the named entries of the Bot's list", () => {
  assert.deepStrictEqual(nukoHandedTools(botTools, ["linear", "LINEAR_TOKEN"]), {
    tools: { mcpServers: [{ name: "linear", from: machine }], secrets: ["LINEAR_TOKEN"] },
    unknown: [],
    ambiguous: [],
    blank: [],
  });
  assert.deepStrictEqual(nukoHandedTools(botTools, []).tools, {});
});

it("refuses a name that is not on the Bot's list, and names what it can hand", () => {
  assert.isNull(nukoHandRefusal(botTools, ["sentry"]));
  const refusal = nukoHandRefusal(botTools, ["linear", "github"]);
  assert.include(refusal, "github is not on your own list");
  assert.include(refusal, "You can hand: triage, linear, sentry, LINEAR_TOKEN.");
  assert.include(nukoHandRefusal(undefined, ["linear"]), "You have no skills");
});

it("refuses a kind prefix with no name after it", () => {
  assert.strictEqual(
    nukoHandRefusal(botTools, ["linear", "mcp:"]),
    "mcp: names no skill, MCP server or secret. Write the name after the colon, like mcp:linear. No thread was created.",
  );
});

it("refuses a bare name that is a skill and a server, and hands one kind when it is named", () => {
  const shared: NukoBotTools = {
    skills: [{ name: "linear", from: machine }],
    mcpServers: [{ name: "linear", from: machine }],
  };
  assert.strictEqual(
    nukoHandRefusal(shared, ["linear"]),
    "linear is more than one kind on your list. Name the kind: skill:linear or mcp:linear. No thread was created.",
  );
  assert.isNull(nukoHandRefusal(shared, ["mcp:linear"]));
  assert.deepStrictEqual(nukoHandedTools(shared, ["mcp:linear"]).tools, {
    mcpServers: [{ name: "linear", from: machine }],
  });
});

it("resolves a grant to its exact entries, so a same-named entry added later is not handed", () => {
  const grant: NukoBotTools = { mcpServers: [{ name: "linear", from: machine }] };
  const later: NukoBotTools = {
    skills: [{ name: "linear", from: machine }],
    mcpServers: [
      { name: "linear", from: machine },
      { name: "linear", from: { kind: "nuko" } },
    ],
  };
  assert.deepStrictEqual(nukoGrantedTools(later, grant), grant);
  assert.deepStrictEqual(nukoGrantedTools({ skills: later.skills }, grant), {});
});

it.effect("a fresh attempt replaces a worker's grant, a failed one forgets it, and it lists", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const bot = ThreadId.make("bot:ops");
    const worker = ThreadId.make("thread:worker");
    const at = "2026-12-02T00:00:00.000Z";
    const linear = { mcpServers: [{ name: "linear", from: machine }] };
    yield* saveWorkerTools(sql, { threadId: worker, botThreadId: bot, tools: linear, at });
    yield* saveWorkerTools(sql, { threadId: worker, botThreadId: bot, tools: { skills: [] }, at });
    assert.deepStrictEqual(yield* readWorkerTools(sql, worker), {
      botThreadId: bot,
      tools: { skills: [] },
    });
    yield* saveWorkerTools(sql, { threadId: worker, botThreadId: bot, tools: linear, at });
    assert.deepStrictEqual(
      yield* listWorkerTools(sql, bot, [worker, ThreadId.make("thread:plain")]),
      [{ threadId: worker, names: ["linear"] }],
    );
    assert.deepStrictEqual(yield* listWorkerTools(sql, ThreadId.make("bot:other"), [worker]), []);
    yield* forgetWorkerTools(sql, worker);
    assert.isNull(yield* readWorkerTools(sql, worker));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
