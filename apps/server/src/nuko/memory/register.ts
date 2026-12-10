import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { nukoMemorySaved } from "../botChat/chatEvents.ts";
import * as BotMemory from "./BotMemory.ts";
import { memoryEngines } from "./BotMemory.ts";
import type { BankDenied } from "./banks.ts";
import { configuredSettings, type MemorySettings } from "./config.ts";
import type { MemoryUnavailable } from "./hindsight.ts";
import { attachContentHashStore } from "./contentHashes.ts";
import { attachExpiryStore } from "./expiries.ts";
import { attachRetiredObservationStore } from "./retiredObservations.ts";
import { nukoGuardDreamSharedWrite, nukoIsDreamWakeTurn } from "./dream.ts";
import { formatWithUntil } from "./hygiene.ts";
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

const toolError = (error: BankDenied | MemoryUnavailable) =>
  new OrchestratorMcpFailure({
    code: error._tag === "NukoMemoryBankDenied" ? "capability_denied" : "orchestration_error",
    message: error.message,
  });

const handlers = McpToolAccess.toLayer(BotMemoryToolkit, {
  t3_bot_recall: McpToolAccess.readsAsCaller(
    ({ query, otherBotThreadId, limit, maxChars, includeStale }) =>
      Effect.gen(function* () {
        const threadId = yield* caller;
        const memory = yield* BotMemory.BotMemory;
        return yield* memory
          .recall(threadId, query, otherBotThreadId, { limit, maxChars, includeStale })
          .pipe(Effect.mapError(toolError));
      }),
  ),
  t3_bot_remember: McpToolAccess.actsAsCaller(({ text, scope, source, until }) =>
    Effect.gen(function* () {
      const threadId = yield* caller;
      const scoped = formatMemoryWithScope(text, { scope, source });
      const body = formatWithUntil(scoped, until);
      if (body === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`until` must be a valid YYYY-MM-DD date.",
        });
      }
      const memory = yield* BotMemory.BotMemory;
      const nukoChat = yield* nukoMemorySaved(threadId, "own", body, (saveId) =>
        memory.remember(threadId, body, saveId, until).pipe(Effect.mapError(toolError)),
      );
      return { saved: true as const, nukoChat };
    }),
  ),
  t3_bot_share: McpToolAccess.actsAsCaller(({ text, scope, source, until }) =>
    Effect.gen(function* () {
      const threadId = yield* caller;
      yield* nukoGuardDreamSharedWrite(threadId);
      const scoped = formatMemoryWithScope(text, { scope, source });
      const body = formatWithUntil(scoped, until);
      if (body === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`until` must be a valid YYYY-MM-DD date.",
        });
      }
      const memory = yield* BotMemory.BotMemory;
      const nukoChat = yield* nukoMemorySaved(threadId, "shared", body, (saveId) =>
        memory.share(threadId, body, saveId, until).pipe(Effect.mapError(toolError)),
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
      return yield* memory
        .forget(threadId, text, reason, { ownOnly, quoteMayOmitScope: true })
        .pipe(Effect.mapError(toolError));
    }),
  ),
});

export function registerBotMemoryTools(
  register: typeof import("../../mcp/McpHttpServer.ts").toolkitRegistration,
  settings: MemorySettings = configuredSettings,
) {
  return settings.hindsight === undefined &&
    settings.honcho === undefined &&
    settings.graphiti === undefined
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
  }),
);
