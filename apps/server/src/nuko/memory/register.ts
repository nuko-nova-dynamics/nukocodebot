import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { nukoMemorySaved } from "../botChat/chatEvents.ts";
import { ensureKnowledgeGraphTables } from "../rsi/knowledgeGraph.ts";
import * as BotMemory from "./BotMemory.ts";
import { memoryEngines } from "./BotMemory.ts";
import type { BankDenied } from "./banks.ts";
import { configuredSettings, sharedMemoryOff, type MemorySettings } from "./config.ts";
import type { MemoryUnavailable } from "./hindsight.ts";
import { attachContentHashStore } from "./contentHashes.ts";
import { attachMemoryControlStore, isIncognitoActiveForTurn } from "./controlRules.ts";
import { attachExpiryStore } from "./expiries.ts";
import { attachMemoryProvenanceStore } from "./provenance.ts";
import { attachRecallPromotionStore } from "./recallPromotion.ts";
import { attachRetiredObservationStore } from "./retiredObservations.ts";
import { nukoGuardDreamSharedWrite, nukoIsDreamWakeTurn, nukoIsServerWakeTurn } from "./dream.ts";
import { formatWithUntil } from "./hygiene.ts";
import { memoryRemovals } from "./nightlyCleanup/removals.ts";
import { attachOutboxStore, makeOutboxStore } from "./outbox.ts";
import { formatMemoryWithScope } from "./scope.ts";
import { BotMemoryToolkit } from "./tools.ts";

const caller = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (!thread?.bot || thread.subagent === true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only an active bot can use bot memory.",
    });
  }
  return thread.threadId;
});

// The attested run behind this call, so a save sees the external-content taint recorded for it.
// A save in a dream or other server wake is automated: it must not resurrect or un-forget a
// forgotten claim; only a save in an owner's turn can.
const callerSaveOptions = Effect.fn("NukoMemory.callerSaveOptions")(function* (threadId: ThreadId) {
  const { nukoCallerRun } = yield* McpInvocationContext.McpInvocationContext;
  const sessionKind = (yield* nukoIsDreamWakeTurn(threadId))
    ? ("dream" as const)
    : (yield* nukoIsServerWakeTurn(threadId))
      ? ("routine" as const)
      : undefined;
  return {
    provenance: {
      sourceRunId: nukoCallerRun?.id ?? null,
      ...(sessionKind === undefined ? {} : { sessionKind }),
    },
  };
});

// While the owner has the Bot incognito, nothing it hears may be saved, by the Bot either.
const refuseWhileIncognito = (threadId: ThreadId) =>
  isIncognitoActiveForTurn(threadId, "")
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Incognito is on for this Bot, so nothing is saved to memory until it ends. Tell the owner instead.",
        }),
      )
    : Effect.void;

const toolError = (error: BankDenied | MemoryUnavailable) =>
  new OrchestratorMcpFailure({
    code: error._tag === "NukoMemoryBankDenied" ? "capability_denied" : "orchestration_error",
    message: error.message,
  });

const handlers = McpToolAccess.toLayer(BotMemoryToolkit, {
  t3_bot_recall: McpToolAccess.readsAsCaller(
    ({ query, otherBotThreadId, limit, maxChars, includeStale }) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const routineBot = thread?.subagent ? undefined : thread?.routineMemoryOf;
        const threadId = routineBot ?? (yield* caller);
        if (routineBot && otherBotThreadId !== undefined && otherBotThreadId !== routineBot) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "A routine can only recall its own Bot's memory.",
          });
        }
        const memory = yield* BotMemory.BotMemory;
        return yield* memory
          .recall(threadId, query, otherBotThreadId, {
            limit,
            maxChars,
            includeStale,
            restrictToOwner: routineBot !== undefined,
          })
          .pipe(Effect.mapError(toolError));
      }),
  ),
  t3_bot_remember: McpToolAccess.actsAsCaller(({ text, scope, source, until }) =>
    Effect.gen(function* () {
      const threadId = yield* caller;
      yield* refuseWhileIncognito(threadId);
      const scoped = formatMemoryWithScope(text, { scope, source });
      const body = formatWithUntil(scoped, until);
      if (body === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`until` must be a valid YYYY-MM-DD date.",
        });
      }
      const memory = yield* BotMemory.BotMemory;
      const saveOptions = yield* callerSaveOptions(threadId);
      const nukoChat = yield* nukoMemorySaved(threadId, "own", body, (saveId) =>
        memory
          .remember(threadId, body, saveId, until, saveOptions)
          .pipe(Effect.mapError(toolError)),
      );
      return { saved: true as const, nukoChat };
    }),
  ),
  t3_bot_share: McpToolAccess.actsAsCaller(({ text, scope, source, until }) =>
    Effect.gen(function* () {
      const threadId = yield* caller;
      yield* nukoGuardDreamSharedWrite(threadId);
      yield* refuseWhileIncognito(threadId);
      const scoped = formatMemoryWithScope(text, { scope, source });
      const body = formatWithUntil(scoped, until);
      if (body === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`until` must be a valid YYYY-MM-DD date.",
        });
      }
      const memory = yield* BotMemory.BotMemory;
      const saveOptions = yield* callerSaveOptions(threadId);
      const nukoChat = yield* nukoMemorySaved(threadId, "shared", body, (saveId) =>
        memory.share(threadId, body, saveId, until, saveOptions).pipe(Effect.mapError(toolError)),
      );
      return { saved: true as const, nukoChat };
    }),
  ),
  t3_bot_forget: McpToolAccess.actsAsCaller(({ text, reason }) =>
    Effect.gen(function* () {
      const threadId = yield* caller;
      const ownOnly = yield* nukoIsDreamWakeTurn(threadId);
      const memory = yield* BotMemory.BotMemory;
      // A Bot quotes a line from recall, often without its scope header.
      const { forgotten, unavailable, copyNotices } = yield* memory
        .forget(threadId, text, reason, { ownOnly, quoteMayOmitScope: true })
        .pipe(Effect.mapError(toolError));
      return { forgotten, unavailable: [...unavailable, ...(copyNotices ?? [])] };
    }),
  ),
  t3_bot_memory_removals: McpToolAccess.actsAsCaller(({ undo }) =>
    Effect.gen(function* () {
      const botThreadId = yield* caller;
      if (undo !== undefined) {
        yield* refuseWhileIncognito(botThreadId);
        if (yield* nukoIsDreamWakeTurn(botThreadId))
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "A nightly dream can list removed lines but not put them back.",
          });
      }
      const sql = yield* SqlClient.SqlClient;
      const memory = yield* BotMemory.BotMemory;
      return yield* memoryRemovals({ sql, memory, botThreadId, undo });
    }),
  ),
});

export function registerBotMemoryTools(
  register: typeof import("../../mcp/McpHttpServer.ts").toolkitRegistration,
  settings: MemorySettings = configuredSettings,
) {
  return sharedMemoryOff(settings)
    ? Layer.empty
    : register(BotMemoryToolkit, handlers).pipe(Layer.provide(BotMemory.layer(settings)));
}

/** Keeps the learning engines' queued writes in Nuko's database and sends what a restart left. */
export const memoryOutboxLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    // The engines' outboxes must exist before the store is handed out.
    memoryEngines(configuredSettings);
    const sql = yield* SqlClient.SqlClient;
    yield* attachOutboxStore(yield* makeOutboxStore());
    yield* attachExpiryStore(sql);
    yield* attachRetiredObservationStore(sql);
    yield* attachContentHashStore(sql);
    yield* attachMemoryControlStore(sql);
    yield* attachMemoryProvenanceStore(sql);
    yield* attachRecallPromotionStore(sql);
    yield* ensureKnowledgeGraphTables(sql).pipe(Effect.ignoreCause({ log: true }));
  }),
);
