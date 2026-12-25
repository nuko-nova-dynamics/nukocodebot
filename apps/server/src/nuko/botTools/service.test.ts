import * as SlowClock from "../../../testkit/slowClock.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { NukoBotToolCheck, NukoBotToolsNeedYou } from "@t3tools/contracts/nuko/botTools";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EMPTY_MCP_PROVIDER_SESSION_TOOLS } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { markToolFreeThread } from "../promises/toolFree.ts";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureRoutineTables } from "../routines/routineStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as NukoBotTools from "./service.ts";
import { NukoBotToolsService } from "./tag.ts";
import { NUKO_SERVER_FAILED_STARTS_MAX, nukoSkillLinkFolderKey } from "./resolve.ts";

import { ensureMorningBriefTable } from "../morningBrief.ts";
import { ensureVoiceCheckTable } from "../voice/check.ts";
const claudeA = ProviderInstanceId.make("claude-a");
const claudeB = ProviderInstanceId.make("claude-b");
const on = (instanceId: ProviderInstanceId) =>
  ({ instanceId, model: "claude-test" }) as unknown as ModelSelection;

const bot = (tools: object) =>
  ({
    id: ThreadId.make("bot:nico"),
    lineage: { parentThreadId: null },
    modelSelection: on(claudeA),
    botConfig: { enabled: true, muteChildren: false, tools },
  }) as unknown as OrchestrationV2AppThread;
const githubOnly = bot({ mcpServers: [{ name: "github", from: { kind: "nuko" } }] });
let current = githubOnly;
// Threads other than `current` the store can find, such as a routine run.
const others = new Map<string, OrchestrationV2AppThread>();
// Projects the store can find, by id.
const projectRows = new Map<string, ProjectStore.ProjectRow>();

const layer = (home: string) =>
  NukoBotTools.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          get: (projectId: string) =>
            Effect.succeed(Option.fromNullishOr(projectRows.get(projectId))),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          findThread: (id: string) => Effect.succeed(others.get(id) ?? current),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              github: {
                enabled: false,
                transport: { type: "stdio", command: "gh-mcp", args: [], env: [] },
              },
            },
            projectSettingsOverrides: { app: { disabledSkills: { "off-at-home": true } } },
          })),
          fromUnparsedFile: () => false,
        } as unknown as ServerSettings.ServerSettingsService["Service"]),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed(
            [claudeA, claudeB].map((instanceId) => ({
              instanceId,
              driver: "claudeAgent",
              skills: [],
            })),
          ),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        ServerConfig.layerTest(home, home),
      ),
    ),
  );

/** Runs `body` against the service, with HOME in an empty folder so no real config is read. */
const withService = <A, E>(
  body: (
    service: NukoBotToolsService["Service"],
  ) => Effect.Effect<A, E, FileSystem.FileSystem | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    current = githubOnly;
    others.clear();
    projectRows.clear();
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "t3-nuko-bot-tools-",
    });
    return yield* Effect.flatMap(NukoBotToolsService, body).pipe(
      Effect.provide(layer(home)),
      Effect.provideService(HostProcess.Environment, { HOME: home }),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer)),
  );

// Fails instead of hanging when nothing is published.
const published = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.join(fiber).pipe(Effect.timeout("5 seconds"));

const failedStart = {
  server: "github",
  status: "failed",
  error: "boom",
  failedStart: true,
} as const;

/** The Bot as its config reads once `toolsNeedYou` is written. */
const written = (thread: OrchestrationV2AppThread, toolsNeedYou: NukoBotToolsNeedYou | null) =>
  ({
    ...thread,
    botConfig: {
      ...(thread.botConfig as object),
      ...(toolsNeedYou === null ? {} : { toolsNeedYou }),
    },
  }) as unknown as OrchestrationV2AppThread;

const countOf = (update: Option.Option<NukoBotToolsNeedYou | null>) =>
  Option.isNone(update) ? "unchanged" : (update.value?.count ?? 0);

it.effect("queues a Bot when the provider reports a server failing, and counts it then", () =>
  withService((service) =>
    Effect.gen(function* () {
      const changes = yield* service.toolsNeedYouChanges.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
      assert.deepEqual([...(yield* published(changes))], [githubOnly.id]);
      assert.strictEqual(countOf(yield* service.toolsNeedYouUpdate(githubOnly.id)), 1);
    }),
  ),
);

it.effect("counts on the Bot's saved provider and names, as its page does", () =>
  withService((service) =>
    Effect.gen(function* () {
      const land = { name: "land", from: { kind: "machine" } };
      const both = bot({
        skills: [land],
        mcpServers: [{ name: "github", from: { kind: "nuko" } }],
      });
      current = both;
      yield* service.sessionTools(both.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      yield* service.observeServerStatus(both.id, claudeA, failedStart);
      // github fails and `land` is not installed in the empty HOME: two names need the user.
      const two = yield* service.toolsNeedYouUpdate(both.id);
      assert.strictEqual(countOf(two), 2);
      current = written(both, Option.getOrThrow(two));
      // A turn on another provider leaves the count alone.
      yield* service.turn(both, on(claudeB));
      assert.strictEqual(countOf(yield* service.toolsNeedYouUpdate(both.id)), "unchanged");
      // Moving the Bot to a provider where github has not failed recounts it.
      current = written({ ...both, modelSelection: on(claudeB) }, Option.getOrThrow(two));
      assert.strictEqual(countOf(yield* service.toolsNeedYouUpdate(both.id)), 1);
      // So does dropping github from its saved names.
      current = written(
        {
          ...both,
          botConfig: { ...(both.botConfig as object), tools: { skills: [land] } },
        } as unknown as OrchestrationV2AppThread,
        Option.getOrThrow(two),
      );
      assert.strictEqual(countOf(yield* service.toolsNeedYouUpdate(both.id)), 1);
    }),
  ),
);

it.effect("reconciles wrong-case and dangling symlinks when linking Bot skills", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root } = yield* homeProject([[".agents/skills", "caf\u00e9"]], undefined);
        const first = yield* service.prepare(current, on(claudeA));
        assert.isDefined(first.skillsRoot);
        const skillsDir = `${first.skillsRoot}/.claude/skills`;
        // Replace with a wrong-case dangling symlink (works on case-insensitive volumes too).
        yield* fileSystem.remove(`${skillsDir}/caf\u00e9`, { recursive: true });
        yield* fileSystem.symlink(`${root}/missing-target`, `${skillsDir}/CAF\u00c9`);
        yield* SlowClock.adjust("31 seconds");
        const next = yield* service.prepare(current, on(claudeA));
        assert.isNull(next.refusal);
        const entries = yield* fileSystem.readDirectory(skillsDir);
        assert.strictEqual(entries.length, 1);
        assert.strictEqual(
          nukoSkillLinkFolderKey(entries[0]!),
          nukoSkillLinkFolderKey("caf\u00e9"),
        );
        assert.strictEqual(
          (yield* fileSystem.readLink(`${skillsDir}/${entries[0]!}`)).normalize("NFC"),
          `${root}/.agents/skills/caf\u00e9`.normalize("NFC"),
        );
      }),
    ),
  ),
);

it.effect("counts a routine run's failed starts on the run, not on its Bot", () =>
  withService((service) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRoutineTables(sql);
      const run = {
        id: ThreadId.make("run:1"),
        lineage: { parentThreadId: null },
        modelSelection: on(claudeA),
      } as unknown as OrchestrationV2AppThread;
      others.set(run.id, run);
      yield* sql`INSERT INTO nuko_routines (task_id, bot_thread_id) VALUES ('task:1', ${githubOnly.id})`;
      yield* sql`INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
        VALUES ('scheduled-task:task:1:1:manual', 'task:1', ${run.id}, 'launching', '2026-12-01T00:00:00Z')`;
      yield* service.sessionTools(run.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      for (let start = 0; start < NUKO_SERVER_FAILED_STARTS_MAX; start++)
        yield* service.observeServerStatus(run.id, claudeA, failedStart);
      const names = (thread: OrchestrationV2AppThread) =>
        service
          .prepare(thread, on(claudeA))
          .pipe(Effect.map((prepared) => prepared.servers.map((server) => server.name)));
      assert.deepEqual(yield* names(run), []);
      assert.deepEqual(yield* names(githubOnly), ["github"]);
    }),
  ),
);

it.effect("gives a worker exactly what its Bot handed it, and nothing without a grant", () =>
  withService((service) =>
    Effect.gen(function* () {
      const worker = (id: string) =>
        ({
          id: ThreadId.make(id),
          lineage: { parentThreadId: null },
          modelSelection: on(claudeA),
        }) as unknown as OrchestrationV2AppThread;
      const handed = worker("worker:handed");
      const plain = worker("worker:plain");
      others.set(handed.id, handed);
      others.set(plain.id, plain);
      yield* service.handToWorker({
        botThreadId: githubOnly.id,
        workerThreadId: handed.id,
        names: ["github"],
      });
      const refused = yield* service
        .handToWorker({ botThreadId: githubOnly.id, workerThreadId: plain.id, names: ["linear"] })
        .pipe(Effect.flip);
      assert.include(refused.message, "linear");
      const names = (thread: OrchestrationV2AppThread) =>
        service
          .prepare(thread, on(claudeA))
          .pipe(Effect.map((prepared) => prepared.servers.map((server) => server.name)));
      assert.deepEqual(yield* names(handed), ["github"]);
      assert.deepEqual(yield* names(plain), []);
    }),
  ),
);

it.effect("tries a left-out server again: its live session ends and the next one gets it", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      for (let start = 0; start < NUKO_SERVER_FAILED_STARTS_MAX; start++)
        yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
      const servers = service
        .prepare(githubOnly, on(claudeA))
        .pipe(Effect.map((prepared) => prepared.servers.map((server) => server.name)));
      assert.deepEqual(yield* servers, []);
      const changes = yield* service.toolsNeedYouChanges.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      const ends = yield* service.sessionsToEnd.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* service.tryAgain(githubOnly.id, "github");
      assert.deepEqual([...(yield* published(changes))], [githubOnly.id]);
      assert.deepEqual(
        [...(yield* published(ends))].map((end) => end.threadId),
        [githubOnly.id],
      );
      assert.deepEqual(yield* servers, ["github"]);
    }),
  ),
);

it.effect("a sign-in clears the report only on the provider it signed in on", () =>
  withService((service) =>
    Effect.gen(function* () {
      for (const instance of [claudeA, claudeB]) {
        yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, instance);
        for (let start = 0; start < NUKO_SERVER_FAILED_STARTS_MAX; start++)
          yield* service.observeServerStatus(githubOnly.id, instance, failedStart);
      }
      const servers = (instance: ProviderInstanceId) =>
        service
          .prepare(githubOnly, on(instance))
          .pipe(Effect.map((prepared) => prepared.servers.map((server) => server.name)));
      yield* service.signedIn(githubOnly.id, claudeA, "github");
      assert.deepEqual(yield* servers(claudeA), ["github"]);
      assert.deepEqual(yield* servers(claudeB), []);
    }),
  ),
);

it.effect("refuses a secret it can't save without ever saying the value back", () =>
  withService((service) =>
    Effect.gen(function* () {
      current = bot({ secrets: ["LINEAR_TOKEN"] });
      const secret = "sk-live-never-echo-0123456789";
      const refusal = (name: string, value: string) =>
        service.addSecret(current.id, name, Redacted.make(value)).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      const messages = [
        yield* refusal("linear", secret),
        yield* refusal("OTHER_TOKEN", secret),
        yield* refusal("LINEAR_TOKEN", "short"),
        // The test environment has no service account token.
        yield* refusal("LINEAR_TOKEN", secret),
      ];
      assert.match(messages[0]!, /uppercase environment variable name/);
      assert.match(messages[1]!, /doesn't name the secret OTHER_TOKEN/);
      assert.match(messages[2]!, /at least 8 characters/);
      assert.match(messages[3]!, /no 1Password access, so it can't save LINEAR_TOKEN/);
      for (const message of messages) assert.notInclude(message, secret);
    }),
  ),
);

/** A temp home project "app" with these skills and this `.mcp.json` text, and a Bot living there. */
const homeProject = (
  skills: ReadonlyArray<readonly [folder: string, name: string]>,
  mcpJson: string | undefined,
  tools: object = {},
  instanceId: ProviderInstanceId = claudeA,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nuko-home-" });
    const skill = (folder: string, name: string) =>
      fileSystem
        .makeDirectory(`${root}/${folder}/${name}`, { recursive: true })
        .pipe(
          Effect.andThen(
            fileSystem.writeFileString(
              `${root}/${folder}/${name}/SKILL.md`,
              `---\nname: ${name}\ndescription: ${name} things\n---\nDo ${name}.\n`,
            ),
          ),
        );
    for (const [folder, name] of skills) yield* skill(folder, name);
    if (mcpJson !== undefined) yield* fileSystem.writeFileString(`${root}/.mcp.json`, mcpJson);
    projectRows.set("app", { projectId: "app", title: "acme/app", workspaceRoot: root } as never);
    current = {
      ...bot({}),
      modelSelection: on(instanceId),
      botConfig: {
        enabled: true,
        muteChildren: false,
        tools,
        homeProject: { environmentId: "local", projectId: "app" },
      },
    } as unknown as OrchestrationV2AppThread;
    return { skill, root };
  });

const linearMcpJson = JSON.stringify({
  mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
});

it.effect("gives a Bot its home project's skills as they change, and only offers its servers", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { skill } = yield* homeProject([[".claude/skills", "deploy"]], linearMcpJson);
        const names = (checks: ReadonlyArray<NukoBotToolCheck>) =>
          checks.map((check) => [check.name, check.status, check.homeProject]);

        const first = yield* service.inspect({ threadId: current.id });
        assert.deepStrictEqual(names(first.checks), [["deploy", "ready", true]]);
        assert.deepStrictEqual(
          first.offered?.map((offer) => offer.name),
          ["linear"],
        );
        // A skill added to the project later shows up without an edit to the Bot.
        yield* skill(".agents/skills", "seed-db");
        const next = yield* service.inspect({ threadId: current.id });
        assert.deepStrictEqual(names(next.checks), [
          ["deploy", "ready", true],
          ["seed-db", "ready", true],
        ]);
        // The offered server never reaches a session by itself.
        const session = yield* service.sessionTools(
          current.id,
          EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          claudeA,
        );
        assert.isFalse(JSON.stringify(session).includes("mcp.linear.app"));
      }),
    ),
  ),
);

it.effect("leaves other machines' Nuko servers out of a Bot's session, and out of no other's", () =>
  withService((service) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRoutineTables(sql);
      yield* ensureMorningBriefTable(sql);
      yield* ensureVoiceCheckTable(sql);
      const fileSystem = yield* FileSystem.FileSystem;
      const http = (url: string) => ({ type: "http", url, headers: { Authorization: "Bearer x" } });
      yield* fileSystem.writeFileString(
        `${yield* HostProcess.HomeDirectory}/.claude.json`,
        JSON.stringify({
          mcpServers: {
            "nuko-hopper": http("https://hopper.example:4773/mcp"),
            "nuko-added-later": http("https://later.example:4773/mcp"),
            "t3-oldmac": http("https://oldmac.example:4773/mcp"),
            "t3-code": http("http://127.0.0.1:4773/mcp"),
            "nuko-notes": { command: "notes-mcp" },
            firecrawl: http("https://firecrawl.example/mcp"),
          },
        }),
      );
      const base = { ...EMPTY_MCP_PROVIDER_SESSION_TOOLS, disabledAgentMcpServers: ["off"] };
      const off = (thread: OrchestrationV2AppThread) => {
        others.set(thread.id, thread);
        return service
          .sessionTools(thread.id, base, claudeA)
          .pipe(Effect.map((tools) => tools.disabledAgentMcpServers));
      };
      const machines = ["nuko-added-later", "nuko-hopper", "off", "t3-oldmac"];
      assert.deepStrictEqual(yield* off(bot({})), machines);
      assert.deepStrictEqual(yield* off(githubOnly), machines);
      const picked = bot({ mcpServers: [{ name: "nuko-hopper", from: { kind: "machine" } }] });
      assert.deepStrictEqual(yield* off(picked), ["nuko-added-later", "off", "t3-oldmac"]);
      const worker = { ...bot({}), id: ThreadId.make("worker"), botConfig: undefined };
      assert.deepStrictEqual(yield* off(worker as unknown as OrchestrationV2AppThread), ["off"]);
    }),
  ),
);

it.effect("blocks every home .mcp.json server, and passes a picked one only through Nuko", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* homeProject([], linearMcpJson, {
          mcpServers: [
            {
              name: "linear",
              from: { kind: "project", project: { environmentId: "local", projectId: "app" } },
            },
          ],
        });
        const picked = yield* service.sessionTools(
          current.id,
          EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          claudeA,
        );
        assert.deepStrictEqual(picked.nukoBlockedProjectServers, ["linear"]);
        assert.isTrue(picked.nukoBlockWorkspaceMcpJson);
        assert.deepStrictEqual(
          picked.servers.map((server) => server.name),
          ["linear"],
        );
        // Names it can't read may be anything, so the session takes only the servers Nuko passes.
        yield* homeProject([], "{ not json");
        const unreadable = yield* service.sessionTools(
          current.id,
          EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          claudeA,
        );
        assert.isTrue(unreadable.nukoStrictMcpConfig);
        assert.isUndefined(unreadable.nukoBlockedProjectServers);
      }),
    ),
  ),
);

// nuko: regression: joining the routine row to recognize dream runs gave a brief run with no
// routine row the Settings servers.
it.effect.each(["brief", "dream", "marked-brief"] as const)(
  "gives a %s run no MCP server, even one enabled in Settings",
  (kind) =>
    withService((service) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRoutineTables(sql);
        yield* ensureMorningBriefTable(sql);
        yield* ensureVoiceCheckTable(sql);
        const threadId = `thread-${kind}-run` as ThreadId;
        if (kind === "brief") {
          yield* sql`INSERT INTO nuko_morning_brief (id, task_id, created_at) VALUES (1, 'task-brief', '2026-12-02T00:00:00.000Z')`;
          yield* sql`INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at) VALUES ('occ-1', 'task-brief', ${threadId}, 'running', '2026-12-02T08:00:00.000Z')`;
        } else if (kind === "dream") {
          yield* sql`INSERT INTO nuko_routines (task_id, bot_thread_id, kind) VALUES ('task-dream', 'bot-dreamer', 'dream')`;
          yield* sql`INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at) VALUES ('occ-dream', 'task-dream', ${threadId}, 'running', '2026-12-02T03:00:00.000Z')`;
        } else {
          yield* markToolFreeThread(sql, threadId, "task-brief", "claudeAgent");
        }
        const behest = {
          ...EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          servers: [{ name: "behest" } as never],
        };
        const tools = yield* service.sessionTools(threadId, behest, claudeA);
        assert.deepStrictEqual(tools.servers, []);
        assert.strictEqual(tools.nukoNoTools, true);
        if (kind === "brief") {
          assert.strictEqual(tools.nukoStrictMcpConfig, true);
          assert.strictEqual(tools.nukoNoFolderServers, true);
        }
      }),
    ),
);
