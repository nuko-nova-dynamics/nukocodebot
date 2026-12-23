// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect -- A read-only diagnostic CLI.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { sortMessages } from "../src/nuko/dayReview/corrections.ts";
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
      `  messages\t${messages.length} readable; left out: ${leftOut.private} private or forgotten, ${leftOut.notFromOwner} from a thread or schedule, ${leftOut.nothingToRead} with nothing to read`,
    );
  }
  return lines;
});

const lines = await Effect.runPromise(
  replay.pipe(Effect.provide(NodeSqliteClient.layer({ filename: values.db!, readonly: true }))),
);
process.stdout.write(`${lines.join("\n")}\n`);
