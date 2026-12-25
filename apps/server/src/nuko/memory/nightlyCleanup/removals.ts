import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoClip } from "../../botChat/clip.ts";
import type { BotMemory } from "../BotMemory.ts";
import { isClaimHiddenFromRecall, listActiveControlRules } from "../controlRules.ts";
import { evaluateMemoryScope } from "../scope.ts";
import { undoCleanupRemoval } from "./stage.ts";
import { ensureCleanupTables, listRecentCleanupEntries } from "./store.ts";

const LISTED_MAX = 40;
const TEXT_MAX_CHARS = 400;

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const memoryRemovals = Effect.fn("NightlyCleanup.removals")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly memory: BotMemory["Service"];
    readonly botThreadId: ThreadId;
    readonly undo: string | undefined;
  }) {
    yield* ensureCleanupTables(input.sql);
    const nowMs = yield* Clock.currentTimeMillis;
    const hidden = listActiveControlRules(input.botThreadId, {
      modes: ["forget", "withhold"],
      nowMs,
    });
    const recent = Effect.map(listRecentCleanupEntries(input.sql, input.botThreadId), (entries) =>
      entries.filter(({ text }) => {
        const inferred = evaluateMemoryScope(text, "");
        const scope = inferred.status === "unscoped" ? undefined : inferred.scope;
        return !isClaimHiddenFromRecall(hidden, text, scope, nowMs);
      }),
    );
    if (input.undo !== undefined) {
      if (!(yield* recent).some(({ id }) => id === input.undo))
        return yield* refuse("No removed line has that id. Call this without `undo` for the list.");
      const result = yield* undoCleanupRemoval({
        sql: input.sql,
        memory: input.memory,
        entryId: input.undo,
      });
      if (result.kind === "busy" || result.kind === "unavailable")
        return yield* refuse(`Not put back. ${result.message}`);
    }
    const entries = yield* recent;
    return {
      lines: entries.slice(0, LISTED_MAX).map((entry) => ({
        id: entry.id,
        text: nukoClip(entry.text, TEXT_MAX_CHARS),
        memory: entry.memory,
        reason: entry.reason,
        removedAt: entry.removedAt,
        backInMemory: entry.status === "restored",
      })),
      notListed: Math.max(0, entries.length - LISTED_MAX),
    };
  },
  Effect.mapError((error) =>
    error._tag === "OrchestratorMcpFailure"
      ? error
      : new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The memory cleanup log could not be read.",
        }),
  ),
);
