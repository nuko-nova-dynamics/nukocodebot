// oxlint-disable effecttsgo/node-builtin-import -- Temporary directories and read-only SQLite fixture for external session scanner tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { collectLocalUserActivity, dedupeUserActivityEntries } from "./collector.ts";
import { defaultExternalSessionPaths, makeExternalSessionCollectors } from "./externalSessions.ts";
import type { UserActivityEntry } from "./types.ts";

const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-ext-sessions-"));
afterAll(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true }));

const makeSqliteLayer = () => NodeSqliteClient.layer({ filename: ":memory:" });

const seedNukoProjectionSchema = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        deleted_at TEXT
      )
    `;
    yield* sql`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        status TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE orchestration_v2_projection_turn_items (
        item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL
      )
    `;
  });

const writeFileWithMtime = (filePath: string, content: string, mtimeMs: number) => {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, content, "utf8");
  const epochSeconds = mtimeMs / 1000;
  NodeFS.utimesSync(filePath, epochSeconds, epochSeconds);
};

describe("AlreadyHandled external session scanner", () => {
  it.effect(
    "scans Codex, Claude, and official T3 sessions read-only, masks PII/secrets at source, skips noise/symlinks, and deduplicates against Nuko",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const recentMs = nowMs - 5 * 60_000;
        const recentIso = DateTime.formatIso(DateTime.makeUnsafe(recentMs));
        const recentParts = DateTime.toPartsUtc(DateTime.makeUnsafe(recentMs));
        const y = String(recentParts.year).padStart(4, "0");
        const m = String(recentParts.month).padStart(2, "0");
        const d = String(recentParts.day).padStart(2, "0");

        const codexDir = NodePath.join(tempRoot, "codex-sessions");
        const claudeDir = NodePath.join(tempRoot, "claude-projects");
        const t3DbPath = NodePath.join(tempRoot, "t3-official", "statev2.sqlite");

        // 1. Codex: real user session (large >160 KB transcript to verify bounded head+tail read) + masked PII
        const codexPadding = JSON.stringify({
          type: "event_msg",
          payload: { type: "agent_reasoning", text: "x".repeat(4000) },
        });
        const codexRealLines = [
          JSON.stringify({
            type: "session_meta",
            payload: {
              id: "codex-ana-bills",
              timestamp: recentIso,
              cwd: "/Users/owner/Projects/personal-admin",
              git: { branch: "main" },
            },
          }),
          JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "<environment_context>ignore me</environment_context>",
                },
              ],
            },
          }),
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "user_message",
              message:
                "Review Ana Foundation December bills from ana@example.com for 123 Main Street, Miami, FL 33101",
            },
          }),
          ...Array.from({ length: 45 }, () => codexPadding),
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "agent_message",
              message:
                "Prepared the December bill packet and drafted the reply to +1 305-555-0144.",
            },
          }),
        ].join("\n");
        writeFileWithMtime(
          NodePath.join(codexDir, y, m, d, "rollout-ana.jsonl"),
          codexRealLines,
          recentMs,
        );

        // 1b. Codex: resumed 4-month-old rollout started from home dir `/home/alice` (must export "home", not "alice")
        writeFileWithMtime(
          NodePath.join(codexDir, "2026", "06", "01", "rollout-old-resumed.jsonl"),
          [
            JSON.stringify({
              type: "session_meta",
              payload: {
                id: "codex-resumed-home",
                timestamp: "2026-06-01T12:00:00.000Z",
                cwd: "/home/alice",
              },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "user_message", message: "Check home server firewall rules" },
            }),
          ].join("\n"),
          recentMs - 5_000,
        );
        // 1c. Codex: in-progress turn (`task_started` without `task_complete`) -> status "running", lastMsg ""
        writeFileWithMtime(
          NodePath.join(codexDir, y, m, d, "rollout-in-progress.jsonl"),
          [
            JSON.stringify({
              type: "session_meta",
              payload: {
                id: "codex-running",
                timestamp: recentIso,
                cwd: "/Users/owner/Projects/nuko",
              },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "task_started" },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "user_message", message: "Investigate OAuth token refresh hang" },
            }),
            ...Array.from({ length: 45 }, () => codexPadding),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "agent_message", message: "Still checking server logs..." },
            }),
          ].join("\n"),
          recentMs - 2_000,
        );

        // Codex noise: subagent (camelCase subAgent) + automated T3 prompt + symlink escape
        writeFileWithMtime(
          NodePath.join(codexDir, y, m, d, "rollout-subagent.jsonl"),
          [
            JSON.stringify({
              type: "session_meta",
              payload: { id: "codex-sub", source: { subAgent: "review" }, cwd: "/tmp/p" },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "user_message", message: "Review this PR" },
            }),
          ].join("\n"),
          recentMs,
        );
        writeFileWithMtime(
          NodePath.join(codexDir, y, m, d, "rollout-auto.jsonl"),
          [
            JSON.stringify({
              type: "session_meta",
              payload: { id: "codex-auto", cwd: "/tmp/p" },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "user_message", message: "[T3 Code: delegated task]" },
            }),
          ].join("\n"),
          recentMs,
        );
        const secretOutside = NodePath.join(tempRoot, "outside.jsonl");
        writeFileWithMtime(
          secretOutside,
          JSON.stringify({
            type: "event_msg",
            payload: { type: "user_message", message: "Should never follow symlink" },
          }),
          recentMs,
        );
        NodeFS.symlinkSync(secretOutside, NodePath.join(codexDir, y, m, d, "rollout-link.jsonl"));

        // 2. Claude: one standalone session with secret, one duplicate of a Nuko thread, one scratch dir to skip
        writeFileWithMtime(
          NodePath.join(claudeDir, "-Users-owner-Projects-reelapp", "claude-standalone.jsonl"),
          [
            JSON.stringify({
              type: "user",
              isCompactSummary: true,
              sessionId: "claude-standalone",
              cwd: "/Users/owner/Projects/reelapp",
              gitBranch: "feat/video-compress",
              timestamp: recentIso,
              message: {
                role: "user",
                content: "Compacted summary that must never become title",
              },
            }),
            JSON.stringify({
              type: "user",
              sessionId: "claude-standalone",
              cwd: "/Users/owner/Projects/reelapp",
              gitBranch: "feat/video-compress",
              timestamp: recentIso,
              message: {
                role: "user",
                content: "<task-notification>background task finished</task-notification>",
              },
            }),
            JSON.stringify({
              type: "user",
              sessionId: "claude-standalone",
              cwd: "/Users/owner/Projects/reelapp",
              gitBranch: "feat/video-compress",
              timestamp: recentIso,
              message: {
                role: "user",
                content:
                  "<system-reminder>internal</system-reminder>Compress /Users/owner/Videos/ReelApp reel MP4 size below 25MB",
              },
            }),
            JSON.stringify({
              type: "assistant",
              sessionId: "claude-standalone",
              message: {
                role: "assistant",
                model: "claude-opus-5-5",
                content: [
                  { type: "thinking", thinking: "internal thought" },
                  { type: "text", text: "Shrunk reel to 14.2MB with ffmpeg CRF 26." },
                ],
              },
            }),
          ].join("\n"),
          recentMs,
        );
        writeFileWithMtime(
          NodePath.join(claudeDir, "-Users-owner-Projects-personal", "claude-dup-nuko.jsonl"),
          [
            JSON.stringify({
              type: "user",
              sessionId: "claude-dup-nuko",
              cwd: "/Users/owner/Projects/personal",
              timestamp: recentIso,
              message: {
                role: "user",
                content: "Combine CP71A tax PDFs with totals for this quarter",
              },
            }),
            JSON.stringify({
              type: "assistant",
              sessionId: "claude-dup-nuko",
              message: {
                role: "assistant",
                model: "claude-opus-5-5",
                content: [{ type: "text", text: "Combined PDFs." }],
              },
            }),
          ].join("\n"),
          recentMs,
        );
        writeFileWithMtime(
          NodePath.join(claudeDir, "-Users-owner-Projects-secrets", "claude-secret.jsonl"),
          [
            JSON.stringify({
              type: "user",
              sessionId: "claude-secret",
              cwd: "/Users/owner/Projects/secrets",
              timestamp: recentIso,
              message: {
                role: "user",
                content: "Rotate ghp_abcdefghijklmnopqrstuvwxyz1234567890 right now",
              },
            }),
          ].join("\n"),
          recentMs - 10_000,
        );
        writeFileWithMtime(
          NodePath.join(claudeDir, "-Users-owner-Projects-t3-code", "claude-t3-code.jsonl"),
          JSON.stringify({
            type: "user",
            sessionId: "claude-t3-code",
            cwd: "/Users/owner/Projects/t3-code",
            timestamp: recentIso,
            message: { role: "user", content: "Fix sidebar keyboard shortcut in t3-code" },
          }),
          recentMs - 3_000,
        );
        writeFileWithMtime(
          NodePath.join(claudeDir, "-tmp-nuko-scratch-abc", "claude-scratch.jsonl"),
          JSON.stringify({
            type: "user",
            sessionId: "claude-scratch",
            timestamp: recentIso,
            message: { role: "user", content: "Scratch work should be skipped" },
          }),
          recentMs,
        );

        for (const entrypoint of ["t3-code", "sdk-cli", "sdk-ts", "cli"]) {
          writeFileWithMtime(
            NodePath.join(claudeDir, "-Users-owner-Projects-starters", `${entrypoint}.jsonl`),
            JSON.stringify({
              type: "user",
              entrypoint,
              sessionId: `claude-by-${entrypoint}`,
              timestamp: recentIso,
              message: { role: "user", content: `Tidy the pantry labels from ${entrypoint}` },
            }),
            recentMs,
          );
        }
        for (const [id, originator, source] of [
          ["codex-by-app", "Codex Desktop", "vscode"],
          ["codex-by-t3", "T3 Code", "vscode"],
          ["codex-by-exec", "codex_exec", "exec"],
        ]) {
          writeFileWithMtime(
            NodePath.join(codexDir, y, m, d, `rollout-${id}.jsonl`),
            [
              { type: "session_meta", payload: { id, originator, source, timestamp: recentIso } },
              {
                type: "event_msg",
                payload: { type: "user_message", message: `Water the balcony plants, ${id}` },
              },
            ]
              .map((line) => JSON.stringify(line))
              .join("\n"),
            recentMs,
          );
        }

        // 3. Official T3 SQLite database (closed WAL mode: must NOT create -wal/-shm sidecars on scan)
        NodeFS.mkdirSync(NodePath.dirname(t3DbPath), { recursive: true });
        const officialDb = new NodeSqlite.DatabaseSync(t3DbPath);
        try {
          officialDb.exec("PRAGMA journal_mode = WAL;");
          officialDb.exec(`
            CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted_at TEXT);
            CREATE TABLE orchestration_v2_projection_threads (
              thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
              created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_messages (
              message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL,
              created_at TEXT NOT NULL, payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
              run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_turn_items (
              item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
              ordinal INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL, payload_json TEXT NOT NULL
            );
          `);
          officialDb
            .prepare("INSERT INTO projection_projects VALUES (?, ?, NULL)")
            .run("p-hotel", "Example Hotel");
          officialDb
            .prepare(
              "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, ?)",
            )
            .run(
              "t3-dvr",
              "p-hotel",
              "DVR camera reboots every 10 minutes",
              recentIso,
              recentIso,
              JSON.stringify({
                createdBy: "user",
                modelSelection: { model: "gpt-6.2-sol" },
                pullRequests: [
                  {
                    url: "https://user:secret@github.com/org/repo/pull/12?token=abc#diff",
                    snapshot: { state: "open" },
                  },
                ],
              }),
            );
          officialDb
            .prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)")
            .run("r-dvr", "t3-dvr", 1, "completed");
          officialDb
            .prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)")
            .run(
              "m-dvr-u",
              "t3-dvr",
              "user",
              recentIso,
              JSON.stringify({
                id: "m-dvr-u",
                role: "user",
                text: "Check why the lobby DVR reboots every 10 min; notify ops@hotel.example",
                createdAt: recentIso,
              }),
            );
          officialDb
            .prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)")
            .run(
              "m-dvr-a",
              "t3-dvr",
              "assistant",
              recentIso,
              JSON.stringify({
                id: "m-dvr-a",
                role: "assistant",
                runId: "r-dvr",
                text: "Ruled out dvr01; thermal shutdown on the DVR unit.",
                streaming: false,
                createdAt: recentIso,
                updatedAt: recentIso,
              }),
            );
          // Excluded official T3 Bot thread
          officialDb
            .prepare(
              "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, ?)",
            )
            .run(
              "t3-bot",
              "p-hotel",
              "Bot thread",
              recentIso,
              recentIso,
              JSON.stringify({ createdBy: "user", botConfig: { enabled: true } }),
            );
        } finally {
          officialDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          officialDb.close();
        }
        // Remove any residual WAL/SHM sidecars to simulate a cleanly closed WAL database.
        NodeFS.rmSync(`${t3DbPath}-wal`, { force: true });
        NodeFS.rmSync(`${t3DbPath}-shm`, { force: true });

        // Seed Nuko DB with a thread that duplicates claude-dup-nuko.jsonl
        const sql = yield* SqlClient.SqlClient;
        yield* seedNukoProjectionSchema(sql);
        yield* sql`INSERT INTO projection_projects VALUES ('p-nuko', 'Personal', NULL)`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES (
            'nuko-cp71a', 'p-nuko', 'Combine CP71A PDFs',
            ${recentIso}, ${recentIso}, NULL,
            ${JSON.stringify({ createdBy: "user", modelSelection: { model: "claude-opus-5-5" } })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES (
            'm-nuko-u', 'nuko-cp71a', 'user', ${recentIso},
            ${JSON.stringify({
              id: "m-nuko-u",
              role: "user",
              text: "Combine CP71A tax PDFs with totals for this quarter",
              createdAt: recentIso,
            })}
          )
        `;

        const snapshot = yield* collectLocalUserActivity(sql, {
          machine: "laptop Mac",
          environmentId: "env-laptop",
          lookbackDays: 7,
          nowMs,
          extraCollectors: makeExternalSessionCollectors({
            codexSessionsDir: codexDir,
            claudeProjectsDir: claudeDir,
            t3OfficialDbPath: t3DbPath,
          }),
        });

        const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));

        // Nuko thread won dedupe over claude:claude-dup-nuko
        expect(byId.has("nuko-cp71a")).toBe(true);
        expect(byId.has("claude:claude-dup-nuko")).toBe(false);

        // Codex session found with bounded head+tail read & masked PII
        const codex = byId.get("codex:codex-ana-bills");
        expect(codex).toBeDefined();
        expect(codex?.source).toBe("codex_session");
        expect(codex?.model).toBe("gpt-6.2-sol");
        expect(codex?.project).toBe("personal-admin");
        expect(codex?.firstUser).toContain("[email]");
        expect(codex?.firstUser).toContain("[address]");
        expect(codex?.firstUser).not.toContain("ana@example.com");
        expect(codex?.firstUser).not.toContain("123 Main Street");
        expect(codex?.lastMsg).toContain("[phone]");
        expect(codex?.lastMsg).not.toContain("305-555-0144");

        // Resumed 4-month-old Codex rollout started from `/home/alice` kept and username masked
        const resumedHome = byId.get("codex:codex-resumed-home");
        expect(resumedHome).toBeDefined();
        expect(resumedHome?.project).toBe("home");
        expect(resumedHome?.project).not.toContain("alice");

        // In-progress Codex rollout reports status "running" and omits in-flight progress text
        const runningCodex = byId.get("codex:codex-running");
        expect(runningCodex).toBeDefined();
        expect(runningCodex?.status).toBe("running");
        expect(runningCodex?.lastMsg).toBe("");

        // Claude session in a project named `t3-code` is kept (not treated as scratch)
        expect(byId.has("claude:claude-t3-code")).toBe(true);

        const startedByOwner = snapshot.entries
          .map(({ id }) => id)
          .filter((id) => /:(?:claude|codex)-by-/u.test(id));
        expect(startedByOwner.toSorted()).toEqual(["claude:claude-by-cli", "codex:codex-by-app"]);

        // Subagent, automated prompt, and symlink were skipped
        expect(byId.has("codex:codex-sub")).toBe(false);
        expect(byId.has("codex:codex-auto")).toBe(false);
        expect(snapshot.entries.some((e) => e.firstUser.includes("symlink"))).toBe(false);

        // Claude standalone found (task-notification skipped, home username masked, thinking skipped)
        const claude = byId.get("claude:claude-standalone");
        expect(claude).toBeDefined();
        expect(claude?.source).toBe("claude_session");
        expect(claude?.branch).toBe("feat/video-compress");
        expect(claude?.firstUser).toBe("Compress ~/Videos/ReelApp reel MP4 size below 25MB");
        expect(claude?.firstUser).not.toContain("/Users/owner");
        expect(claude?.lastMsg).toBe("Shrunk reel to 14.2MB with ffmpeg CRF 26.");

        const claudeSecret = byId.get("claude:claude-secret");
        expect(claudeSecret).toBeDefined();
        expect(claudeSecret?.firstUser).toBe("[withheld: secret]");
        expect(claudeSecret?.title).toBe("secrets");
        expect(byId.has("claude:claude-scratch")).toBe(false);

        // Official T3 session found read-only with masked email, stripped PR credentials, and zero WAL sidecars created
        const t3 = byId.get("t3:t3-dvr");
        expect(t3).toBeDefined();
        expect(t3?.source).toBe("t3_official");
        expect(t3?.link).toBeNull();
        expect(t3?.project).toBe("Example Hotel");
        expect(t3?.pullRequests).toEqual(["https://github.com/org/repo/pull/12 (open)"]);
        expect(t3?.firstUser).toContain("[email]");
        expect(t3?.firstUser).not.toContain("ops@hotel.example");
        expect(t3?.lastMsg).toContain("thermal shutdown");
        expect(byId.has("t3:t3-bot")).toBe(false);
        expect(NodeFS.existsSync(`${t3DbPath}-wal`)).toBe(false);
        expect(NodeFS.existsSync(`${t3DbPath}-shm`)).toBe(false);

        // Also verify WAL present without -shm never creates -shm in the source directory.
        NodeFS.writeFileSync(`${t3DbPath}-wal`, Buffer.alloc(0));
        const walOnlyCollectors = makeExternalSessionCollectors({
          codexSessionsDir: null,
          claudeProjectsDir: null,
          t3OfficialDbPath: t3DbPath,
        });
        const walOnlyRes = yield* walOnlyCollectors[0]!({
          machine: "laptop Mac",
          environmentId: "env-laptop",
          sinceIso: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 60 * 60_000)),
          limit: 10,
        });
        expect(walOnlyRes.entries.map((e) => e.id)).toEqual(["t3:t3-dvr"]);
        expect(NodeFS.existsSync(`${t3DbPath}-shm`)).toBe(false);

        // Also verify a live WAL+SHM database leaves the source -shm file byte-identical.
        const liveWriter = new NodeSqlite.DatabaseSync(t3DbPath);
        try {
          liveWriter.prepare("SELECT count(*) FROM projection_projects").get();
          const shmBefore = NodeFS.readFileSync(`${t3DbPath}-shm`);
          const liveRes = yield* walOnlyCollectors[0]!({
            machine: "laptop Mac",
            environmentId: "env-laptop",
            sinceIso: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 60 * 60_000)),
            limit: 10,
          });
          expect(liveRes.entries.map((e) => e.id)).toEqual(["t3:t3-dvr"]);
          const shmAfter = NodeFS.readFileSync(`${t3DbPath}-shm`);
          expect(shmAfter.equals(shmBefore)).toBe(true);
        } finally {
          liveWriter.close();
        }
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect("respects opt-out env flag and preserves same-prompt entries from different days", () =>
    Effect.sync(() => {
      expect(
        defaultExternalSessionPaths({ NUKO_ALREADY_HANDLED_SCAN_EXTERNAL: "0" }, "/home/u"),
      ).toBeNull();
      const makeEntry = (
        id: string,
        source: UserActivityEntry["source"],
        ts: string,
      ): UserActivityEntry => ({
        id,
        source,
        machine: "laptop Mac",
        environmentId: "env-laptop",
        link: source === "nuko" ? "[t](t3-thread://v2/env-laptop/t)" : null,
        title: "Weekly payroll review",
        project: "Ops",
        branch: null,
        pullRequests: [],
        model: null,
        status: "completed",
        settled: false,
        createdAt: ts,
        updatedAt: ts,
        firstUser: "Check weekly payroll spreadsheet totals and flag anomalies",
        lastMsg: "Done.",
      });
      const deduped = dedupeUserActivityEntries([
        makeEntry("claude:day1-a", "claude_session", "2026-12-09T14:00:00.000Z"),
        makeEntry("claude:day1-b", "claude_session", "2026-12-09T14:04:00.000Z"),
        makeEntry("nuko-day1-a", "nuko", "2026-12-09T14:02:00.000Z"),
        // Distinct same-source Nuko thread with same prompt prefix must NOT be dropped.
        makeEntry("nuko-day1-b", "nuko", "2026-12-09T14:05:00.000Z"),
        makeEntry("claude:day2", "claude_session", "2026-12-10T14:00:00.000Z"),
      ]);
      // nuko-day1-a suppresses claude:day1-a, nuko-day1-b suppresses claude:day1-b; single nuko entry only suppresses one.
      expect(deduped.map((e) => e.id)).toEqual(["nuko-day1-b", "nuko-day1-a", "claude:day2"]);

      const singleNukoDeduped = dedupeUserActivityEntries([
        makeEntry("nuko-only", "nuko", "2026-12-09T14:02:00.000Z"),
        makeEntry("codex:copy", "codex_session", "2026-12-09T14:02:30.000Z"),
        makeEntry("codex:retry", "codex_session", "2026-12-09T14:06:00.000Z"),
      ]);
      expect(singleNukoDeduped.map((e) => e.id)).toEqual(["nuko-only", "codex:retry"]);

      // Two-day-old Nuko thread updated today must NOT suppress a brand-new Codex run with same prompt.
      const resumedOldNuko: UserActivityEntry = {
        ...makeEntry("nuko-old", "nuko", "2026-12-08T14:00:00.000Z"),
        updatedAt: "2026-12-10T14:00:00.000Z",
      };
      const newCodex = makeEntry("codex:fresh", "codex_session", "2026-12-10T14:00:00.000Z");
      expect(dedupeUserActivityEntries([resumedOldNuko, newCodex]).map((e) => e.id)).toEqual([
        "nuko-old",
        "codex:fresh",
      ]);
    }),
  );
});
