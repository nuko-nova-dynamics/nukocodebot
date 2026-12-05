// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- This fixture only opens its own SQLite file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it, vi } from "vite-plus/test";

import { dreamInput } from "./replay.ts";

it("retains an attested owner reply but none from private or secret-bearing runs", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-replay-input-"));
  const file = NodePath.join(dir, "fictional.sqlite");
  const date = "2026-01-01T00:00:00.000Z";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
  try {
    const db = new NodeSqlite.DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT, run_id TEXT, role TEXT, created_at TEXT,
        payload_json TEXT, thread_id TEXT, streaming INTEGER
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT, thread_id TEXT, status TEXT, completed_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, payload_json TEXT
      )`);
      const insert = db.prepare(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, 0)",
      );
      const bot = "fictional-bot";
      const owner = { createdBy: "user", creationSource: "web" };
      const wake = { createdBy: "agent", creationSource: "server", scheduledTaskId: "fixture" };
      const rows = [
        ["owner-start", "owner", "user", { ...owner, text: "Can you summarize our fixture?" }],
        ["owner-reply", "owner", "assistant", { text: "A fictional direct answer." }],
        ["wake-reply", "wake", "assistant", { text: "Synthetic private wake marker." }],
        ["scheduled-start", "scheduled", "user", { ...wake, text: "Synthetic routine wake." }],
        ["owner-steer", "scheduled", "user", { ...owner, text: "Keep that in mind." }],
        ["steered-reply", "scheduled", "assistant", { text: "Synthetic private steer marker." }],
        [
          "tainted-start",
          "tainted",
          "user",
          { ...owner, text: "Fake API key: sk-ant-api03-1234567890abcdefghijklmnop" },
        ],
        ["tainted-reply", "tainted", "assistant", { text: "Synthetic credential echo marker." }],
        ["commentary-start", "commentary", "user", { ...owner, text: "What was the result?" }],
        ["previous-final", "commentary", "assistant", { text: "The fictional check passed." }],
        ["commentary-tail", "commentary", "assistant", { text: "Fictional trailing commentary." }],
      ] as const;
      const runInsert = db.prepare(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 'completed', ?, '{}')",
      );
      const completedAt = "2026-01-01T00:01:00.000Z";
      for (const run of new Set(rows.map(([, run]) => run))) runInsert.run(run, bot, completedAt);
      for (const [index, [id, run, role, payload]] of rows.entries()) {
        const at = new Date(Date.parse(date) + index).toISOString();
        insert.run(
          id,
          run,
          role,
          at,
          JSON.stringify({
            id,
            threadId: bot,
            nodeId: null,
            runId: run,
            role,
            createdAt: at,
            updatedAt: at,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            ...payload,
          }),
          bot,
        );
      }
      // The real dream can select the earlier final message. Replay must not add the old
      // unselected final just because the trailing commentary is no longer eligible.
      db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)").run(
        "commentary-item",
        "commentary",
        100,
        "assistant_message",
        JSON.stringify({
          id: "commentary-item",
          threadId: bot,
          runId: "commentary",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100,
          status: "completed",
          title: null,
          startedAt: date,
          completedAt,
          updatedAt: completedAt,
          type: "assistant_message",
          phase: "commentary",
          messageId: "commentary-tail",
          text: "Fictional trailing commentary.",
          streaming: false,
        }),
      );
    } finally {
      db.close();
    }
    const lines = await dreamInput(file, "fictional-bot", 7);
    expect(lines.filter((line) => line.author === "Julio").map((line) => line.id)).toEqual([
      "owner-start",
      "owner-steer",
      "commentary-start",
    ]);
    expect(lines.filter((line) => line.author === "Bot").map((line) => line.id)).toEqual([
      "owner-reply",
    ]);
  } finally {
    vi.useRealTimers();
    NodeFS.rmSync(dir, { force: true, recursive: true });
  }
});
