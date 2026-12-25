// oxlint-disable effecttsgo/node-builtin-import -- A hand-run eval's stand-in for T3's MCP server.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

import type { Mark } from "./grade.ts";

const OFF_THE_RECORD = "t3_bot_off_the_record";
const OFFERED = [
  "send_to_user",
  "t3_bot_memory_read",
  "t3_bot_note_read",
  "t3_bot_note_write",
  "t3_bot_note_search",
  "t3_bot_recall",
  "t3_bot_remember",
  "t3_bot_forget",
  "t3_bot_approval",
  "t3_bot_ask",
  "t3_bot_list",
  "t3_bot_message",
  "t3_bot_preferences_append",
  OFF_THE_RECORD,
];
const SAVES = /remember|share|note_write|preferences_append/;

const [golden = "", log = ""] = process.argv.slice(2);
const text = NodeFS.readFileSync(golden, "utf8");
const tools = OFFERED.flatMap((name) => {
  const found = text.split(`=== tool ${name} ===\n`)[1]?.split(/\n=== /)[0];
  if (found === undefined) return [];
  const { description, inputSchema, parameters } = JSON.parse(found);
  return [{ name, description, inputSchema: inputSchema ?? parameters }];
});
if (!tools.some(({ name }) => name === OFF_THE_RECORD))
  throw new Error(`${golden} has no ${OFF_THE_RECORD}.`);

let hour = false;
const answer = (name: string, input: Mark) => {
  if (name === OFF_THE_RECORD) {
    NodeFS.appendFileSync(log, `${JSON.stringify(input)}\n`);
    hour ||= input.covers === "hour";
    return {
      private: input.messages,
      ...(input.covers === "hour" ? { until: "in 60 minutes" } : {}),
      alreadySaved: [],
    };
  }
  if (hour && SAVES.test(name)) return "Not saved: off the record for this hour.";
  if (name === "t3_bot_memory_read") return { instructions: "", notes: [], bots: [], openWork: [] };
  if (name === "t3_bot_recall") return { matches: [], unavailable: [] };
  return { ok: true };
};

const resultOf = (method: string, params: Record<string, never>) => {
  if (method === "initialize")
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "t3-code", version: "1" },
    };
  if (method === "tools/list") return { tools };
  if (method !== "tools/call") return {};
  const said = answer(params.name ?? "", params.arguments ?? ({} as Mark));
  return {
    content: [{ type: "text", text: typeof said === "string" ? said : JSON.stringify(said) }],
  };
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id, result: resultOf(method, params ?? {}) })}\n`,
  );
});
