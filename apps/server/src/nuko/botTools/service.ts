import {
  type McpServerName,
  type ModelSelection,
  type NukoBotToolCheck,
  type NukoBotTools,
  type NukoBotToolsInspection,
  NukoBotChatError,
  nukoBotToolsEmpty,
  nukoIsBot,
  type OrchestrationV2AppThread,
  type ProjectId,
  type ServerSettings as ServerSettingsShape,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { environmentReferenceNames } from "../../mcp/mcpEnvironmentReferences.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import { readLoginShellVariables } from "../../os-jank.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  hasOnePasswordAccess,
  OnePasswordReadError,
  readOnePasswordField,
} from "../linkedCommandOp.ts";
import { nukoLoginPath } from "../loginPath.ts";
import {
  NUKO_CONFIG_PROVIDERS,
  nukoProjectInventory,
  nukoProviderConfigServers,
  nukoProviderSkillRoots,
  nukoReadSkillFolder,
  nukoSkillFolders,
} from "./inventory.ts";
import { NUKO_NO_BOT_TOOLS, NukoBotToolsService, type NukoPreparedBotTools } from "./tag.ts";
import {
  nukoBotToolChoices,
  nukoMergeBotSessionTools,
  nukoProjectKey,
  type NukoOtherServer,
  nukoPlainFieldReferences,
  type NukoProjectInventory,
  type NukoResolvedBotTools,
  nukoResolveBotTools,
  type NukoToolInventory,
} from "./resolve.ts";

/** secrets-env keeps one item per secret, titled with its name, in this vault. */
const SECRETS_VAULT = "Agent Secrets";
/** Session start, the MCP prepare and the turn check all ask within moments of each other. */
const CACHE_MS = 30_000;
const FAILURE_CACHE_MS = 5_000;

const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const readSecret = (name: string, environment: NodeJS.ProcessEnv) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (!hasOnePasswordAccess(environment))
        throw new OnePasswordReadError(
          "This machine's Nuko has no 1Password access, so it can't read the Bot's secrets.",
        );
      try {
        return await readOnePasswordField(
          name,
          `op://${SECRETS_VAULT}/${name}/credential`,
          environment,
          signal,
        );
      } catch {
        return await readOnePasswordField(
          name,
          `op://${SECRETS_VAULT}/${name}/password`,
          environment,
          signal,
        );
      }
    },
    // The CLI's own error text can hold credential material, so only Nuko's words go out.
    catch: (cause) =>
      cause instanceof OnePasswordReadError && cause.message.startsWith("This machine")
        ? cause.message
        : `Not found in the 1Password vault ${SECRETS_VAULT} on this machine.`,
  }).pipe(
    Effect.map((value) => ({ value }) as const),
    Effect.catch((error) => Effect.succeed({ error } as const)),
  );

const PROVIDER_LABELS: Record<string, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

const LOOKUP_FAILED = "Nuko could not look it up on this machine for this session.";

/** Each of a Bot's names as missing, for a turn whose lookup failed. */
const lookupFailedChecks = (tools: NukoBotTools | undefined): ReadonlyArray<NukoBotToolCheck> => [
  ...(tools?.skills ?? []).map((ref) => ({
    kind: "skill" as const,
    name: ref.name,
    from: ref.from,
    status: "missing" as const,
    detail: LOOKUP_FAILED,
  })),
  ...(tools?.mcpServers ?? []).map((ref) => ({
    kind: "mcpServer" as const,
    name: ref.name,
    from: ref.from,
    status: "missing" as const,
    detail: LOOKUP_FAILED,
  })),
  ...(tools?.secrets ?? []).map((name) => ({
    kind: "secret" as const,
    name,
    status: "missing" as const,
    detail: LOOKUP_FAILED,
  })),
];

type InstanceConfig =
  ServerSettingsShape["providerInstances"][keyof ServerSettingsShape["providerInstances"]];

/**
 * The environment the Bot's provider instance reads its own config with: an instance can have its
 * own Claude config folder or Codex home, set in its settings or its environment variables.
 */
function instanceEnvironment(
  environment: NodeJS.ProcessEnv,
  osHome: string,
  driver: string | null,
  instance: InstanceConfig | undefined,
): NodeJS.ProcessEnv {
  const out = { ...environment };
  for (const variable of instance?.environment ?? []) {
    if (
      ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].includes(variable.name) &&
      typeof variable.value === "string" &&
      variable.value.trim() !== ""
    )
      out[variable.name] = expandHomePath(variable.value.trim(), osHome);
  }
  const config = instance?.config;
  const homePath =
    config !== null && typeof config === "object" && "homePath" in config
      ? (config as { homePath?: unknown }).homePath
      : undefined;
  if (typeof homePath === "string" && homePath.trim() !== "") {
    const resolved = expandHomePath(homePath.trim(), osHome);
    if (driver === "claudeAgent") out.CLAUDE_CONFIG_DIR = resolved;
    if (driver === "codex") out.CODEX_HOME = resolved;
  }
  return out;
}

export const layer = Layer.effect(
  NukoBotToolsService,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    // Optional so test servers built without them still start every thread.
    const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const environmentService = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const cache = new Map<string, { key: string; at: number; value: NukoPreparedBotTools }>();
    // What each Bot's session opened with: a live session keeps its tools, so its turns say so.
    const opened = new Map<string, NukoPreparedBotTools>();
    // Session start, its MCP prepare and the turn check can resolve the same Bot at once.
    const linking = yield* Semaphore.make(1);

    const environmentId = Option.isSome(environmentService)
      ? environmentService.value.getEnvironmentId
      : Effect.succeed("local");

    const providerOf = Effect.fn("Nuko.botToolsProvider")(function* (
      modelSelection: ModelSelection,
    ) {
      if (Option.isNone(providerRegistry)) return undefined;
      const providers = yield* providerRegistry.value.getProviders;
      return providers.find((provider) => provider.instanceId === modelSelection.instanceId);
    });

    /** Every project the names point at here, plus, for picking, the Bot's own projects. */
    const inventoryFor = Effect.fn("Nuko.botToolsInventory")(function* (
      thread: OrchestrationV2AppThread,
      modelSelection: ModelSelection,
      tools: NukoBotTools,
      withChoices: boolean,
    ) {
      const here = yield* environmentId;
      const provider = yield* providerOf(modelSelection);
      const driver = provider?.driver ?? null;
      const settings = Option.isSome(settingsService)
        ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const botConfig = nukoIsBot(thread, true) ? thread.botConfig : undefined;
      const wanted = new Map<string, { environmentId: string; projectId: string }>();
      const want = (project: { environmentId: string; projectId: string }) =>
        wanted.set(nukoProjectKey(project), project);
      for (const ref of [...(tools.skills ?? []), ...(tools.mcpServers ?? [])])
        if (ref.from.kind === "project") want(ref.from.project);
      if (withChoices) {
        for (const project of botConfig?.projects ?? []) want(project);
        if (botConfig?.homeProject !== undefined) want(botConfig.homeProject);
      }
      const inventories = new Map<string, NukoProjectInventory | null>();
      for (const [key, project] of wanted) {
        if (project.environmentId !== here) continue;
        const row = yield* projects
          .get(project.projectId as ProjectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        inventories.set(
          key,
          Option.isNone(row)
            ? null
            : yield* nukoProjectInventory(row.value, settings).pipe(Effect.provideContext(context)),
        );
      }
      const environment = { ...(yield* HostProcess.Environment) };
      // Providers resolve `~` against the OS home, set or not in the environment.
      const osHome = yield* HostProcess.HomeDirectory;
      const providerEnvironment = instanceEnvironment(
        { ...environment, HOME: environment.HOME ?? osHome },
        osHome,
        driver,
        settings?.providerInstances?.[modelSelection.instanceId],
      );
      const secrets = new Map<string, { value: string } | { error: string }>();
      if ((tools.secrets ?? []).length > 0) {
        const secretEnvironment = { ...environment, PATH: yield* nukoLoginPath() };
        for (const name of tools.secrets ?? [])
          secrets.set(name, yield* readSecret(name, secretEnvironment));
      }
      const native = {
        // Cursor's docs cover its app, not the SDK sessions Nuko starts: only what its own scan
        // reports counts as loaded there, and Nuko carries the rest.
        skills:
          driver === "cursor"
            ? []
            : yield* nukoSkillFolders(
                nukoProviderSkillRoots(driver, providerEnvironment, path.join),
                driver === "opencode",
              ).pipe(Effect.provideContext(context)),
        servers: yield* nukoProviderConfigServers(driver, providerEnvironment).pipe(
          Effect.provideContext(context),
        ),
      };
      // Every provider's config and skill folders here, for each instance configured, so a name
      // picked "from this machine" still resolves after the Bot moves to another provider.
      const others: Array<{
        readonly label: string;
        readonly env: NodeJS.ProcessEnv;
        readonly driver: string;
        readonly variables: Readonly<Record<string, string>>;
      }> = [];
      const baseEnvironment = { ...environment, HOME: environment.HOME ?? osHome };
      for (const otherDriver of [...NUKO_CONFIG_PROVIDERS, "opencode"]) {
        const configured = Object.values(settings?.providerInstances ?? {}).filter(
          (instance) => instance?.driver === otherDriver,
        );
        // Configured instances first: one that reads the default file brings its own variables.
        for (const instance of [...configured, undefined])
          others.push({
            label: PROVIDER_LABELS[otherDriver] ?? otherDriver,
            driver: otherDriver,
            env: instanceEnvironment(baseEnvironment, osHome, otherDriver, instance),
            variables: Object.fromEntries(
              (instance?.environment ?? []).flatMap((variable) =>
                typeof variable.value === "string" ? [[variable.name, variable.value]] : [],
              ),
            ),
          });
      }
      const otherMachineServers = new Map<string, NukoOtherServer>();
      const otherMachineSkills: Array<NukoToolInventory["otherMachineSkills"][number]> = [];
      const nativeSkill = (name: string) =>
        // A skill the provider reports switched off must not hide another provider's copy.
        [...(provider?.skills ?? []).filter((skill) => skill.enabled), ...native.skills].some(
          (skill) => skill.name.toLowerCase() === name.toLowerCase(),
        );
      const carriable = (transport: NukoOtherServer["transport"]) =>
        !("unsupported" in transport) && nukoPlainFieldReferences(transport).length === 0;
      for (const other of others) {
        for (const [name, transport] of yield* nukoProviderConfigServers(
          other.driver,
          other.env,
        ).pipe(Effect.provideContext(context))) {
          const known = otherMachineServers.get(name);
          // A usable definition wins over an earlier one Nuko can't carry.
          if (
            !native.servers.has(name) &&
            (known === undefined || (!carriable(known.transport) && carriable(transport)))
          )
            otherMachineServers.set(name, {
              provider: other.label,
              transport,
              environment: other.variables,
            });
        }
        for (const skill of yield* nukoSkillFolders(
          nukoProviderSkillRoots(other.driver, other.env, path.join),
          other.driver === "cursor" || other.driver === "opencode",
        ).pipe(Effect.provideContext(context)))
          if (
            !nativeSkill(skill.name) &&
            !otherMachineSkills.some(
              (listed) => listed.name.toLowerCase() === skill.name.toLowerCase(),
            )
          )
            otherMachineSkills.push({ ...skill, provider: other.label });
      }
      // A `${NAME}` in a Nuko server or one carried from another provider's config falls back
      // to the login shell, as T3 reads it for every session.
      const shellNames = environmentReferenceNames(
        (tools.mcpServers ?? []).flatMap((ref) => {
          const carried =
            ref.from.kind === "machine" && !native.servers.has(ref.name)
              ? otherMachineServers.get(ref.name)?.transport
              : undefined;
          const transport =
            ref.from.kind === "nuko"
              ? settings?.mcpServers[ref.name]?.transport
              : carried !== undefined && !("unsupported" in carried)
                ? carried
                : undefined;
          return transport === undefined ? [] : [{ name: ref.name as McpServerName, transport }];
        }),
      ).filter((name) => environment[name] === undefined && !secrets.has(name));
      const shell: Partial<Record<string, string>> =
        shellNames.length === 0 || Option.isNone(spawner)
          ? {}
          : yield* readLoginShellVariables(shellNames).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
              Effect.orElseSucceed(() => ({})),
            );
      const home = botConfig?.homeProject;
      const homeInventory = home === undefined ? undefined : inventories.get(nukoProjectKey(home));
      // OpenCode 1.x adds no servers to a server it didn't start; 2.x does.
      const instanceConfig = settings?.providerInstances?.[modelSelection.instanceId]?.config;
      const serverUrl =
        instanceConfig !== null &&
        typeof instanceConfig === "object" &&
        "serverUrl" in instanceConfig
          ? (instanceConfig as { serverUrl?: unknown }).serverUrl
          : undefined;
      return {
        environmentId: here,
        driver,
        ...(driver === "opencode" &&
        typeof serverUrl === "string" &&
        serverUrl.trim() !== "" &&
        provider?.version?.startsWith("1.") === true
          ? { externalServer: true }
          : {}),
        homeProjectId:
          home !== undefined && home.environmentId === here && homeInventory != null
            ? home.projectId
            : undefined,
        machineSkills: [
          ...(provider?.skills ?? []).filter((skill) => skill.enabled),
          ...native.skills,
        ].filter(
          (skill, index, all) =>
            all.findIndex((other) => other.name.toLowerCase() === skill.name.toLowerCase()) ===
            index,
        ),
        otherMachineSkills,
        machineServers: [...native.servers.keys()].toSorted(),
        otherMachineServers,
        nukoServers: settings?.mcpServers ?? {},
        projects: inventories,
        secrets,
        environment: (name: string) => environment[name] ?? shell[name],
      } satisfies NukoToolInventory;
    });

    /** Keeps the Bot's generated skills folder holding exactly the links it needs. */
    const linkSkillsUnlocked = Effect.fn("Nuko.linkBotSkills")(function* (
      threadId: ThreadId,
      links: NukoResolvedBotTools["skillLinks"],
    ) {
      const root = path.join(
        config.baseDir,
        "bot-tools",
        `thread-${Buffer.from(threadId, "utf8").toString("base64url")}`,
      );
      const skillsDir = path.join(root, ".claude", "skills");
      if (links.length === 0) {
        yield* fileSystem.remove(root, { recursive: true }).pipe(Effect.ignore);
        return undefined;
      }
      yield* fileSystem.makeDirectory(skillsDir, { recursive: true });
      const existing = yield* fileSystem.readDirectory(skillsDir);
      for (const name of existing) {
        const target = yield* fileSystem
          .readLink(path.join(skillsDir, name))
          .pipe(Effect.orElseSucceed(() => undefined));
        const wanted = links.find((link) => link.folder === name);
        if (wanted === undefined || wanted.target !== target)
          yield* fileSystem.remove(path.join(skillsDir, name), { recursive: true });
      }
      for (const link of links) {
        const at = path.join(skillsDir, link.folder);
        const present = yield* fileSystem.exists(at);
        if (!present) yield* fileSystem.symlink(link.target, at);
      }
      return root;
    });
    const linkSkills = (threadId: ThreadId, links: NukoResolvedBotTools["skillLinks"]) =>
      linking.withPermits(1)(linkSkillsUnlocked(threadId, links));

    const prepare: NukoBotToolsService["Service"]["prepare"] = Effect.fn("Nuko.prepareBotTools")(
      function* (thread, modelSelection) {
        if (!nukoIsBot(thread, true)) return NUKO_NO_BOT_TOOLS;
        const tools = thread.botConfig.tools;
        if (tools === undefined || nukoBotToolsEmpty(tools)) {
          // A Bot whose names were all removed drops its old links.
          if (cache.delete(thread.id)) yield* linkSkills(thread.id, []).pipe(Effect.ignore);
          return NUKO_NO_BOT_TOOLS;
        }
        const key = encodeKey({
          tools,
          instanceId: modelSelection.instanceId,
          home: thread.botConfig.homeProject ?? null,
        });
        const now = yield* Clock.currentTimeMillis;
        const cached = cache.get(thread.id);
        if (cached !== undefined && cached.key === key && now - cached.at < CACHE_MS)
          return cached.value;
        const inventory = yield* inventoryFor(thread, modelSelection, tools, false);
        const resolved = nukoResolveBotTools(tools, inventory);
        const linked = yield* linkSkills(thread.id, resolved.skillLinks).pipe(Effect.result);
        // Timed after the lookup, which can be slow, so the entry lasts its full window.
        const done = yield* Clock.currentTimeMillis;
        if (linked._tag === "Failure") {
          yield* Effect.logWarning("Could not link a Bot's skills.", {
            threadId: thread.id,
            cause: linked.failure,
          });
          const unlinked = resolved.skillLinks;
          const failedLink =
            "Nuko could not link it on this machine, so this session starts without it. If it repeats, check the server log.";
          const checks = resolved.checks.map((check) =>
            check.kind === "skill" &&
            check.status === "ready" &&
            unlinked.some((link) => link.name === check.name && link.from === check.from)
              ? { ...check, status: "missing" as const, detail: failedLink }
              : check,
          );
          const refused = {
            ...resolved,
            checks,
            skillsRoot: undefined,
            refusal:
              resolved.refusal ??
              "Nuko could not link this Bot's project skills on this machine, so this session starts without them. If it repeats, check the server log.",
          };
          // Kept briefly, so one turn's policy and its admission check see the same answer.
          cache.set(thread.id, { key, at: done - CACHE_MS + FAILURE_CACHE_MS, value: refused });
          return refused;
        }
        const value = { ...resolved, skillsRoot: linked.success };
        cache.set(thread.id, { key, at: done, value });
        return value;
      },
      (effect, thread) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not look up a Bot's skills and tools.", {
              threadId: thread.id,
              cause,
            }).pipe(
              Effect.as({
                ...NUKO_NO_BOT_TOOLS,
                // Every name the Bot has, so its turn can say which are missing.
                checks: nukoIsBot(thread, true) ? lookupFailedChecks(thread.botConfig.tools) : [],
                refusal:
                  "Nuko could not look up this Bot's own skills and tools on this machine, so this session starts without them. If it repeats, check the server log.",
              }),
            ),
          ),
        ),
    );

    const sessionTools: NukoBotToolsService["Service"]["sessionTools"] = Effect.fn(
      "Nuko.botSessionTools",
    )(
      function* (threadId, base, providerInstanceId) {
        const thread = yield* projections.findThread(threadId);
        if (thread === null || !nukoIsBot(thread, true)) return base;
        // The session's own provider, which a run can set apart from the thread's default.
        const modelSelection =
          providerInstanceId === undefined
            ? thread.modelSelection
            : ({ ...thread.modelSelection, instanceId: providerInstanceId } as ModelSelection);
        const prepared = yield* prepare(thread, modelSelection);
        opened.set(threadId, prepared);
        if (prepared.checks.length === 0) return base;
        const merged = nukoMergeBotSessionTools(base, prepared);
        return agentTools(merged.servers, merged.disabledSkills);
      },
      (effect, _threadId, base) => effect.pipe(Effect.orElseSucceed(() => base)),
    );

    const loadSkill: NukoBotToolsService["Service"]["loadSkill"] = Effect.fn("Nuko.loadBotSkill")(
      function* (threadId, name, providerInstanceId) {
        const unreadable = () => new NukoBotChatError({ message: "Could not read the Bot." });
        const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
        if (thread === null || !nukoIsBot(thread, true))
          return yield* new NukoBotChatError({ message: `Thread ${threadId} is not a Bot.` });
        // The calling session's provider, which its turn listed the skills for.
        const prepared = yield* prepare(
          thread,
          providerInstanceId === undefined
            ? thread.modelSelection
            : ({ ...thread.modelSelection, instanceId: providerInstanceId } as ModelSelection),
        );
        const skill = prepared.carriedSkills.find(
          (carried) => carried.name.toLowerCase() === name.trim().toLowerCase(),
        );
        if (skill === undefined)
          return yield* new NukoBotChatError({
            message: `Nuko carries no skill named ${name} for you here. Skills your provider loads itself work as usual.`,
          });
        const read = yield* nukoReadSkillFolder(skill.path).pipe(
          Effect.provideContext(context),
          Effect.mapError(
            () => new NukoBotChatError({ message: `Could not read ${skill.name}'s SKILL.md.` }),
          ),
        );
        return { name: skill.name, ...read };
      },
    );

    const inspect: NukoBotToolsService["Service"]["inspect"] = Effect.fn("Nuko.inspectBotTools")(
      function* (input, draft) {
        const thread = yield* projections
          .findThread(input.threadId)
          .pipe(
            Effect.mapError(() => new NukoBotChatError({ message: "Could not read the Bot." })),
          );
        if (thread === null || !nukoIsBot(thread, true))
          return yield* new NukoBotChatError({ message: `Thread ${input.threadId} is not a Bot.` });
        const tools = draft ?? thread.botConfig.tools ?? {};
        const inventory = yield* inventoryFor(thread, thread.modelSelection, tools, true);
        const resolved = nukoResolveBotTools(tools, inventory);
        return {
          environmentId: inventory.environmentId as NukoBotToolsInspection["environmentId"],
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          driver: inventory.driver,
          checks: resolved.checks,
          refusal: resolved.refusal,
          choices: nukoBotToolChoices(inventory),
        } satisfies NukoBotToolsInspection;
      },
    );

    const openedWith: NukoBotToolsService["Service"]["openedWith"] = (threadId) =>
      Effect.sync(() => opened.get(threadId));

    return NukoBotToolsService.of({ prepare, sessionTools, openedWith, loadSkill, inspect });
  }),
);
