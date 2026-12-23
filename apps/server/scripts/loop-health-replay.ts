// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect -- A read-only diagnostic CLI.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { OrchestrationV2ConversationMessageJson, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { sortMessages } from "../src/nuko/dayReview/corrections.ts";
import { privacyPhrase } from "../src/nuko/memory/contextualIntegrity.ts";
import {
  detectIncognitoDirective,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "../src/nuko/memory/controlRules.ts";
import { isKeptPrivate } from "../src/nuko/memory/privateText.ts";
import { holdsSecret } from "../src/nuko/memory/secrets.ts";
import { nukoIsOwnerMessage } from "../src/nuko/ownerMessage.ts";
import { readLoopDay, silentStages } from "../src/nuko/rsi/loopHealth.ts";

const DAY_MS = 24 * 3_600_000;
const { values } = NodeUtil.parseArgs({
  options: {
    db: {
      type: "string",
      default: NodePath.join(NodeOS.homedir(), ".nuko", "userdata", "statev2.sqlite"),
    },
    from: { type: "string", default: "2026-12-09" },
    to: { type: "string", default: "2026-12-21" },
  },
});

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const replay = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lines: Array<string> = [];
  const last = Date.parse(`${values.to}T23:59:59Z`);
  for (let at = Date.parse(`${values.from}T23:59:59Z`); at <= last; at += DAY_MS) {
    const wakes = new Set((yield* silentStages(sql, at)).map(({ stage }) => stage));
    lines.push(new Date(at).toISOString().slice(0, 10));
    for (const { stage, input, output, silent } of yield* readLoopDay(sql, at))
      lines.push(
        `  ${wakes.has(stage) ? "WAKES" : silent ? "silent" : "ok"}\t${stage}\t${input}, ${output}`,
      );
    const { messages, leftOut } = yield* sortMessages(
      sql,
      new Date(at - DAY_MS).toISOString(),
      new Date(at).toISOString(),
    );
    lines.push(
      `  messages\t${messages.length} readable; left out: ${Object.entries(leftOut)
        .map(([why, count]) => `${count} ${why}`)
        .join(", ")}`,
    );
    const why = new Map<string, number>();
    for (const { thread_id, payload_json } of yield* sql<{
      readonly thread_id: string;
      readonly payload_json: string;
    }>`
      SELECT m.thread_id, m.payload_json FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      WHERE m.role = 'user' AND json_extract(t.payload_json, '$.botConfig.enabled') = 1
        AND m.created_at > ${new Date(at - DAY_MS).toISOString()}
        AND m.created_at <= ${new Date(at).toISOString()}
    `) {
      const message = Option.getOrNull(decode(payload_json));
      if (message === null || !nukoIsOwnerMessage(message)) continue;
      const rules = yield* loadActiveControlRulesReadOnly(sql, ThreadId.make(thread_id));
      const reasons = [
        ...(holdsSecret(message.text) ? ["a secret"] : []),
        ...(detectIncognitoDirective(message.text) ? ["off the record"] : []),
        ...(isKeptPrivate(message.text) && !detectIncognitoDirective(message.text)
          ? [`phrase "${privacyPhrase(message.text)}"`]
          : []),
        ...rules
          .filter((rule) => isMessageSuppressedByControlRules([rule], message.id, message.text))
          .map(
            (rule) =>
              `${rule.mode} rule ${rule.id} (${rule.excludedMessageIds.includes(message.id) ? "names the message" : `matches its text, ${rule.topicTokens.length} topic words`})`,
          ),
      ];
      for (const reason of reasons) why.set(reason, (why.get(reason) ?? 0) + 1);
    }
    for (const [reason, count] of why) lines.push(`    ${count}\t${reason}`);
  }
  return lines;
});

const lines = await Effect.runPromise(
  replay.pipe(Effect.provide(NodeSqliteClient.layer({ filename: values.db!, readonly: true }))),
);
process.stdout.write(`${lines.join("\n")}\n`);
