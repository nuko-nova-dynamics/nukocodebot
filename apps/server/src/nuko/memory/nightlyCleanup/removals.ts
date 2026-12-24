import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoClip } from "../../botChat/clip.ts";
import type { BotMemory } from "../BotMemory.ts";
import { isClaimSuppressedByControlRules, listActiveControlRules } from "../controlRules.ts";
import { undoCleanupRemoval } from "./stage.ts";
import { ensureCleanupTables, listRecentCleanupEntries } from "./store.ts";

const LISTED_MAX = 40;
const TEXT_MAX_CHARS = 400;

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const memoryRemovals = Effect.fn("NightlyCleanup.removals")(
  function* <R>(input: {
    readonly sql: SqlClient.SqlClient;
    readonly memory: BotMemory["Service"];
    readonly botThreadId: ThreadId;
    readonly undo: string | undefined;
    readonly guardSharedWrite: Effect.Effect<void, OrchestratorMcpFailure, R>;
  }) {
    yield* ensureCleanupTables(input.sql);
    const nowMs = yield* Clock.currentTimeMillis;
    const hidden = listActiveControlRules(input.botThreadId, {
      modes: ["forget", "withhold"],
      nowMs,
    });
    const recent = Effect.map(listRecentCleanupEntries(input.sql, input.botThreadId), (entries) =>
      entries.filter(
        ({ text }) =>
          !hidden.some((rule) => isClaimSuppressedByControlRules([rule], text, rule.scope, nowMs)),
      ),
    );
    if (input.undo !== undefined) {
      const entry = (yield* recent).find(({ id }) => id === input.undo);
      if (entry === undefined)
        return yield* refuse("No removed line has that id. Call this without `undo` for the list.");
      if (entry.memory === "shared") yield* input.guardSharedWrite;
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
