import * as SlowClock from "../../../testkit/slowClock.ts";
// oxlint-disable effecttsgo/node-builtin-import -- A database file in a temp folder, as the server opens one.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { readGraphitiConfig } from "./config.ts";
import {
  MEMORY_SETUP_NUDGE_INTERVAL_MS,
  nukoMemoryOffNotice,
  nukoSharedMemoryNotice,
} from "./setupNudge.ts";

const ownerTurn = vi.hoisted(() => ({ byOwner: true, startedByOwner: true }));
vi.mock("../callerTurn.ts", () => ({
  nukoCallerTurn: () =>
    Effect.succeed({ ...ownerTurn, runId: null, someByOwner: false, ownerMessageId: null }),
}));

/** A database file opened with the server's worker connections, where statements interleave. */
const fileDatabase = Layer.unwrap(
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-nudge-"))),
    (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
  ).pipe(
    Effect.map((folder) =>
      NodeSqliteClient.layer({
        filename: NodePath.join(folder, "state.sqlite"),
        readerWorker: true,
        writerWorker: true,
      }),
    ),
  ),
);

const botA = ThreadId.make("thread:bot-a");
const botB = ThreadId.make("thread:bot-b");
const threads = {} as ThreadManagementService.ThreadManagementService["Service"];
const graphiti = readGraphitiConfig({ NUKO_GRAPHITI_URL: "http://127.0.0.1:8002" });

const caller = (
  threadId: ThreadId,
  extra: Partial<McpInvocationContext.McpThreadCaller> = { bot: true },
): McpInvocationContext.McpThreadCaller => ({
  threadId,
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("codex"),
  ...extra,
});

const scopeFor = (thread: McpInvocationContext.McpThreadCaller) =>
  ({
    environmentId: EnvironmentId.make("env-local"),
    capabilities: new Set(),
    issuedAt: 0,
    requestNamespace: "test",
    thread,
    client: undefined,
  }) satisfies McpInvocationContext.McpInvocationContext["Service"];

/** A memory read by `bot` in its own chat, with memory off unless `settings` says otherwise. */
const read = (bot: ThreadId, settings = {}, thread = caller(bot)) =>
  nukoMemoryOffNotice(bot, threads, settings).pipe(
    Effect.map((notice) => ({
      ...notice,
      tellOwner: /Tell .+? now/u.exec(notice.sharedMemory ?? "")?.[0],
    })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(thread)),
  );

describe("memory-off notice", () => {
  it("tells a Bot memory is off only when no engine is set up, naming the owner", () => {
    const restore = swapNukoOwner({ name: "Riley", pronouns: "they" });
    try {
      const off = nukoSharedMemoryNotice({});
      assert.match(off.sharedMemory ?? "", /until Riley sets up shared memory/u);
      assert.match(off.sharedMemory ?? "", /t3_bot_note_write/u);
      assert.match(
        off.sharedMemory ?? "",
        /When Riley asks you to remember something, save it to your notes and tell them it stays in this Bot's notes/u,
      );
      assert.notMatch(off.sharedMemory ?? "", /Tell Riley/u);
      assert.match(nukoSharedMemoryNotice({}, true).sharedMemory ?? "", /\. Tell Riley now/u);
      assert.deepStrictEqual(nukoSharedMemoryNotice({ graphiti }, true), {});
    } finally {
      restore();
    }
  });

  it.effect("on Alex's install, with memory configured, never adds anything", () =>
    Effect.gen(function* () {
      const restore = swapNukoOwner(TEST_OWNER);
      assert.deepStrictEqual(yield* read(botA, { graphiti }), { tellOwner: undefined });
      // Nothing was recorded, so turning memory off later still nudges on the first read.
      assert.isDefined((yield* read(botA)).tellOwner);
      restore();
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});

describe("memory setup nudge cadence", () => {
  it.effect("nudges on a Bot's first read, then at most once a week per install", () =>
    Effect.gen(function* () {
      Object.assign(ownerTurn, { byOwner: true, startedByOwner: true });
      assert.isDefined((yield* read(botA)).tellOwner, "first read on the install");
      const again = yield* read(botA);
      assert.isUndefined(again.tellOwner, "second read the same week");
      assert.isDefined(again.sharedMemory, "the off text stays");

      yield* SlowClock.adjust("1 day");
      assert.isDefined((yield* read(botB)).tellOwner, "a new Bot's first chat");
      assert.isUndefined((yield* read(botA)).tellOwner);

      yield* SlowClock.adjust(MEMORY_SETUP_NUDGE_INTERVAL_MS - 1);
      assert.isUndefined(
        (yield* read(botA)).tellOwner,
        "just under 7 days after the last nudge (Bot B's)",
      );
      yield* SlowClock.adjust(1);
      assert.isDefined((yield* read(botA)).tellOwner, "7 days after the last nudge");
      assert.isUndefined((yield* read(botB)).tellOwner, "once per install, not per Bot");
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("holds the nudge for a turn the owner did not start, and for a heartbeat run", () =>
    Effect.gen(function* () {
      Object.assign(ownerTurn, { byOwner: false, startedByOwner: false });
      assert.isUndefined((yield* read(botA)).tellOwner, "a wake or Bot-message turn");
      Object.assign(ownerTurn, { byOwner: true, startedByOwner: true });
      const heartbeat = caller(ThreadId.make("thread:heartbeat"), { heartbeatOf: botA });
      assert.isUndefined((yield* read(botA, {}, heartbeat)).tellOwner, "a heartbeat run");
      // Neither counted as delivered.
      assert.isDefined((yield* read(botA)).tellOwner);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("nudges in a turn the owner started even after a Bot's steer", () =>
    Effect.gen(function* () {
      Object.assign(ownerTurn, { byOwner: false, startedByOwner: true });
      assert.isDefined((yield* read(botA)).tellOwner);
      Object.assign(ownerTurn, { byOwner: true, startedByOwner: true });
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("gives out one nudge when reads arrive at the same moment", () =>
    Effect.gen(function* () {
      Object.assign(ownerTurn, { byOwner: true, startedByOwner: true });
      const nudged = (reads: ReadonlyArray<{ readonly tellOwner?: string | undefined }>) =>
        reads.filter((notice) => notice.tellOwner !== undefined).length;
      const first = yield* Effect.all(
        Array.from({ length: 12 }, () => read(botA)),
        { concurrency: "unbounded" },
      );
      assert.strictEqual(nudged(first), 1, "a Bot's first read, twelve times at once");
      yield* read(botB);

      yield* SlowClock.adjust(MEMORY_SETUP_NUDGE_INTERVAL_MS);
      const weekly = yield* Effect.all([read(botA), read(botB), read(botA), read(botB)], {
        concurrency: "unbounded",
      });
      assert.strictEqual(nudged(weekly), 1, "two known Bots when the week is up");
    }).pipe(Effect.provide(fileDatabase)),
  );
});
