// oxlint-disable effecttsgo/node-builtin-import -- A read-only diagnostic CLI.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { DayReviewCall } from "../src/nuko/dayReview/types.ts";
import { detectIncognitoDirective } from "../src/nuko/memory/controlRules.ts";
import { isKeptPrivate } from "../src/nuko/memory/privateText.ts";
import { nukoIsOwnerMessage } from "../src/nuko/ownerMessage.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    db: {
      type: "string",
      default: NodePath.join(NodeOS.homedir(), ".nuko", "userdata", "statev2.sqlite"),
    },
    since: { type: "string", default: "2026-12-11" },
  },
});
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const callsOf = (json: string) => JSON.parse(json) as ReadonlyArray<DayReviewCall>;

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lines: Array<string> = [];
  const reviews = yield* sql<{
    readonly started_at: string;
    readonly window_start: string;
    readonly window_end: string;
    readonly status: string;
    readonly task_id: string;
    readonly calls_json: string;
  }>`
    SELECT started_at, window_start, window_end, status, task_id, calls_json
    FROM nuko_day_reviews WHERE started_at >= ${values.since!} ORDER BY started_at
  `;
  for (const review of reviews) {
    const rows = yield* sql<{ readonly bot: number; readonly payload_json: string }>`
      SELECT COALESCE(json_extract(t.payload_json, '$.botConfig.enabled'), 0) AS bot, m.payload_json
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      WHERE m.role = 'user' AND m.created_at <= ${review.window_end}
        AND json_extract(m.payload_json, '$.createdBy') = 'user'
        AND CASE WHEN json_extract(t.payload_json, '$.botConfig.enabled') = 1
          THEN m.created_at > ${review.window_start}
          ELSE EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = t.thread_id AND r.requested_at > ${review.window_start}
              AND r.requested_at <= ${review.window_end}) END
    `;
    const found = { "worker threads": [0, 0], "Bot chats": [0, 0] };
    for (const { bot, payload_json } of rows) {
      const message = Option.getOrNull(decode(payload_json));
      if (message === null || !nukoIsOwnerMessage(message) || !isKeptPrivate(message.text))
        continue;
      found[bot === 1 ? "Bot chats" : "worker threads"][
        detectIncognitoDirective(message.text) ? 0 : 1
      ]! += 1;
    }
    const models = new Map<string, { answered: number; failed: number }>();
    for (const call of callsOf(review.calls_json)) {
      const model = models.get(call.model) ?? { answered: 0, failed: 0 };
      model[call.error === null ? "answered" : "failed"] += 1;
      models.set(call.model, model);
    }
    lines.push(
      `${review.started_at.slice(0, 16)}\t${review.task_id === "" ? "shared" : "own"}\t${review.status}`,
      ...Object.entries(found).map(
        ([where, [offRecord, words]]) =>
          `  ${where}\t${offRecord} off the record, ${words} with private words`,
      ),
      ...[...models].map(
        ([model, { answered, failed }]) =>
          `  ${model}\t${answered} calls answered, ${failed} failed`,
      ),
    );
  }
  return lines;
});

const lines = await Effect.runPromise(
  counts.pipe(Effect.provide(NodeSqliteClient.layer({ filename: values.db!, readonly: true }))),
);
process.stdout.write(`${lines.join("\n")}\n`);
