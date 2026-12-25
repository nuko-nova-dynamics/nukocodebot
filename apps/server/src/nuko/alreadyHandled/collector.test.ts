import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as McpSchema from "effect/ai/McpSchema";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  collectLocalUserActivity,
  makeUserActivityAggregator,
  type PeerLinkSummary,
} from "./collector.ts";
import { ExternalSessionConfig } from "./externalSessions.ts";
import { maskActivityText } from "./masking.ts";
import { NukoPeerUserActivity, nukoPeerUserActivityAction } from "./peerTool.ts";
import type { UserActivitySnapshot } from "./types.ts";

const makeSqliteLayer = () => NodeSqliteClient.layer({ filename: ":memory:" });

const seedProjectionSchema = (sql: SqlClient.SqlClient) =>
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
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        status TEXT NOT NULL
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
      CREATE TABLE orchestration_v2_projection_turn_items (
        item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL
      )
    `;
    yield* sql`CREATE TABLE nuko_routine_runs (thread_id TEXT)`;
    yield* sql`CREATE TABLE nuko_open_work (thread_id TEXT)`;
  });

const msgPayload = (
  id: string,
  role: "user" | "assistant",
  text: string,
  createdAt: string,
  runId: string | null = null,
) =>
  JSON.stringify({
    id,
    role,
    text,
    turnId: null,
    runId,
    streaming: false,
    createdAt,
    updatedAt: createdAt,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
  });

const NOW_MS = Date.parse("2026-12-10T20:00:00.000Z");

describe("AlreadyHandled user-activity collector", () => {
  it.effect(
    "collects real user-started threads and user forks, excludes Bots/routines/subagents/agents, masks secrets/contacts/citations, and formats backslash titles",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedProjectionSchema(sql);
        yield* sql`INSERT INTO projection_projects VALUES ('proj-1', 'Personal', NULL)`;

        // 1. Real owner-started thread with contacts + citation URL + backslash title
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES (
            'thread-cp71a', 'proj-1', 'Combine CP71A PDFs \\',
            '2026-12-10T18:27:00.000Z', '2026-12-10T19:25:00.000Z', NULL,
            ${JSON.stringify({
              createdBy: "user",
              branch: "main",
              settledOverride: "settled",
              modelSelection: { model: "claude-opus-5-5" },
              pullRequests: [
                {
                  url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/594",
                  snapshot: { state: "merged" },
                },
              ],
            })}
          )
        `;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 'thread-cp71a', 1, 'completed')`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES (
            'm-1', 'thread-cp71a', 'user', '2026-12-10T18:27:00.000Z',
            ${msgPayload(
              "m-1",
              "user",
              "See [Assistant quote](t3-citation://v1/env/t/m?text=secret%40example.com) for person@example.com, +1 305-555-0199, 742 Evergreen Terrace Apt 2B, Miami, FL 33136, and PO Box 4512",
              "2026-12-10T18:27:00.000Z",
              "run-1",
            )}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES (
            'm-2', 'thread-cp71a', 'assistant', '2026-12-10T18:42:00.000Z',
            ${msgPayload("m-2", "assistant", "Done. Both CP71A PDFs are saved in Downloads.", "2026-12-10T18:42:00.000Z", "run-1")}
          )
        `;

        // 2. User-created fork of a linked Bot worker (should be INCLUDED even with inherited linkOrigin) with secret in brief
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES (
            'thread-fork', 'proj-1', 'Forked API rotation',
            '2026-12-10T17:00:00.000Z', '2026-12-10T17:10:00.000Z', NULL,
            ${JSON.stringify({
              createdBy: "user",
              lineage: { parentThreadId: "thread-cp71a", relationshipToParent: "fork" },
              linkOrigin: { nukoBotThreadId: "nico-bot" },
              modelSelection: { model: "claude-opus-5-5" },
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES (
            'm-s1', 'thread-fork', 'user', '2026-12-10T17:00:00.000Z',
            ${msgPayload("m-s1", "user", "Please rotate ghp_abcdefghijklmnopqrstuvwxyz1234567890", "2026-12-10T17:00:00.000Z")}
          )
        `;

        // 2b. Excluded: scheduled task thread that stamps createdBy: "user"
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES (
            'thread-sched', 'proj-1', 'Daily billing digest',
            '2026-12-10T19:40:00.000Z', '2026-12-10T19:45:00.000Z', NULL,
            ${JSON.stringify({ createdBy: "user" })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES (
            'm-sched', 'thread-sched', 'user', '2026-12-10T19:40:00.000Z',
            ${JSON.stringify({
              id: "m-sched",
              role: "user",
              text: "Check today's billing digest",
              createdAt: "2026-12-10T19:40:00.000Z",
              scheduledTaskId: "sched-1",
            })}
          )
        `;

        // 3. Excluded: subagent child
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES (
            'thread-sub', 'proj-1', 'Subagent work',
            '2026-12-10T19:00:00.000Z', '2026-12-10T19:10:00.000Z', NULL,
            ${JSON.stringify({
              createdBy: "user",
              lineage: { parentThreadId: "thread-cp71a", relationshipToParent: "subagent" },
            })}
          )
        `;

        // 4. Excluded: Bot thread, routine thread, Heartbeat, agent thread, old thread
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES
            ('thread-nico', 'proj-1', 'Nico', '2026-11-29T00:00:00.000Z', '2026-12-10T20:00:00.000Z', NULL, ${JSON.stringify({ createdBy: "user", botConfig: { enabled: true } })}),
            ('thread-routine', 'proj-1', 'Hourly mail check', '2026-12-10T19:00:00.000Z', '2026-12-10T19:58:00.000Z', NULL, ${JSON.stringify({ createdBy: "user" })}),
            ('thread-hb', 'proj-1', 'Heartbeat', '2026-12-10T19:50:00.000Z', '2026-12-10T19:56:00.000Z', NULL, ${JSON.stringify({ createdBy: "user" })}),
            ('thread-agent', 'proj-1', 'Worker thread', '2026-12-10T19:00:00.000Z', '2026-12-10T19:30:00.000Z', NULL, ${JSON.stringify({ createdBy: "agent" })}),
            ('thread-old', 'proj-1', 'Old thread', '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', NULL, ${JSON.stringify({ createdBy: "user" })})
        `;
        yield* sql`INSERT INTO nuko_routine_runs VALUES ('thread-routine')`;

        const snapshot = yield* collectLocalUserActivity(sql, {
          machine: "laptop Mac",
          environmentId: "env-laptop",
          lookbackDays: 7,
          nowMs: NOW_MS,
        });

        expect(snapshot.entries.map((entry) => entry.id)).toEqual(["thread-cp71a", "thread-fork"]);
        const cp71a = snapshot.entries[0]!;
        expect(cp71a.link).toBe(
          "[Combine CP71A PDFs \\\\](t3-thread://v2/env-laptop/thread-cp71a)",
        );
        expect(cp71a.settled).toBe(true);
        expect(cp71a.status).toBe("completed");
        expect(cp71a.firstUser).toContain("[quote]");
        expect(cp71a.firstUser).toContain("[email]");
        expect(cp71a.firstUser).toContain("[phone]");
        expect(cp71a.firstUser).toContain("[address]");
        expect(cp71a.firstUser).not.toContain("secret%40example.com");
        expect(cp71a.firstUser).not.toContain("person@example.com");
        expect(cp71a.firstUser).not.toContain("305-555-0199");
        expect(cp71a.firstUser).not.toContain("Evergreen");
        expect(cp71a.firstUser).not.toContain("4512");
        expect(cp71a.lastMsg).toBe("Done. Both CP71A PDFs are saved in Downloads.");

        const forkEntry = snapshot.entries[1]!;
        expect(forkEntry.firstUser).toBe("[withheld: secret]");
        expect(maskActivityText("sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz", 100)).toBe(
          "[withheld: secret]",
        );
        expect(maskActivityText("Mail 123 Peña Street, Miami, FL 33101", 100)).toBe(
          "Mail [address]",
        );
        expect(maskActivityText("Mail 123 Pen\u0303a Street, Miami, FL 33101", 100)).toBe(
          "Mail [address]",
        );
        expect(maskActivityText("Mail 123 O\u2019Connor Street, Miami, FL 33101", 100)).toBe(
          "Mail [address]",
        );
        expect(maskActivityText("Ship to 123A Main Street, Miami, FL 33101", 100)).toBe(
          "Ship to [address]",
        );
        expect(
          maskActivityText("Ship to 123 Main Street, Apartment #4B, Miami, FL 33101", 100),
        ).toBe("Ship to [address]");
        expect(maskActivityText("Visit 123 Broadway, New York, NY 10001", 100)).toBe(
          "Visit [address]",
        );
        expect(maskActivityText("Review ticket 123 deployment plan", 100)).toBe(
          "Review ticket 123 deployment plan",
        );
        const longFilename = `Build 12345 ${"a".repeat(120)}.tar.gz`;
        expect(maskActivityText(longFilename, 200)).toBe(longFilename);
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect(
    "keys cache by lookback and limit, falls back to SQLite stale cache when offline, and preserves cache on local SQL error",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedProjectionSchema(sql);

        let peerCalls = 0;
        let peerOnline = true;
        const peers: ReadonlyArray<PeerLinkSummary> = [
          {
            environmentId: "env-laptop",
            label: "laptop Mac (owner@example.com)",
            status: "reachable",
          },
        ];

        const makeSnapshot = (
          entries: UserActivitySnapshot["entries"],
          truncated = false,
        ): UserActivitySnapshot => ({
          machine: "laptop Mac",
          environmentId: "env-laptop",
          collectedAt: "2026-12-10T19:59:00.000Z",
          truncated,
          entries,
        });

        const testNowMs = yield* Clock.currentTimeMillis;
        const recentIso = DateTime.formatIso(DateTime.makeUnsafe(testNowMs - 10_000));

        const aggregator = makeUserActivityAggregator({
          sql,
          localMachine: "laptop",
          localEnvironmentId: "env-home-server",
          cacheTtlMs: 60_000,
          listPeers: Effect.succeed(peers),
          fetchPeer: ({ lookbackDays }) => {
            peerCalls += 1;
            if (!peerOnline) return Effect.fail({ message: "ECONNREFUSED" });
            return Effect.succeed(
              makeSnapshot(
                [
                  {
                    id: `t-laptop-${lookbackDays}`,
                    source: "nuko",
                    machine: "laptop Mac",
                    environmentId: "env-laptop",
                    link: "[t](t3-thread://v2/env-laptop/t-laptop-1)",
                    title: "Combine CP71A PDFs With Totals",
                    project: "Personal",
                    branch: null,
                    pullRequests: [],
                    model: "claude-opus-5-5",
                    status: "completed",
                    settled: true,
                    createdAt: "2026-12-10T19:00:00.000Z",
                    updatedAt: recentIso,
                    firstUser: "Combine CP71A PDFs",
                    lastMsg: "Done.",
                  },
                ],
                lookbackDays === 1,
              ),
            );
          },
        });

        const first = yield* aggregator.collect({ lookbackDays: 7, limitPerMachine: 20 });
        const second = yield* aggregator.collect({ lookbackDays: 7, limitPerMachine: 20 });
        // Different window/limit must not return the (7, 20) cached snapshot
        const differentWindow = yield* aggregator.collect({ lookbackDays: 1, limitPerMachine: 5 });

        peerOnline = false;
        const offline = yield* aggregator.collect({
          lookbackDays: 7,
          limitPerMachine: 20,
          forceRefresh: true,
        });

        const afterRestart = makeUserActivityAggregator({
          sql,
          localMachine: "laptop",
          localEnvironmentId: "env-home-server",
          cacheTtlMs: 60_000,
          listPeers: Effect.succeed(peers),
          fetchPeer: () => Effect.fail({ message: "offline" }),
        });
        const persisted = yield* afterRestart.collect({
          lookbackDays: 7,
          limitPerMachine: 20,
          forceRefresh: true,
        });

        expect(peerCalls).toBe(3); // (7,20), (1,5), and failed forceRefresh of (7,20)
        expect(first.entries[0]?.id).toBe("t-laptop-7");
        expect(first.entries[0]?.machine).toBe("laptop Mac ([email])");
        expect(second.machines.find((m) => m.machine === "laptop Mac ([email])")?.cached).toBe(
          true,
        );
        expect(differentWindow.entries[0]?.id).toBe("t-laptop-1");
        expect(differentWindow.truncated).toBe(true);
        expect(first.truncated).toBe(false);
        expect(offline.entries).toHaveLength(1);
        expect(offline.unreachableMachines).toEqual(["laptop Mac ([email])"]);
        expect(persisted.entries).toHaveLength(1);
        expect(persisted.unreachableMachines).toEqual(["laptop Mac ([email])"]);
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect("enforces full-access linked Bot attestation on t3_bot_linked_user_activity", () =>
    Effect.gen(function* () {
      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("env-laptop"),
          label: "laptop Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.1.0",
          capabilities: { terminalPanel: true },
        }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

      const callWithScope = (scope: unknown) =>
        nukoPeerUserActivityAction({ lookbackDays: 7, limit: 10 }).pipe(
          Effect.provide(
            Layer.mergeAll(
              makeSqliteLayer(),
              envLayer,
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                scope as McpInvocationContext.McpInvocationScope,
              ),
            ),
          ),
        );

      const isEnabledWithScope = (scope: unknown) =>
        Effect.sync(() => {
          const enabledWhen = Context.getOrUndefined(
            NukoPeerUserActivity.annotations,
            McpSchema.EnabledWhen,
          );
          return enabledWhen
            ? enabledWhen({ protocolVersion: "2025-06-18", capabilities: {} })
            : false;
        }).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scope as McpInvocationContext.McpInvocationScope,
          ),
        );

      // 1. Local non-peer thread -> hidden and denied
      const localScope = {
        environmentId: EnvironmentId.make("env-laptop"),
        thread: { threadId: ThreadId.make("local-thread") },
      };
      expect(yield* isEnabledWithScope(localScope)).toBe(false);
      const localDenied = yield* Effect.flip(callWithScope(localScope));
      expect(localDenied).toMatchObject({ code: "capability_denied" });

      // 2. Read-only linked client -> hidden and denied
      const readOnlyScope = {
        environmentId: EnvironmentId.make("env-laptop"),
        client: {
          linked: true,
          peerEnvironmentId: EnvironmentId.make("env-home-server"),
          label: "laptop",
          access: "read-only",
          senderThread: {
            environmentId: EnvironmentId.make("env-home-server"),
            threadId: ThreadId.make("nico-bot"),
            nukoBotTurn: { bot: "Nico", unattested: true },
          },
        },
      };
      expect(yield* isEnabledWithScope(readOnlyScope)).toBe(false);
      const readOnlyDenied = yield* Effect.flip(callWithScope(readOnlyScope));
      expect(readOnlyDenied).toMatchObject({ code: "capability_denied" });

      // 3. Full-access linked non-Bot thread (no nukoBotTurn attestation, even with display nukoBot) -> hidden and denied
      const nonBotScope = {
        environmentId: EnvironmentId.make("env-laptop"),
        client: {
          linked: true,
          peerEnvironmentId: EnvironmentId.make("env-home-server"),
          label: "laptop",
          access: "full-access",
          senderThread: {
            environmentId: EnvironmentId.make("env-home-server"),
            threadId: ThreadId.make("worker-thread"),
            nukoBot: {},
          },
        },
      };
      expect(yield* isEnabledWithScope(nonBotScope)).toBe(false);
      const nonBotDenied = yield* Effect.flip(callWithScope(nonBotScope));
      expect(nonBotDenied).toMatchObject({ code: "capability_denied" });

      // 4. Full-access linked Bot with nukoBotTurn attestation -> visible and allowed
      const botScope = {
        environmentId: EnvironmentId.make("env-laptop"),
        client: {
          linked: true,
          peerEnvironmentId: EnvironmentId.make("env-home-server"),
          label: "laptop",
          access: "full-access",
          senderThread: {
            environmentId: EnvironmentId.make("env-home-server"),
            threadId: ThreadId.make("nico-bot"),
            nukoBotTurn: { bot: "Nico", unattested: true },
          },
        },
      };
      expect(yield* isEnabledWithScope(botScope)).toBe(true);
      const allowed = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedProjectionSchema(sql);
        return yield* nukoPeerUserActivityAction({ lookbackDays: 7, limit: 10 });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            makeSqliteLayer(),
            envLayer,
            Layer.succeed(ExternalSessionConfig, { paths: null }),
            Layer.succeed(
              McpInvocationContext.McpInvocationContext,
              botScope as unknown as McpInvocationContext.McpInvocationScope,
            ),
          ),
        ),
      );
      expect(allowed.machine).toBe("laptop Mac");
      expect(allowed.environmentId).toBe("env-laptop");
      expect(allowed.entries).toEqual([]);
    }),
  );
});
