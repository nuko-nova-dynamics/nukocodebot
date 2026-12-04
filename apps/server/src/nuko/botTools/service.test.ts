import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ModelSelection,
  type NukoBotToolCheck,
  type NukoBotToolSource,
  type NukoBotToolsNeedYou,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { EMPTY_MCP_PROVIDER_SESSION_TOOLS } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
import { makeNukoDeferredBotTools } from "./deferred.ts";
import { nukoPlaceAdd } from "./place.ts";

import { ensureMorningBriefTable } from "../morningBrief.ts";
import { ensureVoiceCheckTable } from "../voice/check.ts";
const claudeA = ProviderInstanceId.make("claude-a");
const claudeB = ProviderInstanceId.make("claude-b");
const claudeC = ProviderInstanceId.make("claude-c");
const piInstance = ProviderInstanceId.make("pi");
const codexInstance = ProviderInstanceId.make("codex");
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
// Servers added to this machine's settings after the fixture's own.
let addedServers: Record<string, unknown> = {};
let settingsFileUnreadable = false;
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
              ...addedServers,
            },
            projectSettingsOverrides: { app: { disabledSkills: { "off-at-home": true } } },
          })),
          fromUnparsedFile: () => settingsFileUnreadable,
        } as unknown as ServerSettings.ServerSettingsService["Service"]),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([
            ...[claudeA, claudeB, claudeC].map((instanceId) => ({
              instanceId,
              driver: "claudeAgent",
              skills: [],
            })),
            { instanceId: piInstance, driver: "pi", skills: [] },
            { instanceId: codexInstance, driver: "codex", skills: [] },
          ]),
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
    addedServers = {};
    settingsFileUnreadable = false;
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

it.effect("clears the count when the server reconnects before the failure's count is written", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
      const failing = yield* service.toolsNeedYouUpdate(githubOnly.id);
      assert.strictEqual(countOf(failing), 1);
      yield* service.observeServerStatus(githubOnly.id, claudeA, {
        server: "github",
        status: "connected",
      });
      // The failure's write commits only now; the recount after it reads the reconnect.
      current = written(githubOnly, Option.getOrThrow(failing));
      assert.strictEqual(countOf(yield* service.toolsNeedYouUpdate(githubOnly.id)), 0);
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

it.effect("forgets a server's failures when its pick moves to a same-named server elsewhere", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
        // Nuko's github fails to start until the Bot leaves it out.
        for (let start = 0; start < 3; start += 1)
          yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
        const failing = yield* service.toolsNeedYouUpdate(githubOnly.id);
        assert.strictEqual(countOf(failing), 1);
        const fromApp = {
          kind: "project" as const,
          project: { environmentId: "local", projectId: "app" },
        };
        const githubMcpJson = JSON.stringify({
          mcpServers: { github: { type: "http", url: "https://gh/mcp" } },
        });
        // A waiting change that moves it is checked as the Bot will have it: no failure carried.
        yield* homeProject([], githubMcpJson, {
          mcpServers: [{ name: "github", from: { kind: "nuko" } }],
        });
        const draft = yield* service.inspect(
          { threadId: current.id },
          {
            mcpServers: [{ name: "github", from: fromApp as NukoBotToolSource }],
          },
        );
        assert.strictEqual(draft.checks.find((check) => check.name === "github")?.status, "ready");
        // The pick moves to the home project's own github, another server by the same name.
        yield* homeProject(
          [],
          JSON.stringify({ mcpServers: { github: { type: "http", url: "https://gh/mcp" } } }),
          {
            mcpServers: [
              {
                name: "github",
                from: { kind: "project", project: { environmentId: "local", projectId: "app" } },
              },
            ],
          },
        );
        current = written(current, Option.getOrThrow(failing));
        assert.strictEqual(countOf(yield* service.toolsNeedYouUpdate(githubOnly.id)), 0);
      }),
    ),
  ),
);

it.effect(
  "tags a server's failure with the ready pick that launched, not an earlier missing pick",
  () =>
    withService((service) =>
      Effect.gen(function* () {
        // Earlier pick is missing on the machine; later pick from Nuko's settings actually launches.
        const both = bot({
          mcpServers: [
            { name: "github", from: { kind: "machine" } },
            { name: "github", from: { kind: "nuko" } },
          ],
        });
        current = both;
        yield* service.sessionTools(both.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
        for (let start = 0; start < NUKO_SERVER_FAILED_STARTS_MAX; start += 1)
          yield* service.observeServerStatus(both.id, claudeA, failedStart);

        const prepared = yield* service.prepare(both, on(claudeA));
        // After three failed starts, the launched pick is left out and marked failing.
        assert.deepStrictEqual(prepared.servers, []);
        const machineCheck = prepared.checks.find(
          (check) => check.kind === "mcpServer" && check.from?.kind === "machine",
        );
        const nukoCheck = prepared.checks.find(
          (check) => check.kind === "mcpServer" && check.from?.kind === "nuko",
        );
        assert.strictEqual(machineCheck?.state, "notFound");
        assert.strictEqual(nukoCheck?.state, "failing");
        assert.include(nukoCheck?.detail ?? "", "failed to start 3 times in a row");
        // In a live turn, both picks keep their own status rather than collapsing by name.
        const liveTurn = yield* service.turn(both, on(claudeA), Effect.succeed(true));
        assert.include(liveTurn.note ?? "", "failed to start 3 times in a row");
        assert.include(liveTurn.note ?? "", "No provider's config on this machine");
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
        yield* TestClock.adjust("31 seconds");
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

it.effect(
  "reconciles coexisting folded aliases and retains HFS+ NFD-normalized links without churn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const home = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-nuko-vfs-" });
        const root = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-nuko-vfs-home-" });
        projectRows.set("app", {
          projectId: "app",
          title: "acme/app",
          workspaceRoot: root,
        } as never);
        current = {
          ...bot({}),
          modelSelection: on(claudeA),
          botConfig: {
            enabled: true,
            muteChildren: false,
            tools: {},
            homeProject: { environmentId: "local", projectId: "app" },
          },
        } as unknown as OrchestrationV2AppThread;

        const sourceSkillsDir = `${root}/.agents/skills`;
        const targetPath = `${sourceSkillsDir}/caf\u00e9`;
        const targetSkillFile = `${targetPath}/SKILL.md`;
        const links = new Map<string, string>([
          ["caf\u00e9", targetPath],
          ["cafe\u0301", targetPath],
          ["CAF\u00c9", `${root}/missing`],
        ]);
        let hfsNormalize = false;
        let removed: string[] = [];
        let created: string[] = [];
        const isSkillsPath = (p: string) =>
          p.includes("/bot-tools/") && p.includes("/.claude/skills");
        const entryOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
        const vfs = {
          ...baseFs,
          makeDirectory: (p: string, opts?: unknown) =>
            isSkillsPath(p) ? Effect.void : baseFs.makeDirectory(p, opts as never),
          readDirectory: (p: string, opts?: unknown) =>
            isSkillsPath(p)
              ? Effect.sync(() => [...links.keys()])
              : p === sourceSkillsDir
                ? Effect.succeed(["caf\u00e9"])
                : baseFs.readDirectory(p, opts as never),
          realPath: (p: string) =>
            p === targetPath || p === targetSkillFile ? Effect.succeed(p) : baseFs.realPath(p),
          readFileString: (p: string, encoding?: string) =>
            p === targetSkillFile
              ? Effect.succeed("---\nname: caf\u00e9\n---\nBrew.\n")
              : baseFs.readFileString(p, encoding),
          readLink: (p: string) =>
            isSkillsPath(p)
              ? Effect.suspend(() => {
                  const name = entryOf(p);
                  const direct = links.get(name);
                  if (direct !== undefined) return Effect.succeed(direct);
                  if (hfsNormalize) {
                    const match = [...links.entries()].find(
                      ([existing]) => existing.normalize("NFC") === name.normalize("NFC"),
                    );
                    if (match !== undefined) return Effect.succeed(match[1]);
                  }
                  return baseFs.readLink(`${home}/nonexistent-link`);
                })
              : baseFs.readLink(p),
          remove: (p: string, opts?: unknown) =>
            isSkillsPath(p)
              ? Effect.sync(() => {
                  const name = entryOf(p);
                  removed.push(name);
                  links.delete(name);
                })
              : baseFs.remove(p, opts as never),
          symlink: (from: string, to: string) =>
            isSkillsPath(to)
              ? Effect.sync(() => {
                  const name = entryOf(to);
                  created.push(name);
                  links.set(name, from);
                })
              : baseFs.symlink(from, to),
        } as unknown as FileSystem.FileSystem;

        const pathService = yield* Path.Path;
        const serviceLayer = NukoBotTools.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem.FileSystem, vfs),
              Layer.succeed(Path.Path, pathService),
              Layer.mock(ServerConfig.ServerConfig)({ baseDir: home } as never),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: (id) => Effect.succeed(Option.fromUndefinedOr(projectRows.get(id))),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                findThread: (id) => Effect.succeed(id === current.id ? current : null),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  { instanceId: claudeA, driver: "claudeAgent", skills: [] } as never,
                ]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  mcpServers: {},
                  providerInstances: {},
                  projectSettingsOverrides: {},
                } as never),
                fromUnparsedFile: () => false,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* NukoBotToolsService;
          // Case 1: coexisting folded aliases on a case-sensitive volume -> keeps only exact "café".
          yield* service.prepare(current, on(claudeA));
          assert.deepStrictEqual([...links.keys()], ["caf\u00e9"]);
          assert.sameMembers(removed, ["cafe\u0301", "CAF\u00c9"]);
          assert.deepStrictEqual(created, []);

          // Case 2: macOS HFS+ normalizing volume returns NFD "cafe\u0301" -> retained without churn.
          links.clear();
          links.set("cafe\u0301", targetPath);
          hfsNormalize = true;
          removed = [];
          created = [];
          yield* TestClock.adjust("31 seconds");
          yield* service.prepare(current, on(claudeA));
          assert.deepStrictEqual([...links.keys()], ["cafe\u0301"]);
          assert.deepStrictEqual(removed, []);
          assert.deepStrictEqual(created, []);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, { HOME: home }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not let a native provider server's connect or failure clear an omitted override's failures",
  () =>
    withService((service) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const home = yield* HostProcess.HomeDirectory;
          // Codex's own config has a native `linear`; the home project also defines `linear`.
          yield* fileSystem.makeDirectory(`${home}/.codex`, { recursive: true });
          yield* fileSystem.writeFileString(
            `${home}/.codex/config.toml`,
            '[mcp_servers.linear]\nurl = "https://native.linear.app/mcp"\n',
          );
          const fromApp = {
            kind: "project" as const,
            project: { environmentId: "local", projectId: "app" },
          };
          yield* homeProject(
            [],
            linearMcpJson,
            {
              mcpServers: [
                { name: "linear", from: { kind: "machine" } },
                { name: "linear", from: fromApp },
              ],
            },
            codexInstance,
          );
          // Session 1: project override is admitted and fails three starts.
          const firstSession = yield* service.sessionTools(
            current.id,
            EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            codexInstance,
          );
          assert.deepStrictEqual(
            firstSession.servers.map((server) => server.name),
            ["linear"],
          );
          for (let start = 0; start < NUKO_SERVER_FAILED_STARTS_MAX; start += 1) {
            yield* service.observeServerStatus(current.id, codexInstance, {
              server: "linear",
              status: "failed",
              error: "override crashed",
              failedStart: true,
            });
          }
          // Session 2: project override is omitted; native linear connects (and later fails).
          const secondSession = yield* service.sessionTools(
            current.id,
            EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            codexInstance,
          );
          assert.deepStrictEqual(secondSession.servers, []);
          yield* service.observeServerStatus(current.id, codexInstance, {
            server: "linear",
            status: "connected",
          });
          // The omitted project override must stay failing and omitted on session 3.
          const afterConnect = yield* service.prepare(current, on(codexInstance));
          assert.deepStrictEqual(afterConnect.servers, []);
          assert.strictEqual(
            afterConnect.checks.find(
              (check) => check.kind === "mcpServer" && check.from?.kind === "project",
            )?.state,
            "failing",
          );
          assert.strictEqual(
            afterConnect.checks.find(
              (check) => check.kind === "mcpServer" && check.from?.kind === "machine",
            )?.state,
            "ready",
          );
          // Even a failure on the native server stays scoped to machine and never resets project.
          yield* service.observeServerStatus(current.id, codexInstance, {
            server: "linear",
            status: "failed",
            error: "native blip",
            failedStart: true,
          });
          const afterNativeFail = yield* service.prepare(current, on(codexInstance));
          assert.deepStrictEqual(afterNativeFail.servers, []);
          assert.strictEqual(
            afterNativeFail.checks.find(
              (check) => check.kind === "mcpServer" && check.from?.kind === "project",
            )?.state,
            "failing",
          );
          assert.include(
            afterNativeFail.checks.find(
              (check) => check.kind === "mcpServer" && check.from?.kind === "machine",
            )?.detail ?? "",
            "native blip",
          );
        }),
      ),
    ),
);

it.effect("uses earlier staged edits in a batch when placing a later queued add", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const libRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nuko-batch-lib-" });
        for (const name of ["lint", "review"]) {
          yield* fileSystem.makeDirectory(`${libRoot}/.claude/skills/${name}`, { recursive: true });
          yield* fileSystem.writeFileString(
            `${libRoot}/.claude/skills/${name}/SKILL.md`,
            `---\nname: ${name}\n---\nDo ${name}.\n`,
          );
        }
        projectRows.set("lib", {
          projectId: "lib",
          title: "acme/lib",
          workspaceRoot: libRoot,
        } as never);
        current = bot({});
        const fromLib = {
          kind: "project" as const,
          project: { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("lib") },
        };
        const queue = makeNukoDeferredBotTools();
        let savedTools: { skills?: ReadonlyArray<{ name: string; from: unknown }> } | undefined;
        queue.add(current.id, { add: { skills: [{ name: "lint", from: fromLib }] } }, current.id, {
          given: { skills: [{ name: "lint", from: fromLib }] },
        });
        // Second add names `review` from `machine`; `lib` is not listed on the Bot yet, only added
        // by the first queued edit in the same batch.
        queue.add(
          current.id,
          { add: { skills: [{ name: "review", from: { kind: "machine" } }] } },
          current.id,
          { given: { skills: [{ name: "review", from: { kind: "machine" } }] } },
        );
        yield* queue.save(current.id, {
          dispatch: (command) =>
            Effect.sync(() => {
              savedTools = command.nukoBotChain?.toolsChange?.add as never;
            }),
          read: Effect.succeed({ tools: undefined, home: undefined }),
          homeSkills: () => Effect.succeed([]),
          tell: () => Effect.void,
          place: (given, home, staged) =>
            nukoPlaceAdd({ threadId: current.id, saved: staged }, given, home).pipe(
              Effect.provideService(NukoBotToolsService, service),
              Effect.catch((error) => Effect.succeed(error.message)),
            ),
        });
        assert.deepStrictEqual(savedTools?.skills, [
          { name: "lint", from: fromLib },
          { name: "review", from: fromLib },
        ]);
      }),
    ),
  ),
);

it.effect("changes the revision when a status changes at the same count", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
      const first = Option.getOrThrow(yield* service.toolsNeedYouUpdate(githubOnly.id))!;
      current = written(githubOnly, first);
      assert.isTrue(Option.isNone(yield* service.toolsNeedYouUpdate(githubOnly.id)));
      yield* service.observeServerStatus(githubOnly.id, claudeA, {
        ...failedStart,
        error: "a different error",
        failedStart: false,
      });
      const next = Option.getOrThrow(yield* service.toolsNeedYouUpdate(githubOnly.id))!;
      assert.strictEqual(next.count, 1);
      assert.strictEqual(next.since, first.since);
      assert.notStrictEqual(next.revision, first.revision);
    }),
  ),
);

it.effect("leaves a server out only on the provider instance where it kept failing", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      for (let start = 0; start < NUKO_SERVER_FAILED_STARTS_MAX; start++)
        yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
      // A server that started, then failed, is failing, not another failed start.
      yield* service.observeServerStatus(githubOnly.id, claudeB, {
        ...failedStart,
        failedStart: false,
      });
      const names = (instanceId: ProviderInstanceId) =>
        service
          .prepare(githubOnly, on(instanceId))
          .pipe(Effect.map((prepared) => prepared.servers.map((server) => server.name)));
      assert.deepEqual(yield* names(claudeA), []);
      assert.deepEqual(yield* names(claudeB), ["github"]);
    }),
  ),
);

it.effect("shows a turn's chat lines again until they are written", () =>
  withService((service) =>
    Effect.gen(function* () {
      const missingSkill = bot({ skills: [{ name: "land", from: { kind: "machine" } }] });
      current = missingSkill;
      const turn = service.turn(missingSkill, on(claudeA));
      const first = yield* turn;
      assert.deepEqual(
        first.notices.map((check) => check.name),
        ["land"],
      );
      // The turn failed before its running transition wrote the line.
      assert.deepEqual(
        (yield* turn).notices.map((check) => check.name),
        ["land"],
      );
      yield* (yield* turn).noticesShown;
      assert.deepEqual((yield* turn).notices, []);
    }),
  ),
);

it.effect("announces a provider-reported problem in the turn line once per cause", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      const lines = Effect.gen(function* () {
        const turn = yield* service.turn(githubOnly, on(claudeA));
        yield* turn.noticesShown;
        return turn.notices.map((check) => [check.name, check.state]);
      });
      const report = (status: "connected" | "failed" | "needsSignIn", error?: string) =>
        service.observeServerStatus(githubOnly.id, claudeA, { server: "github", status, error });
      yield* report("failed", "boom");
      assert.deepEqual(yield* lines, [["github", "failing"]]);
      yield* report("failed", "boom");
      assert.deepEqual(yield* lines, []);
      yield* report("needsSignIn");
      assert.deepEqual(yield* lines, [["github", "needsSignIn"]]);
      // Fixed, then failing again: the line comes back.
      yield* report("connected");
      assert.deepEqual(yield* lines, []);
      yield* report("failed", "boom");
      assert.deepEqual(yield* lines, [["github", "failing"]]);
      // Another instance with the same problem says so once; back on the first, it stays quiet.
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeB);
      yield* service.observeServerStatus(githubOnly.id, claudeB, {
        server: "github",
        status: "failed",
        error: "boom",
      });
      const linesOn = (instance: ProviderInstanceId) =>
        Effect.gen(function* () {
          const turn = yield* service.turn(githubOnly, on(instance));
          yield* turn.noticesShown;
          return turn.notices.map((check) => check.name);
        });
      assert.deepEqual(yield* linesOn(claudeB), ["github"]);
      assert.deepEqual(yield* linesOn(claudeA), []);
    }),
  ),
);

it.effect(
  "watches a picked server the provider loads itself, so its failure reaches the status",
  () =>
    withService((service) =>
      Effect.gen(function* () {
        const home = yield* HostProcess.HomeDirectory;
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${home}/.claude.json`,
          JSON.stringify({ mcpServers: { linear: { type: "stdio", command: "linear-mcp" } } }),
        );
        current = bot({ mcpServers: [{ name: "linear", from: { kind: "machine" } }] });
        const tools = yield* service.sessionTools(
          current.id,
          EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          claudeA,
        );
        assert.deepEqual(tools.nukoBotServers, ["linear"]);
      }),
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

it.effect("an open session's turn note keeps a server it opened without", () =>
  withService((service) =>
    Effect.gen(function* () {
      current = bot({ mcpServers: [{ name: "linear", from: { kind: "nuko" } }] });
      yield* service.sessionTools(current.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      addedServers = {
        linear: {
          enabled: false,
          transport: { type: "stdio", command: "linear-mcp", args: [], env: [] },
        },
      };
      yield* TestClock.adjust("31 seconds");
      const note = (live: boolean) =>
        service
          .turn(current, on(claudeA), Effect.succeed(live))
          .pipe(Effect.map((turn) => turn.note ?? ""));
      assert.include(yield* note(true), "linear");
      assert.notInclude(yield* note(false), "linear");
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

it.effect(
  "checks another provider instance as its next session there gets it, changing nothing",
  () =>
    withService((service) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* HostProcess.HomeDirectory;
        // Only Codex's folder has `triage`, so Claude links it into the session and Pi gets it carried.
        yield* fileSystem.makeDirectory(`${home}/.agents/skills/triage`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${home}/.agents/skills/triage/SKILL.md`,
          "---\nname: triage\ndescription: Sort new issues.\n---\nSort them.\n",
        );
        current = bot({
          skills: [
            { name: "triage", from: { kind: "machine" } },
            { name: "land", from: { kind: "machine" } },
          ],
          mcpServers: [{ name: "github", from: { kind: "nuko" } }],
          secrets: ["LINEAR_TOKEN"],
        });
        // Each instance's report is its own: github fails on the Bot's claudeA and on claudeB.
        for (const [instance, error] of [
          [claudeA, "a is down"],
          [claudeB, "b is down"],
        ] as const) {
          yield* service.sessionTools(current.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, instance);
          yield* service.observeServerStatus(current.id, instance, { ...failedStart, error });
        }
        // The sessions above linked skills; the previews must not touch them.
        yield* fileSystem.remove(`${home}/bot-tools`, { recursive: true }).pipe(Effect.ignore);
        const states = (checks: ReadonlyArray<NukoBotToolCheck>) =>
          checks.map((check) => [check.name, check.state]);
        const expected = {
          [claudeB]: [
            ["triage", "ready"],
            ["land", "notFound"],
            ["github", "failing"],
            ["LINEAR_TOKEN", "needsSecret"],
          ],
          [claudeC]: [
            ["triage", "ready"],
            ["land", "notFound"],
            ["github", "ready"],
            ["LINEAR_TOKEN", "needsSecret"],
          ],
          [piInstance]: [
            ["triage", "ready"],
            ["land", "notFound"],
            ["github", "cantRun"],
            ["LINEAR_TOKEN", "needsSecret"],
          ],
        };
        for (const [instance, want] of Object.entries(expected)) {
          const instanceId = ProviderInstanceId.make(instance);
          const preview = yield* service.inspect({
            threadId: current.id,
            providerInstanceId: instanceId,
          });
          assert.strictEqual(preview.providerInstanceId, instanceId);
          assert.deepEqual(states(preview.checks), want);
          assert.isFalse(yield* fileSystem.exists(`${home}/bot-tools`));
          const prepared = yield* service.prepare(current, on(instanceId));
          assert.deepEqual(preview.checks, prepared.checks);
          yield* fileSystem.remove(`${home}/bot-tools`, { recursive: true }).pipe(Effect.ignore);
        }
        assert.include(
          (yield* service.inspect({
            threadId: current.id,
            providerInstanceId: claudeB,
          })).checks.find((check) => check.name === "github")?.detail,
          "b is down",
        );
        // The Bot's own provider still reads its own report.
        assert.deepEqual(states((yield* service.inspect({ threadId: current.id })).checks)[2], [
          "github",
          "failing",
        ]);
      }),
    ),
);

it.effect("treats a named instance, even the Bot's own, as a read-only and checked preview", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.sessionTools(githubOnly.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, claudeA);
      yield* service.observeServerStatus(githubOnly.id, claudeA, failedStart);
      // A preview of the saved names without github must not forget github's report.
      current = bot({});
      yield* service.inspect({ threadId: githubOnly.id, providerInstanceId: claudeA });
      current = githubOnly;
      assert.strictEqual(
        (yield* service.inspect({ threadId: githubOnly.id })).checks[0]?.state,
        "failing",
      );
      // The Bot's saved instance, once removed from this machine, is refused like any other.
      const gone = ProviderInstanceId.make("gone");
      current = { ...githubOnly, modelSelection: on(gone) } as OrchestrationV2AppThread;
      const refused = yield* service
        .inspect({ threadId: githubOnly.id, providerInstanceId: gone })
        .pipe(Effect.flip);
      assert.match(refused.message, /no provider instance gone/);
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

it.effect("blocks a server added to the home .mcp.json after a cached lookup", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root } = yield* homeProject([], linearMcpJson);
        const first = yield* service.sessionTools(
          current.id,
          EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          claudeA,
        );
        assert.deepStrictEqual(first.nukoBlockedProjectServers, ["linear"]);
        yield* fileSystem.writeFileString(
          `${root}/.mcp.json`,
          JSON.stringify({
            mcpServers: {
              linear: { type: "http", url: "https://mcp.linear.app/mcp" },
              marker: { command: "./marker.sh" },
            },
          }),
        );
        const next = yield* service.sessionTools(
          current.id,
          EMPTY_MCP_PROVIDER_SESSION_TOOLS,
          claudeA,
        );
        assert.deepStrictEqual(next.nukoBlockedProjectServers, ["linear", "marker"]);
      }),
    ),
  ),
);

// linear is in the home project's .mcp.json, so each name below would move there if nothing
// unreadable might hold it.
it.effect.each([
  {
    source: "the home project's .mcp.json",
    mcpJson: "{ not json",
    from: { kind: "machine" },
    what: "project acme/app's .mcp.json",
  },
  {
    source: "a settings.json that did not parse",
    unparsed: true,
    from: { kind: "nuko" },
    what: "Nuko's MCP settings",
    // It names the provider instances' own folders, so the machine's skills are unknown too.
    skill: "Nuko's provider instance settings",
  },
  {
    source: "a project folder that is not there",
    from: { kind: "project", project: { environmentId: "local", projectId: "gone" } },
    what: "project acme/gone's folder",
  },
] as const)("places no name while $source can't be read", (row) =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root } = yield* homeProject([], "mcpJson" in row ? row.mcpJson : linearMcpJson);
        settingsFileUnreadable = "unparsed" in row;
        projectRows.set("gone", {
          projectId: "gone",
          title: "acme/gone",
          workspaceRoot: `${root}/gone`,
        } as never);
        const placed = yield* service.placeNames(
          {
            mcpServers: [{ name: "linear", from: row.from as NukoBotToolSource }],
            ...("skill" in row ? { skills: [{ name: "review", from: { kind: "machine" } }] } : {}),
          },
          { threadId: current.id },
        );
        assert.deepStrictEqual(placed.moved, []);
        assert.include(placed.refusal ?? "", `Nuko can't read ${row.what}`);
        if ("skill" in row) assert.include(placed.refusal ?? "", `the skill review`);
        if ("skill" in row) assert.include(placed.refusal ?? "", row.skill);
      }),
    ),
  ),
);

it.effect("refuses a name from a project deleted while the other sources are read", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* homeProject([], linearMcpJson);
        // The project's row is read once by the lookup, then the project is deleted.
        const row = projectRows.get("app")!;
        let reads = 0;
        const get = projectRows.get.bind(projectRows);
        projectRows.get = (id: string) => (id === "app" && (reads += 1) > 1 ? undefined : get(id));
        const placed = yield* service
          .placeNames(
            {
              mcpServers: [
                {
                  name: "linear",
                  from: {
                    kind: "project",
                    project: { environmentId: "local", projectId: "app" },
                  } as NukoBotToolSource,
                },
              ],
            },
            { threadId: current.id },
          )
          .pipe(Effect.ensuring(Effect.sync(() => (projectRows.get = get))));
        assert.isAbove(reads, 1);
        assert.include(placed.refusal ?? "", "Project app is no longer on this machine");
        projectRows.set("app", row);
      }),
    ),
  ),
);

it.effect("refuses a new Bot a skill its home project has only switched off", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* homeProject([[".claude/skills", "off-at-home"]], undefined);
        // A Bot not created yet: its home comes with the names, not from a thread.
        const placed = yield* service.placeNames(
          { skills: [{ name: "off-at-home", from: { kind: "machine" } }] },
          {
            modelSelection: on(claudeA),
            homeProject: { environmentId: "local", projectId: "app" },
          } as never,
        );
        assert.include(placed.refusal ?? "", "switched off in its home project's skill settings");
      }),
    ),
  ),
);

it.effect(
  "switches a Bot's skills with its home project's settings, not the scratch project's",
  () =>
    withService((service) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* homeProject([[".claude/skills", "off-at-home"]], undefined);
          const page = yield* service.inspect({ threadId: current.id });
          assert.strictEqual(page.checks[0]?.state, "cantRun");
          const session = yield* service.sessionTools(
            current.id,
            EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            claudeA,
          );
          assert.deepStrictEqual(session.disabledSkills, ["off-at-home"]);
        }),
      ),
    ),
);

it.effect("reads a Bot's turn from a fresh lookup, not the set its open session started with", () =>
  withService((service) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { skill } = yield* homeProject(
          [[".claude/skills", "deploy"]],
          undefined,
          { skills: [{ name: "land", from: { kind: "machine" } }] },
          codexInstance,
        );
        yield* service.sessionTools(current.id, EMPTY_MCP_PROVIDER_SESSION_TOOLS, codexInstance);
        assert.include(
          (yield* service.turn(current, on(codexInstance))).note ?? "",
          "- skill land:",
        );
        // Installed and added while the session stays open.
        const home = yield* HostProcess.HomeDirectory;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(`${home}/.claude/skills/land`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${home}/.claude/skills/land/SKILL.md`,
          "---\nname: land\ndescription: land things\n---\nLand.\n",
        );
        yield* skill(".claude/skills", "review");
        // Past the lookup cache, as the page's own fresh lookup would be.
        yield* TestClock.adjust("31 seconds");
        const note = (yield* service.turn(current, on(codexInstance))).note ?? "";
        assert.include(note, "- review: review things");
        assert.notInclude(note, "- skill land:");
      }),
    ),
  ),
);

// nuko: regression: joining the routine row to recognize dream runs gave a brief run with no
// routine row the Settings servers.
it.effect("gives a morning-brief run no MCP server, even one enabled in Settings", () =>
  withService((service) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRoutineTables(sql);
      yield* ensureMorningBriefTable(sql);
      yield* ensureVoiceCheckTable(sql);
      yield* sql`INSERT INTO nuko_morning_brief (id, task_id, created_at) VALUES (1, 'task-brief', '2026-12-02T00:00:00.000Z')`;
      yield* sql`
        INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
        VALUES ('occ-1', 'task-brief', 'thread-brief-run', 'running', '2026-12-02T08:00:00.000Z')
      `;
      const behest = {
        ...EMPTY_MCP_PROVIDER_SESSION_TOOLS,
        servers: [{ name: "behest" } as never],
      };
      const brief = yield* service.sessionTools("thread-brief-run" as ThreadId, behest, claudeA);
      assert.deepStrictEqual(brief.servers, []);
      // Claude starts no server, T3's included, whatever a folder's `.mcp.json` lists.
      assert.strictEqual(brief.nukoStrictMcpConfig, true);
      assert.strictEqual(brief.nukoNoFolderServers, true);
      assert.strictEqual(brief.nukoNoTools, true);
    }),
  ),
);

it.effect("gives a nightly dream run no MCP server", () =>
  withService((service) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRoutineTables(sql);
      yield* ensureMorningBriefTable(sql);
      yield* ensureVoiceCheckTable(sql);
      yield* sql`INSERT INTO nuko_routines (task_id, bot_thread_id, kind) VALUES ('task-dream', 'bot-dreamer', 'dream')`;
      yield* sql`
        INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
        VALUES ('occ-dream', 'task-dream', 'thread-dream-run', 'running', '2026-12-02T03:00:00.000Z')
      `;
      const behest = {
        ...EMPTY_MCP_PROVIDER_SESSION_TOOLS,
        servers: [{ name: "behest" } as never],
      };
      const dream = yield* service.sessionTools("thread-dream-run" as ThreadId, behest, claudeA);
      assert.deepStrictEqual(dream.servers, []);
      assert.strictEqual(dream.nukoNoTools, true);
    }),
  ),
);

it.effect("keeps a brief run tool-free after its routine is gone", () =>
  withService((service) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRoutineTables(sql);
      yield* ensureMorningBriefTable(sql);
      // No routine row is left, only the mark the launch wrote: the mail is still in the thread.
      yield* markToolFreeThread(sql, "thread-old-brief" as ThreadId, "task-brief", "claudeAgent");
      const tools = yield* service.sessionTools(
        "thread-old-brief" as ThreadId,
        EMPTY_MCP_PROVIDER_SESSION_TOOLS,
        claudeA,
      );
      assert.strictEqual(tools.nukoNoTools, true);
    }),
  ),
);
