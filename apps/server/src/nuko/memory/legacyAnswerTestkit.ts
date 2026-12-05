import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { ensureBotChatTables } from "../botChat/store.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

export const legacyExclusions = [
  "queued",
  "failed",
  "cancelled",
  "wrong-thread",
  "wrong-prompt",
  "option",
  "server-authored",
  "server-source",
  "mismatched-text",
] as const;

type Case = "taken" | (typeof legacyExclusions)[number];
export const legacyTypedText = (kind: Case) => `Violet sample ${kind}.`;
export const legacyMessageId = (kind: Case) => `nuko-question-answer:q-legacy-${kind}`;

/** Persist the original (8de78390) envelope, not today's answer formatter or delivery flags. */
export const seedLegacyAnswer = Effect.fn("seedLegacyAnswer")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  kind: Case,
) {
  yield* ensureBotChatTables(sql);
  const questionId = `q-legacy-${kind}`;
  const id = legacyMessageId(kind); // Attempt zero had no suffix.
  const at = "2026-12-03T14:00:00.000Z";
  const end = "2026-12-03T14:01:00.000Z";
  const reply = legacyTypedText(kind);
  const option = kind === "option";
  // The original question-card API accepted two to four options, even for typed replies.
  const options = [{ label: option ? reply : "Low" }, { label: "High" }];
  const stored = option
    ? { option: 0 }
    : { text: kind === "mismatched-text" ? "A different answer." : reply };
  const question = "Cobalt instrument?\nWhich setting?";
  const text = `> Cobalt instrument?\n> Which setting?\n\n${option ? "A. " : ""}${reply}`;
  const runId = `run-${questionId}`;
  const status =
    kind === "queued" || kind === "failed" || kind === "cancelled" ? kind : "completed";
  const ordinal = kind === "taken" ? 1 : legacyExclusions.indexOf(kind) + 2;
  const runThread = kind === "wrong-thread" ? "bot-other-legacy" : threadId;
  const userMessageId = kind === "wrong-prompt" ? "unrelated-prompt" : id;
  yield* sql`
      INSERT INTO nuko_bot_questions
        (question_id, bot_thread_id, created_at, question, options_json, status, answer_json, answered_at)
      VALUES (${questionId}, ${threadId}, ${at}, ${question},
        ${encodeJson(options)}, 'answered',
        ${encodeJson(stored)}, ${at})
    `;
  // NULL delivery is the real migrated default, not a modern "delivered" claim. The old
  // writer queued before knowing whether a provider would consume the prompt.
  yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id}, ${threadId}, ${runId}, 'node:root', 'user', 0, ${at}, ${at},
        ${encodeJson({
          id,
          threadId,
          runId,
          nodeId: "node:root",
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
          createdBy: kind === "server-authored" ? "agent" : "user",
          creationSource: kind === "server-authored" || kind === "server-source" ? "server" : "web",
        })})
    `;
  yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${runThread}, ${ordinal}, 'claude', ${status}, ${at},
        ${status === "queued" ? null : end}, ${encodeJson({
          id: runId,
          threadId: runThread,
          ordinal,
          providerInstanceId: "claude",
          modelSelection: { instanceId: "claude", model: "synthetic" },
          providerThreadId: null,
          userMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: at,
          startedAt: status === "queued" ? null : at,
          completedAt: status === "queued" ? null : end,
          checkpointId: null,
          contextHandoffId: null,
        })})
    `;
});
