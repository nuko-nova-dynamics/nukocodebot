import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { renderOwnerText } from "../owner.ts";
import { configuredSettings, type MemorySettings, sharedMemoryOff } from "./config.ts";

/** The guide's shared memory section, linked from Settings and from the Bot's nudge. */
const SHARED_MEMORY_GUIDE_URL =
  "https://github.com/nuko-nova-dynamics/nukocodebot/blob/main/docs/nuko/getting-started.md#shared-bot-memory";

/** At most one nudge per install in this window, after each Bot's first. */
export const MEMORY_SETUP_NUDGE_INTERVAL_MS = 7 * 86_400_000;

const MEMORY_OFF =
  "Off on this machine, so you can't remember anything across chats until {{owner}} sets up shared memory (Settings → Threads → Optional services). Until then keep lasting facts in your notes (t3_bot_note_write). When {{owner}} asks you to remember something, save it to your notes and tell {{them}} it stays in this Bot's notes until shared memory is set up.";

const TELL_OWNER = `Tell {{owner}} now, in a sentence or two: you can't remember things across chats until shared memory is set up, and Settings → Threads → Optional services links the guide (${SHARED_MEMORY_GUIDE_URL}). Say it once; don't repeat it later.`;

const INSTALL = "install";
const botScope = (botId: ThreadId) => `bot:${botId}`;

// Nuko's own table (SPEC rule 2): when each Bot, and the install as a whole, last got the nudge.
const ensureTable = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_setup_nudges (
      scope TEXT PRIMARY KEY,
      delivered_at TEXT NOT NULL
    )
  `.pipe(Effect.asVoid);

/**
 * Claims the nudge for this read when it is due: the Bot's first memory read with the owner, or
 * the install's first in seven days. One write transaction checks and records both scopes, so
 * reads at the same moment give out exactly one nudge.
 */
const claimMemorySetupNudge = Effect.fn("Nuko.claimMemorySetupNudge")(function* (
  sql: SqlClient.SqlClient,
  botId: ThreadId,
  nowMs: number,
) {
  yield* ensureTable(sql);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{ scope: string; delivered_at: string }>`
        SELECT scope, delivered_at FROM nuko_memory_setup_nudges
        WHERE scope IN (${INSTALL}, ${botScope(botId)})
      `;
      const at = new Map(rows.map((row) => [row.scope, Date.parse(row.delivered_at)]));
      const install = at.get(INSTALL);
      const due =
        !at.has(botScope(botId)) ||
        install === undefined ||
        !(nowMs - install < MEMORY_SETUP_NUDGE_INTERVAL_MS);
      if (!due) return false;
      const deliveredAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      for (const scope of [INSTALL, botScope(botId)]) {
        yield* sql`
          INSERT INTO nuko_memory_setup_nudges (scope, delivered_at) VALUES (${scope}, ${deliveredAt})
          ON CONFLICT (scope) DO UPDATE SET delivered_at = excluded.delivered_at
        `;
      }
      return true;
    }),
  );
});

/** What `t3_bot_memory_read` adds when this machine has no shared memory. */
export const nukoSharedMemoryNotice = (
  settings: MemorySettings = configuredSettings,
  tellOwner = false,
) =>
  sharedMemoryOff(settings)
    ? // One field, so the tool's output schema (and the owner's prompt surface) stays as it was.
      { sharedMemory: renderOwnerText(tellOwner ? `${MEMORY_OFF} ${TELL_OWNER}` : MEMORY_OFF) }
    : {};

/**
 * The memory-off notice for a Bot's memory read, with the nudge when it is due. The nudge goes only
 * to the Bot's own turn that the owner's message started (not a heartbeat, wake or Bot message),
 * and is recorded as delivered when it goes out.
 */
export const nukoMemoryOffNotice = Effect.fn("Nuko.memoryOffNotice")(function* (
  botId: ThreadId,
  threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords"
  >,
  settings: MemorySettings = configuredSettings,
) {
  if (!sharedMemoryOff(settings)) return {};
  const tellOwner = yield* Effect.gen(function* () {
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const thread = Option.isSome(scope) ? scope.value.thread : undefined;
    if (Option.isNone(sql) || thread?.threadId !== botId || thread.heartbeatOf !== undefined)
      return false;
    // Loaded on use: callerTurn reaches the orchestrator, which imports botChain, which imports this.
    const { nukoCallerTurn } = yield* Effect.promise(() => import("../callerTurn.ts"));
    // The owner started the run; a Bot's steer since does not take the nudge away.
    if (!(yield* nukoCallerTurn(threads, botId)).startedByOwner) return false;
    const now = yield* DateTime.now;
    return yield* claimMemorySetupNudge(sql.value, botId, DateTime.toEpochMillis(now));
  }).pipe(Effect.orElseSucceed(() => false));
  return nukoSharedMemoryNotice(settings, tellOwner);
});
