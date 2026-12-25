import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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
  "mixed-envelope",
] as const;
export const legacyRecoveries = ["taken", "taken-old-lines", "taken-later-lines"] as const;

type Case = (typeof legacyRecoveries)[number] | (typeof legacyExclusions)[number];
export const legacyTypedText = (kind: Case) => `Violet sample ${kind}.`;
export const legacyMessageId = (kind: Case) => `nuko-question-answer:q-legacy-${kind}`;

/** Persist either pre-delivery envelope, not today's answer formatter or delivery flags. */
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
  const unicodeQuestion = "Cobalt instrument?\u0085Low?\u2028Medium?\u2029Which setting?";
  const unusual = kind.endsWith("-lines") || kind === "mixed-envelope";
  const question = unusual ? unicodeQuestion : "Cobalt instrument?\nWhich setting?";
  let quoted = "> Cobalt instrument?\n> Which setting?";
  if (kind === "taken-old-lines") quoted = `> ${unicodeQuestion}`;
  if (kind === "taken-later-lines")
    quoted = "> Cobalt instrument?\n> Low?\n> Medium?\n> Which setting?";
  if (kind === "mixed-envelope")
    quoted = "> Cobalt instrument?\n> Low?\u2028Medium?\n> Which setting?";
  const text = `${quoted}\n\n${option ? "A. " : ""}${reply}`;
  const runId = `run-${questionId}`;
  const status =
    kind === "queued" || kind === "failed" || kind === "cancelled" ? kind : "completed";
  const ordinal = [...legacyRecoveries, ...legacyExclusions].indexOf(kind) + 1;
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
