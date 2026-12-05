// @effect-diagnostics nodeBuiltinImport:off -- Exercise only a disposable SQLite report fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it, vi } from "vite-plus/test";

// Neither real engine module nor configured Bot IDs are evaluated or used.
vi.mock("./cases.ts", () => ({ BOTS: { Fixture: "fake-bot" } }));
vi.mock("./dreaming.ts", () => ({
  graphQuery: () => ["nuko:steer", "nuko:no-run"],
  sql: () => [["start"], ["promoted"], ["no-run"]],
}));

it("counts only recorded steers while retaining unknown routes and learning coverage", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-coverage-fixture-"));
  const path = NodePath.join(dir, "fixture.sqlite");
  try {
    using db = new NodeSqlite.DatabaseSync(path);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT,
        streaming INTEGER, created_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, type TEXT,
        status TEXT, payload_json TEXT
      );
    `);
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)").run(
      "run",
      "fake-bot",
      JSON.stringify({ userMessageId: "start" }),
    );
    const messages = db.prepare(`
      INSERT INTO orchestration_v2_projection_messages
      VALUES (?, 'fake-bot', ?, 'user', 0, '2000-01-02T00:00:00.000Z', ?)
    `);
    const items = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)",
    );
    const owner = { text: "Synthetic text.", createdBy: "user", creationSource: "web" };
    const add = (id: string, run: string | null = "run", extras = {}) =>
      messages.run(id, run, JSON.stringify({ ...owner, ...extras }));
    add("start");
    add("steer");
    add("promoted");
    add("no-run", null);
    add("absent-run", "missing");
    add("unproven");
    add("wrong-bot");
    add("wrong-run");
    add("wrong-message");
    add("wrong-kind");
    add("wrong-payload-kind");
    add("bad-json");
    add("command", null, { text: "/compact" });
    add("guest", "run", { context: { guest: { name: "Fixture guest" } } });

    const item = (
      id: string,
      overrides: {
        threadId?: string;
        runId?: string;
        messageId?: string;
        type?: string;
        payloadType?: string;
        intent?: string;
      } = {},
    ) => {
      const {
        threadId = "fake-bot",
        runId = "run",
        messageId = id,
        type = "user_message",
        payloadType = type,
        intent = "steer",
      } = overrides;
      items.run(
        `turn-item:message:${id}`,
        threadId,
        runId,
        type,
        "pending",
        JSON.stringify({ threadId, runId, messageId, type: payloadType, inputIntent: intent }),
      );
    };
    item("steer");
    item("promoted", { intent: "promoted_queued_to_steer" });
    item("absent-run", { runId: "missing" });
    item("wrong-bot", { threadId: "other-bot" });
    item("wrong-run", { runId: "other-run" });
    item("wrong-message", { messageId: "other-message" });
    item("wrong-kind", { type: "assistant_message" });
    item("wrong-payload-kind", { payloadType: "assistant_message" });
    items.run("turn-item:message:bad-json", "fake-bot", "run", "user_message", "pending", "[");
    item("guest");

    const { coverageReport } = await import("./coverage.ts");
    const report = await coverageReport(path, "2000-01-01T00:00:00.000Z");
    expect(report.data).toEqual({
      "Fixture\tstarted its own turn": { total: 1, graphiti: 0, honcho: 1 },
      "Fixture\trecorded as steer": { total: 2, graphiti: 1, honcho: 1 },
      "Fixture\troute unknown": { total: 9, graphiti: 1, honcho: 1 },
      "Fixture\tplain command": { total: 1, graphiti: 0, honcho: 0 },
    });
    expect(report.lines.join("\n")).toContain("not proof of provider delivery");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
