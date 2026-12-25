import type { McpServerName } from "@t3tools/contracts/agentTools";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { NukoBotChatError } from "@t3tools/contracts/nuko/botChat";
import type { NukoBotProject } from "@t3tools/contracts/nuko/botProjects";
import {
  NukoBotSecretName,
  type NukoBotToolCheck,
  type NukoBotTools,
  type NukoBotToolSource,
  type NukoBotToolsInspection,
  nukoBotToolsEmpty,
} from "@t3tools/contracts/nuko/botTools";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ReadOutcome from "../readOutcome.ts";
import { environmentReferenceNames } from "../../mcp/mcpEnvironmentReferences.ts";
import { agentTools, resolveAgentTools } from "../../mcp/resolveAgentTools.ts";
import { readLoginShellVariables } from "../../os-jank.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  hasOnePasswordAccess,
  nukoSecretsVault,
  isLongEnough,
  isUsableValue,
  OnePasswordReadError,
  type OnePasswordWriteFailure,
  OnePasswordWriteError,
  readOnePasswordField,
  writeOnePasswordItem,
} from "../linkedCommandOp.ts";
import { nukoLoginPath } from "../loginPath.ts";
import { isToolFreeThread } from "../promises/toolFree.ts";
import { isMorningBriefRun, routineRunOwner } from "../routines/routineStore.ts";
import {
  ensureWorkerToolsTable,
  forgetWorkerTools,
  listWorkerTools,
  nukoGrantedTools,
  nukoHandedTools,
  nukoHandRefusal,
  readWorkerTools,
  saveWorkerTools,
} from "./workerTools.ts";
import {
  nukoOtherMachineServerNames,
  nukoMachineSkillInventory,
  nukoMcpJsonServerNames,
  nukoProjectInventory,
  nukoProviderConfigFile,
  nukoProviderConfigServers,
  nukoReadSkillFolder,
} from "./inventory.ts";
import { isSlashCommandMessage } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import { isServerPreCompactionFlushMessage } from "../botCompaction.ts";
import { nukoContextGenerationKey, nukoReadContextGeneration } from "../sessionContextKey.ts";
import { NUKO_NO_BOT_TOOLS, NukoBotToolsService, type NukoPreparedBotTools } from "./tag.ts";
import {
  nukoApplyServerReports,
  nukoBotToolChoices,
  nukoCarriedSkillsNote,
  nukoMergeBotSessionTools,
  nukoProjectKey,
  type NukoOtherServer,
  nukoPlainFieldReferences,
  type NukoProjectInventory,
  type NukoResolvedBotTools,
  nukoResolveBotTools,
  type NukoServerReport,
  type NukoToolInventory,
  type NukoUnreadableSource,
  nukoErrorExcerpt,
  nukoHomeServerOffers,
  nukoNeedsYou,
  nukoNewToolNotices,
  nukoPlaceBotTools,
  nukoProjectServerChoices,
  nukoServerReportKey,
  nukoSkillLinkFolderKey,
  nukoUnavailableToolsNote,
} from "./resolve.ts";

/** secrets-env keeps one item per secret, titled with its name, in this vault. */
const SECRETS_VAULT = nukoSecretsVault(process.env);
/** Session start, the MCP prepare and the turn check all ask within moments of each other. */
const CACHE_MS = 30_000;
const MAX_REMEMBERED = 500;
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

const isSecretName = Schema.is(NukoBotSecretName);

/** Nuko's words for a save that did not happen; the CLI's own text can hold the value. */
export const nukoSecretSaveFailure = (reason: OnePasswordWriteFailure, name: string): string => {
  switch (reason) {
    case "noAccess":
      return `This machine's Nuko has no 1Password access, so it can't save ${name}. Add it to the vault ${SECRETS_VAULT} in 1Password.`;
    case "cliMissing":
      return `The 1Password CLI isn't installed on this machine, so Nuko can't save ${name}.`;
    case "cantRead":
      return `Nuko couldn't read the vault ${SECRETS_VAULT} on this machine, so ${name} is not saved.`;
    case "exists":
      return `${SECRETS_VAULT} already has an item named ${name}, so Nuko saved nothing. Check again; if it still needs a value, fix or remove that item in 1Password.`;
    case "cantWrite":
      return `This machine's 1Password service account can't add items to ${SECRETS_VAULT}. It needs write access to that vault, which 1Password sets only when a service account is created. Add ${name} in 1Password instead.`;
    case "timedOut":
      return `1Password timed out, so ${name} may not be saved. Check again before adding it again.`;
  }
};

const PROVIDER_LABELS: Record<string, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

const LOOKUP_FAILED = "Nuko could not look it up on this machine for this session.";

const FAILING = { status: "missing", state: "failing", fix: "tryAgain" } as const;

/** Each of a Bot's names as missing, for a turn whose lookup failed. */
const lookupFailedChecks = (tools: NukoBotTools | undefined): ReadonlyArray<NukoBotToolCheck> => [
  ...(tools?.skills ?? []).map((ref) => ({
    kind: "skill" as const,
    name: ref.name,
    from: ref.from,
    ...FAILING,
    detail: LOOKUP_FAILED,
  })),
  ...(tools?.mcpServers ?? []).map((ref) => ({
    kind: "mcpServer" as const,
    name: ref.name,
    from: ref.from,
    ...FAILING,
    detail: LOOKUP_FAILED,
  })),
  ...(tools?.secrets ?? []).map((name) => ({
    kind: "secret" as const,
    name,
    ...FAILING,
    detail: LOOKUP_FAILED,
  })),
];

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
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const cache = new Map<string, { key: string; at: number; value: NukoPreparedBotTools }>();
    // What each Bot's session opened with, and which source actually launched for each server name:
    // a live session keeps its tools, and provider reports only attribute to admitted sources.
    const opened = new Map<
      string,
      {
        readonly prepared: NukoPreparedBotTools;
        readonly admittedServers: ReadonlyMap<string, NukoBotToolSource>;
      }
    >();
    // The provider's reports on each Bot's servers, by thread, provider instance and (name, source):
    // a server failing on one provider or source never clears or overwrites another.
    const reports = new Map<string, Map<string, Map<string, NukoServerReport>>>();
    const reportsOf = (threadId: string, instanceId: string) =>
      reports.get(threadId)?.get(instanceId);
    // The cause each problem's chat line last showed, by thread, provider instance and check: each
    // provider's problems are its own, so switching back to a still-broken one stays quiet.
    const announced = new Map<string, Map<string, string>>();
    // Last tools/carried-skills prompt note emitted into each live (thread, providerInstance)
    // session, so turns 2..N don't re-append an identical carried-skills list on every message.
    const emittedNotes = new Map<string, string>();
    const clearEmittedNotesForThread = (threadId: string) => {
      const prefix = `${threadId}\n`;
      for (const key of emittedNotes.keys()) {
        if (key.startsWith(prefix)) emittedNotes.delete(key);
      }
    };
    // The Bot's saved names on its saved provider as last resolved, so a recount needs no lookup.
    const latest = new Map<
      string,
      {
        readonly key: string;
        readonly driver: string | null;
        readonly unreported: ReadonlyArray<NukoBotToolCheck>;
      }
    >();
    const needYou = yield* PubSub.unbounded<ThreadId>();
    const statusesChanged = (threadId: ThreadId) =>
      PubSub.publish(needYou, threadId).pipe(Effect.asVoid);
    // The page reads the same saved provider, names and home project.
    const savedKey = (thread: OrchestrationV2AppThread) =>
      nukoIsBot(thread, true)
        ? encodeKey({
            tools: thread.botConfig.tools ?? null,
            instanceId: thread.modelSelection.instanceId,
            home: thread.botConfig.homeProject ?? null,
          })
        : "";
    // A name taken off the Bot forgets its reports, so adding it back tries it again; so does a
    // name now picked from another source, which is another server.
    const forgetRemovedServers = (threadId: string, tools: NukoBotTools) => {
      const byInstance = reports.get(threadId);
      if (byInstance === undefined) return;
      const kept = new Set(
        (tools.mcpServers ?? []).map((ref) => nukoServerReportKey(ref.name, ref.from)),
      );
      for (const [instanceId, reported] of byInstance) {
        for (const [key, report] of reported) {
          const name = key.includes("\0") ? key.slice(0, key.indexOf("\0")) : key;
          const matches =
            kept.has(key) ||
            (report.from === undefined &&
              (tools.mcpServers ?? []).some((ref) => ref.name === name));
          if (!matches) reported.delete(key);
        }
        if (reported.size === 0) byInstance.delete(instanceId);
      }
      if (byInstance.size === 0) reports.delete(threadId);
    };
    const remember = (
      thread: OrchestrationV2AppThread,
      instanceId: string,
      resolved: Pick<NukoResolvedBotTools, "driver" | "unreported">,
    ) => {
      // A session a run moved to another provider says nothing about what the page shows.
      if (!nukoIsBot(thread, true) || instanceId !== thread.modelSelection.instanceId) return;
      latest.set(thread.id, {
        key: savedKey(thread),
        driver: resolved.driver,
        unreported: resolved.unreported,
      });
    };
    // Every routine run adds a thread, so these maps drop their oldest entries past a bound.
    const keepBounded = <V>(map: Map<string, V>, key: string, value: V) => {
      map.delete(key);
      map.set(key, value);
      if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
    };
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
    // `thread` is absent for a linked machine's check, which has no Bot here.
    const inventoryFor = Effect.fn("Nuko.botToolsInventory")(function* (
      thread: OrchestrationV2AppThread | undefined,
      modelSelection: ModelSelection,
      tools: NukoBotTools,
      withChoices: boolean,
      alsoProjects: ReadonlyArray<{ environmentId: string; projectId: string }> = [],
      /** The home project of a Bot not created yet, which has no thread to read it from. */
      homeFor?: NukoBotProject,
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
      // Its home project's skills come along and its servers are offered, picked or not.
      const home = botConfig?.homeProject ?? homeFor;
      if (home !== undefined) want(home);
      if (withChoices) for (const project of botConfig?.projects ?? []) want(project);
      for (const project of alsoProjects) want(project);
      const machine = { kind: "machine" } as const;
      // Every source here that is there but can't be read: it may hold any name of its kind.
      const unreadable: NukoUnreadableSource[] = [];
      const cantRead = (
        kinds: ReadonlyArray<NukoUnreadableSource["kind"]>,
        from: NukoBotToolSource,
        what: string,
      ) => {
        for (const kind of kinds)
          if (!unreadable.some((known) => known.kind === kind && known.what === what))
            unreadable.push({ kind, from, what });
      };
      // Its own servers, every project's MCP settings and the provider instances' own config
      // folders live there. A file that did not parse reads as defaults, which hold none of them.
      const settingsUnreadable =
        Option.isSome(settingsService) &&
        (settings === undefined || settingsService.value.fromUnparsedFile?.(settings) === true);
      if (settingsUnreadable) {
        cantRead(["mcpServer"], { kind: "nuko" }, "Nuko's MCP settings");
        cantRead(["skill", "mcpServer"], machine, "Nuko's provider instance settings");
      }
      const inventories = new Map<string, NukoProjectInventory | null>();
      for (const [key, project] of wanted) {
        if (project.environmentId !== here) continue;
        const from = { kind: "project", project } as NukoBotToolSource;
        inventories.set(key, null);
        const row = yield* ReadOutcome.fromOption(projects.get(project.projectId as ProjectId));
        if (row._tag === "unreadable") {
          cantRead(["skill", "mcpServer"], from, `project ${project.projectId}`);
          continue;
        }
        if (row._tag === "absent") continue;
        const read = yield* ReadOutcome.fromNullable(
          nukoProjectInventory(row.value, settings).pipe(Effect.provideContext(context)),
        );
        // A folder that is not there may only be away for now, and Nuko's settings may still
        // define the project's servers; either way, what it holds is unknown.
        if (read._tag !== "present") {
          cantRead(
            ["skill", "mcpServer"],
            from,
            `project ${row.value.title}'s folder ${row.value.workspaceRoot}`,
          );
          continue;
        }
        inventories.set(key, read.value);
        for (const part of read.value.unreadable) cantRead([part.kind], from, part.what);
        if (settingsUnreadable)
          cantRead(["mcpServer"], from, `Nuko's MCP settings for project ${read.value.title}`);
      }
      const environment = { ...(yield* HostProcess.Environment) };
      // Providers resolve `~` against the OS home, set or not in the environment.
      const osHome = yield* HostProcess.HomeDirectory;
      const baseEnvironment = { ...environment, HOME: environment.HOME ?? osHome };
      const secrets = new Map<string, { value: string } | { error: string }>();
      if ((tools.secrets ?? []).length > 0) {
        const secretEnvironment = { ...environment, PATH: yield* nukoLoginPath() };
        for (const name of tools.secrets ?? [])
          secrets.set(name, yield* readSecret(name, secretEnvironment));
      }
      const serversHere = (found: unknown, label: string, env: NodeJS.ProcessEnv, of: string) => {
        if (found === null)
          cantRead(
            ["mcpServer"],
            machine,
            `${label}'s MCP config ${nukoProviderConfigFile(of, env, path.join) ?? ""}`.trim(),
          );
      };
      const enabledProviderSkills = (provider?.skills ?? []).filter((skill) => skill.enabled);
      const skillScan = yield* nukoMachineSkillInventory({
        driver,
        instanceId: modelSelection.instanceId,
        baseEnvironment,
        osHome,
        settings,
        enabledProviderSkills,
      }).pipe(Effect.provideContext(context));
      for (const where of skillScan.unreadable)
        cantRead(["skill"], machine, `${where} on this machine`);
      const { providerEnvironment, others, otherMachineSkills } = skillScan;
      const native = {
        skills: skillScan.nativeSkills,
        servers: yield* nukoProviderConfigServers(driver, providerEnvironment).pipe(
          Effect.provideContext(context),
        ),
      };
      if (driver !== null)
        serversHere(native.servers, PROVIDER_LABELS[driver] ?? driver, providerEnvironment, driver);
      const nativeServers = native.servers ?? new Map();
      const otherMachineServers = new Map<string, NukoOtherServer>();
      const carriable = (transport: NukoOtherServer["transport"]) =>
        !("unsupported" in transport) && nukoPlainFieldReferences(transport).length === 0;
      for (const other of others) {
        const otherServers = yield* nukoProviderConfigServers(other.driver, other.env).pipe(
          Effect.provideContext(context),
        );
        serversHere(otherServers, other.label, other.env, other.driver);
        for (const [name, transport] of otherServers ?? []) {
          const known = otherMachineServers.get(name);
          // A usable definition wins over an earlier one Nuko can't carry.
          if (
            !nativeServers.has(name) &&
            (known === undefined || (!carriable(known.transport) && carriable(transport)))
          )
            otherMachineServers.set(name, {
              provider: other.label,
              transport,
              environment: other.variables,
            });
        }
      }
      // A `${NAME}` in a Nuko server or one carried from another provider's config falls back
      // to the login shell, as T3 reads it for every session.
      const shellNames = environmentReferenceNames(
        (tools.mcpServers ?? []).flatMap((ref) => {
          const carried =
            ref.from.kind === "machine" && !nativeServers.has(ref.name)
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
      const homeInventory = home === undefined ? undefined : inventories.get(nukoProjectKey(home));
      const homeProjectId =
        home !== undefined && home.environmentId === here && homeInventory != null
          ? home.projectId
          : undefined;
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
        homeProjectId,
        machineSkills: [
          ...(provider?.skills ?? []).filter((skill) => skill.enabled),
          ...native.skills,
        ].filter(
          (skill, index, all) =>
            all.findIndex((other) => other.name.toLowerCase() === skill.name.toLowerCase()) ===
            index,
        ),
        otherMachineSkills,
        machineServers: [...nativeServers.keys()].toSorted(),
        unreadable,
        otherMachineServers,
        nukoServers: settings?.mcpServers ?? {},
        projects: inventories,
        secrets,
        environment: (name: string) => environment[name] ?? shell[name],
        serverReports: thread && reportsOf(thread.id, modelSelection.instanceId),
        // The folder the session works in decides the switches: the home project's, when it has one.
        disabledSkills:
          settings === undefined || (thread === undefined && homeProjectId === undefined)
            ? []
            : resolveAgentTools(
                settings,
                ((homeProjectId as ProjectId | undefined) ?? thread?.projectId)!,
                thread?.toolOverrides,
              ).disabledSkills,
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
      const existingSet = new Set(existing);
      const kept = new Set<string>();
      for (const name of existing) {
        const entryPath = path.join(skillsDir, name);
        const target = yield* fileSystem
          .readLink(entryPath)
          .pipe(Effect.orElseSucceed(() => undefined));
        const key = nukoSkillLinkFolderKey(name);
        const wanted = links.find((link) => nukoSkillLinkFolderKey(link.folder) === key);
        const matchesWanted =
          wanted !== undefined &&
          wanted.target === target &&
          !kept.has(key) &&
          wanted.folder.normalize("NFC") === name.normalize("NFC") &&
          (wanted.folder === name ||
            (!existingSet.has(wanted.folder) &&
              (yield* fileSystem
                .readLink(path.join(skillsDir, wanted.folder))
                .pipe(Effect.orElseSucceed(() => undefined))) === wanted.target));
        if (matchesWanted) {
          kept.add(key);
        } else {
          yield* fileSystem.remove(entryPath, { recursive: true });
        }
      }
      for (const link of links) {
        const key = nukoSkillLinkFolderKey(link.folder);
        if (kept.has(key)) continue;
        kept.add(key);
        yield* fileSystem.symlink(link.target, path.join(skillsDir, link.folder));
      }
      return root;
    });
    const linkSkills = (threadId: ThreadId, links: NukoResolvedBotTools["skillLinks"]) =>
      linking.withPermits(1)(linkSkillsUnlocked(threadId, links));

    if (Option.isSome(sql))
      yield* ensureWorkerToolsTable(sql.value).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not create the table of workers' handed tools.", { cause }),
        ),
      );

    /**
     * Whose names a thread's session gets: a Bot's own, for a routine run its Bot's, and for a
     * worker only those its Bot handed it. A webhook run carries text from outside, so it keeps
     * only skills unless its routine allows servers.
     */
    const subjectOf = Effect.fn("Nuko.botToolsSubject")(function* (
      thread: OrchestrationV2AppThread,
    ) {
      if (nukoIsBot(thread, true))
        return { bot: thread, tools: thread.botConfig.tools, run: false };
      if (Option.isNone(sql)) return undefined;
      const owner = yield* routineRunOwner(sql.value, thread.id).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (owner === null) {
        const handed = yield* readWorkerTools(sql.value, thread.id).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (handed === null) return undefined;
        const bot = yield* projections
          .findThread(handed.botThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!nukoIsBot(bot, true)) return undefined;
        // Checked against the Bot's list now, so an entry it has dropped since is gone here too.
        return { bot, tools: nukoGrantedTools(bot.botConfig.tools, handed.tools), run: true };
      }
      const bot = yield* projections
        .findThread(owner.botThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!nukoIsBot(bot, true)) return undefined;
      const skills = bot.botConfig.tools?.skills;
      return {
        bot,
        tools: owner.servers ? bot.botConfig.tools : skills === undefined ? undefined : { skills },
        run: true,
      };
    });

    const prepare: NukoBotToolsService["Service"]["prepare"] = Effect.fn("Nuko.prepareBotTools")(
      function* (thread, modelSelection) {
        const subject = yield* subjectOf(thread);
        if (subject === undefined) return NUKO_NO_BOT_TOOLS;
        const { bot } = subject;
        // A Bot with a home project has its skills even with no names of its own.
        const homeSkills = !subject.run && bot.botConfig.homeProject !== undefined;
        const tools = subject.tools ?? (homeSkills ? {} : undefined);
        if (tools === undefined || (nukoBotToolsEmpty(tools) && !homeSkills)) {
          reports.delete(thread.id);
          latest.delete(thread.id);
          // A Bot whose names were all removed drops its old links.
          if (cache.delete(thread.id)) yield* linkSkills(thread.id, []).pipe(Effect.ignore);
          return NUKO_NO_BOT_TOOLS;
        }
        const key = encodeKey({
          tools,
          instanceId: modelSelection.instanceId,
          home: subject.run ? null : (bot.botConfig.homeProject ?? null),
        });
        forgetRemovedServers(thread.id, tools);
        const now = yield* Clock.currentTimeMillis;
        const cached = cache.get(thread.id);
        if (cached !== undefined && cached.key === key && now - cached.at < CACHE_MS)
          return cached.value;
        const found = yield* inventoryFor(bot, modelSelection, tools, false);
        // A run works in its routine's project, not the Bot's home, so nothing there is native,
        // and its provider's reports are its own session's, not its Bot's.
        const inventory = subject.run
          ? {
              ...found,
              homeProjectId: undefined,
              serverReports: reportsOf(thread.id, modelSelection.instanceId),
            }
          : found;
        const resolved = { ...nukoResolveBotTools(tools, inventory), run: subject.run };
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
          const unreported = resolved.unreported.map((check) =>
            check.kind === "skill" &&
            check.status === "ready" &&
            unlinked.some((link) => link.name === check.name && link.from === check.from)
              ? { ...check, ...FAILING, detail: failedLink }
              : check,
          );
          const reported = nukoApplyServerReports(
            unreported,
            reportsOf(thread.id, modelSelection.instanceId),
            resolved.driver,
          );
          remember(thread, modelSelection.instanceId, { driver: resolved.driver, unreported });
          const refused = {
            ...resolved,
            unreported,
            checks: reported.checks,
            announce: reported.announce,
            leftOut: [...reported.leftOut],
            skillsRoot: undefined,
            refusal:
              resolved.refusal ??
              "Nuko could not link this Bot's project skills on this machine, so this session starts without them. If it repeats, check the server log.",
          };
          // Kept briefly, so one turn's policy and its admission check see the same answer.
          keepBounded(cache, thread.id, {
            key,
            at: done - CACHE_MS + FAILURE_CACHE_MS,
            value: refused,
          });
          return refused;
        }
        const value = { ...resolved, skillsRoot: linked.success };
        remember(thread, modelSelection.instanceId, resolved);
        keepBounded(cache, thread.id, { key, at: done, value });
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
                unreported: nukoIsBot(thread, true)
                  ? lookupFailedChecks(thread.botConfig.tools)
                  : [],
                checks: nukoIsBot(thread, true) ? lookupFailedChecks(thread.botConfig.tools) : [],
                announce: nukoIsBot(thread, true) ? lookupFailedChecks(thread.botConfig.tools) : [],
                refusal:
                  "Nuko could not look up this Bot's own skills and tools on this machine, so this session starts without them. If it repeats, check the server log.",
              }),
            ),
          ),
        ),
    );

    /**
     * A morning-brief run. When the lookup fails, any thread but a Bot counts as one, so a brief
     * is never given servers by mistake.
     */
    const briefRun = (threadId: ThreadId) =>
      Option.isNone(sql)
        ? Effect.succeed(false)
        : isToolFreeThread(sql.value, threadId).pipe(
            // The mark alone decides for a thread that has one, whatever else can be read.
            Effect.flatMap((marked) =>
              marked ? Effect.succeed(true) : isMorningBriefRun(sql.value, threadId),
            ),
            Effect.catch(() =>
              projections.findThread(threadId).pipe(
                Effect.map((thread) => !nukoIsBot(thread, true)),
                Effect.orElseSucceed(() => true),
              ),
            ),
          );

    const otherMachineServersOff = Effect.fn("Nuko.otherMachineServersOff")(function* (
      thread: OrchestrationV2AppThread,
      modelSelection: ModelSelection,
    ) {
      if (!nukoIsBot(thread, true)) return [];
      const osHome = yield* HostProcess.HomeDirectory;
      const environment = yield* HostProcess.Environment;
      const settings = Option.isSome(settingsService)
        ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const names = yield* nukoOtherMachineServerNames({
        driver: (yield* providerOf(modelSelection))?.driver ?? null,
        instance: settings?.providerInstances?.[modelSelection.instanceId],
        baseEnvironment: { ...environment, HOME: environment.HOME ?? osHome },
        osHome,
      }).pipe(Effect.provideContext(context));
      const picked = new Set(thread.botConfig.tools?.mcpServers?.map((server) => server.name));
      return names.filter((name) => !picked.has(name as McpServerName));
    });

    const sessionTools: NukoBotToolsService["Service"]["sessionTools"] = Effect.fn(
      "Nuko.botSessionTools",
    )(
      function* (threadId, base, providerInstanceId) {
        // The brief reads mail Nuko already fetched, and only on Claude, whose strict config keeps
        // out every server but T3's: Settings, a project, `.mcp.json` and Claude's own config.
        if (yield* briefRun(threadId)) {
          return {
            ...agentTools([], base.disabledSkills),
            nukoStrictMcpConfig: true as const,
            nukoBlockWorkspaceMcpJson: true as const,
            nukoNoFolderServers: true as const,
            nukoNoTools: true as const,
          };
        }
        const thread = yield* projections.findThread(threadId);
        if (thread === null) return base;
        // A newly opened session starts with a fresh context window, so its first turn emits the note.
        clearEmittedNotesForThread(threadId);
        // The session's own provider, which a run can set apart from the thread's default.
        const modelSelection =
          providerInstanceId === undefined
            ? thread.modelSelection
            : ({ ...thread.modelSelection, instanceId: providerInstanceId } as ModelSelection);
        const serversOff = [
          ...(base.disabledAgentMcpServers ?? []),
          ...(yield* otherMachineServersOff(thread, modelSelection)),
        ];
        const prepared = yield* prepare(thread, modelSelection);
        if (prepared === NUKO_NO_BOT_TOOLS) {
          opened.delete(threadId);
        } else {
          // Record only the source actually admitted to this session: session overrides admitted
          // in `prepared.servers` first, else a provider-loaded pick (never an omitted override).
          const admittedServers = new Map<string, NukoBotToolSource>();
          for (const server of prepared.servers) {
            const check = prepared.unreported.find(
              (entry) =>
                entry.kind === "mcpServer" &&
                entry.name === server.name &&
                entry.status === "ready" &&
                entry.arrives === "session" &&
                entry.from !== undefined,
            );
            if (check?.from !== undefined) admittedServers.set(server.name, check.from);
          }
          for (const check of prepared.unreported) {
            if (
              check.kind === "mcpServer" &&
              check.status === "ready" &&
              check.arrives === "provider" &&
              check.from !== undefined &&
              !admittedServers.has(check.name)
            ) {
              admittedServers.set(check.name, check.from);
            }
          }
          keepBounded(opened, threadId, { prepared, admittedServers });
        }
        // The lookup can be up to CACHE_MS old, and a server added to `.mcp.json` since then
        // would start unless it is named here.
        const blocked =
          prepared.homeRoot === undefined
            ? prepared.blockedProjectServers
            : yield* nukoMcpJsonServerNames(prepared.homeRoot).pipe(Effect.provideContext(context));
        if (
          prepared.checks.length === 0 &&
          blocked?.length === 0 &&
          prepared.disabledSkills === undefined &&
          prepared.homeRoot === undefined
        )
          return serversOff.length === 0
            ? base
            : { ...base, ...agentTools(base.servers, base.disabledSkills, serversOff) };
        const merged = nukoMergeBotSessionTools(base, prepared);
        return {
          ...agentTools(merged.servers, merged.disabledSkills, serversOff),
          ...(blocked === null
            ? { nukoStrictMcpConfig: true as const }
            : blocked.length === 0
              ? {}
              : { nukoBlockedProjectServers: blocked }),
          // A provider process can start long after this, so it reads the names again then.
          ...(prepared.homeRoot === undefined ? {} : { nukoBlockWorkspaceMcpJson: true as const }),
          // Servers Nuko adds and picked ones the provider loads itself: both report status.
          nukoBotServers: [
            ...new Set([
              ...prepared.servers.map((server) => server.name),
              ...prepared.checks
                .filter((check) => check.kind === "mcpServer" && check.arrives === "provider")
                .map((check) => check.name),
            ]),
          ],
        };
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
            // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
            () => new NukoBotChatError({ message: `Could not read ${skill.name}'s SKILL.md.` }),
          ),
        );
        return { name: skill.name, ...read };
      },
    );

    const inspect: NukoBotToolsService["Service"]["inspect"] = Effect.fn("Nuko.inspectBotTools")(
      function* (input, draft) {
        const thread = yield* projections.findThread(input.threadId).pipe(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
          Effect.mapError(() => new NukoBotChatError({ message: "Could not read the Bot." })),
        );
        if (thread === null || !nukoIsBot(thread, true))
          return yield* new NukoBotChatError({ message: `Thread ${input.threadId} is not a Bot.` });
        const tools = draft ?? thread.botConfig.tools ?? {};
        // A named instance, even the Bot's own, is a preview: it resolves as `prepare` would there
        // and changes nothing: no links, cache, remembered statuses or forgotten reports.
        const preview = input.providerInstanceId !== undefined;
        const modelSelection = preview
          ? ({ ...thread.modelSelection, instanceId: input.providerInstanceId } as ModelSelection)
          : thread.modelSelection;
        if (preview && (yield* providerOf(modelSelection)) === undefined)
          return yield* new NukoBotChatError({
            message: `This machine has no provider instance ${input.providerInstanceId}.`,
          });
        if (draft === undefined && !preview) forgetRemovedServers(thread.id, tools);
        const inventory = yield* inventoryFor(thread, modelSelection, tools, !preview);
        const resolved = nukoResolveBotTools(tools, inventory);
        if (draft === undefined && !preview) {
          remember(thread, thread.modelSelection.instanceId, resolved);
          yield* statusesChanged(thread.id);
        }
        return {
          environmentId: inventory.environmentId as NukoBotToolsInspection["environmentId"],
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          driver: inventory.driver,
          providerInstanceId: modelSelection.instanceId,
          checks: resolved.checks,
          refusal: resolved.refusal,
          choices: nukoBotToolChoices(inventory),
          offered: nukoHomeServerOffers(tools, inventory),
        } satisfies NukoBotToolsInspection;
      },
    );

    const placeNames: NukoBotToolsService["Service"]["placeNames"] = Effect.fn(
      "Nuko.placeBotToolNames",
    )(function* (tools, bot) {
      // Secrets play no part in where a name is, so the vault is not read.
      const { secrets, ...names } = tools;
      let inventory: NukoToolInventory;
      let saved: NukoBotTools | undefined;
      if ("threadId" in bot) {
        const thread = yield* projections.findThread(bot.threadId).pipe(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
          Effect.mapError(() => new NukoBotChatError({ message: "Could not read the Bot." })),
        );
        if (thread === null || !nukoIsBot(thread, true))
          return yield* new NukoBotChatError({ message: `Thread ${bot.threadId} is not a Bot.` });
        saved = bot.saved ?? thread.botConfig.tools;
        // The projects its saved (or staged) picks come from are offered on its page too.
        const picked = [...(saved?.skills ?? []), ...(saved?.mcpServers ?? [])].flatMap((ref) =>
          ref.from.kind === "project" ? [ref.from.project] : [],
        );
        inventory = yield* inventoryFor(thread, thread.modelSelection, names, true, picked);
      } else {
        inventory = yield* inventoryFor(
          undefined,
          bot.modelSelection,
          names,
          false,
          [],
          bot.homeProject,
        );
      }
      const placed = nukoPlaceBotTools(names, inventory, saved);
      // A project can be deleted while the slower sources are read, so the projects names still
      // come from are read again last, just before the names are saved.
      const gone: string[] = [];
      const checked = new Set<string>();
      for (const ref of [...(placed.tools.skills ?? []), ...(placed.tools.mcpServers ?? [])]) {
        if (
          ref.from.kind !== "project" ||
          ref.from.project.environmentId !== inventory.environmentId
        )
          continue;
        if (checked.has(ref.from.project.projectId)) continue;
        checked.add(ref.from.project.projectId);
        const row = yield* projects
          .get(ref.from.project.projectId as ProjectId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (row !== undefined && Option.isNone(row))
          gone.push(
            `Project ${ref.from.project.projectId} is no longer on this machine, so names from it can't be saved. Name the place that has them, or leave them out.`,
          );
      }
      const refusal =
        gone.length === 0 ? placed.refusal : [placed.refusal, ...gone].filter(Boolean).join("\n");
      const checkedPlaced = { ...placed, refusal };
      return secrets === undefined
        ? checkedPlaced
        : { ...checkedPlaced, tools: { ...checkedPlaced.tools, secrets } };
    });

    const checkNames: NukoBotToolsService["Service"]["checkNames"] = Effect.fn(
      "Nuko.checkBotToolNames",
    )(function* (tools) {
      const settings = Option.isSome(settingsService)
        ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const selection = settings?.defaultModelSelection ?? settings?.textGenerationModelSelection;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      if (selection === undefined)
        return { checkedAt, driver: null, checks: lookupFailedChecks(tools) };
      const found = yield* inventoryFor(undefined, selection, tools, false).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not check a Bot's names for a linked machine.", { cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      if (found === undefined)
        return { checkedAt, driver: null, checks: lookupFailedChecks(tools) };
      const inventory = found;
      return {
        checkedAt,
        driver: inventory.driver,
        // The Bot's home holds its projects; "pick one on this Bot's machine" is wrong here.
        checks: nukoResolveBotTools(tools, inventory).checks.map((check) =>
          check.from?.kind === "project" &&
          check.from.project.environmentId !== inventory.environmentId
            ? { ...check, detail: "Its project is on another machine, not this one." }
            : check,
        ),
      };
    });

    const turn: NukoBotToolsService["Service"]["turn"] = Effect.fn("Nuko.botToolsTurn")(
      function* (thread, modelSelection, live, message, contextRef) {
        // The latest lookup (cached briefly), which is what t3_bot_skill and the page read too.
        const prepared = yield* prepare(thread, modelSelection);
        // An open session keeps the servers it opened with; the provider's reports since apply.
        const isLive = live !== undefined && (yield* live);
        const kept = isLive ? opened.get(thread.id)?.prepared : undefined;
        const keptServers = new Map(
          (kept?.unreported ?? [])
            .filter((check) => check.kind === "mcpServer")
            .map((check) => [encodeKey([check.name, check.from ?? null]), check]),
        );
        const unreported = prepared.unreported.map((check) =>
          check.kind === "mcpServer"
            ? (keptServers.get(encodeKey([check.name, check.from ?? null])) ?? check)
            : check,
        );
        const current = nukoApplyServerReports(
          unreported,
          reportsOf(thread.id, modelSelection.instanceId),
          prepared.driver,
        );
        yield* statusesChanged(thread.id);
        const announcedKey = `${thread.id}\n${modelSelection.instanceId}`;
        const shown = new Map(announced.get(announcedKey));
        const notices = nukoNewToolNotices(shown, current.announce);
        const resetNote =
          message !== undefined &&
          (isServerPreCompactionFlushMessage(message) || isSlashCommandMessage(message));
        const contextGeneration = yield* nukoReadContextGeneration(
          Option.getOrUndefined(sql),
          thread.id,
        );
        const readContextKey = isLive
          ? nukoContextGenerationKey(
              contextRef?.providerSessionId,
              contextRef?.nativeThreadId,
              contextGeneration,
            )
          : undefined;
        const readNoteKey =
          readContextKey === undefined ? undefined : `${announcedKey}\n${readContextKey}`;
        const notes = [
          nukoUnavailableToolsNote(
            current.checks,
            current.checks.some(nukoNeedsYou) ? null : prepared.refusal,
          ),
          nukoCarriedSkillsNote(prepared.carriedSkills, prepared.run === true),
        ].filter((note): note is string => note !== undefined);
        const rawNote = notes.length === 0 ? undefined : notes.join("\n\n");
        const shouldEmitNote =
          !resetNote &&
          rawNote !== undefined &&
          (readNoteKey === undefined || emittedNotes.get(readNoteKey) !== rawNote);
        const noticesShown = Effect.sync(() => {
          if (shown.size === 0) announced.delete(announcedKey);
          else announced.set(announcedKey, shown);
          if (resetNote) clearEmittedNotesForThread(thread.id);
        });
        const noteCommitted = (acceptedNativeThreadId?: string | null, recovered?: boolean) =>
          Effect.sync(() => {
            if (resetNote) {
              clearEmittedNotesForThread(thread.id);
              return;
            }
            const commitContextKey = nukoContextGenerationKey(
              contextRef?.providerSessionId,
              acceptedNativeThreadId ?? contextRef?.nativeThreadId,
              contextGeneration,
            );
            if (commitContextKey === undefined) return;
            const commitNoteKey = `${announcedKey}\n${commitContextKey}`;
            if (rawNote === undefined) {
              emittedNotes.delete(commitNoteKey);
            } else if (shouldEmitNote || recovered === true) {
              keepBounded(emittedNotes, commitNoteKey, rawNote);
            }
          });
        return {
          note: shouldEmitNote ? rawNote : undefined,
          fullNote: resetNote ? undefined : rawNote,
          notices,
          noticesShown,
          noteCommitted,
        };
      },
    );

    const toolsNeedYouUpdate: NukoBotToolsService["Service"]["toolsNeedYouUpdate"] = Effect.fn(
      "Nuko.botToolsNeedYouUpdate",
    )(
      function* (threadId) {
        const thread = yield* projections.findThread(threadId);
        if (thread === null || !nukoIsBot(thread, true)) return Option.none();
        const tools = thread.botConfig.tools;
        const saved = thread.botConfig.toolsNeedYou;
        let missing: ReadonlyArray<NukoBotToolCheck> = [];
        if (tools === undefined || nukoBotToolsEmpty(tools)) {
          reports.delete(thread.id);
          latest.delete(thread.id);
        } else {
          forgetRemovedServers(thread.id, tools);
          let known = latest.get(thread.id);
          if (known?.key !== savedKey(thread)) {
            const inventory = yield* inventoryFor(thread, thread.modelSelection, tools, false);
            const resolved = nukoResolveBotTools(tools, inventory);
            known = {
              key: savedKey(thread),
              driver: resolved.driver,
              unreported: resolved.unreported,
            };
            latest.set(thread.id, known);
          }
          missing = nukoApplyServerReports(
            known.unreported,
            reportsOf(thread.id, thread.modelSelection.instanceId),
            known.driver,
          ).checks.filter(nukoNeedsYou);
        }
        if (missing.length === 0) return saved === undefined ? Option.none() : Option.some(null);
        const revision = Hash.string(
          encodeKey(
            missing.map((check) => [
              check.kind,
              check.name,
              check.from ?? null,
              check.state ?? null,
              check.detail,
            ]),
          ),
        ).toString(36);
        if (saved?.count === missing.length && saved.revision === revision) return Option.none();
        return Option.some({
          count: missing.length,
          // Since the count last changed: a new detail alone is not a new problem.
          since:
            saved?.count === missing.length ? saved.since : DateTime.formatIso(yield* DateTime.now),
          revision,
        });
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not recount what a Bot's tools need.", {
              threadId,
              cause,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new NukoBotChatError({ message: "Could not recount what a Bot's tools need." }),
                ),
              ),
            ),
          ),
        ),
    );

    const setReport = (
      threadId: ThreadId,
      instanceId: string,
      server: string,
      report: NukoServerReport | undefined,
    ) => {
      const byInstance = reports.get(threadId) ?? new Map<string, Map<string, NukoServerReport>>();
      const servers = byInstance.get(instanceId) ?? new Map<string, NukoServerReport>();
      if (report === undefined) servers.delete(server);
      else servers.set(server, report);
      if (servers.size === 0) byInstance.delete(instanceId);
      else byInstance.set(instanceId, servers);
      if (byInstance.size === 0) reports.delete(threadId);
      else reports.set(threadId, byInstance);
      cache.delete(threadId);
    };

    const observeServerStatus: NukoBotToolsService["Service"]["observeServerStatus"] = (
      threadId,
      instanceId,
      report,
    ) =>
      Effect.suspend(() => {
        // Only a Bot's session opens through `sessionTools`, so other threads keep nothing here.
        const open = opened.get(threadId);
        if (open === undefined) return Effect.void;
        // Take the source from what was actually admitted to this session (never an earlier
        // missing pick, and never an omitted override when a native server connects).
        const from = open.admittedServers.get(report.server);
        if (from === undefined) return Effect.void;
        const key = nukoServerReportKey(report.server, from);
        const previous = reportsOf(threadId, instanceId)?.get(key);
        if (report.status === "connected") {
          if (previous === undefined) return Effect.void;
          setReport(threadId, instanceId, key, undefined);
        } else {
          const next: NukoServerReport =
            report.status === "failed"
              ? {
                  from,
                  status: "failed",
                  error: nukoErrorExcerpt(report.error),
                  // A server that started and then failed is failing, not another failed start.
                  failedStarts: (previous?.failedStarts ?? 0) + (report.failedStart ? 1 : 0),
                }
              : {
                  from,
                  status: "needsSignIn",
                  failedStarts: previous?.failedStarts ?? 0,
                };
          if (
            previous?.status === next.status &&
            previous.error === next.error &&
            previous.failedStarts === next.failedStarts
          )
            return Effect.void;
          setReport(threadId, instanceId, key, next);
        }
        return statusesChanged(threadId);
      });

    const forgetReports = (threadId: ThreadId, name: string, instanceId?: string) =>
      Effect.suspend(() => {
        const byInstance = reports.get(threadId);
        for (const instance of byInstance?.keys() ?? []) {
          if (instanceId !== undefined && instance !== instanceId) continue;
          const servers = byInstance?.get(instance);
          if (servers === undefined) continue;
          for (const key of servers.keys()) {
            if (key === name || key.startsWith(`${name}\0`)) {
              setReport(threadId, instance, key, undefined);
            }
          }
        }
        // A failed lookup or link is cached briefly too; the next check reads again.
        cache.delete(threadId);
        latest.delete(threadId);
        return statusesChanged(threadId);
      });

    const handToWorker: NukoBotToolsService["Service"]["handToWorker"] = Effect.fn(
      "Nuko.handBotToolsToWorker",
    )(function* (input) {
      const names = [...new Set(input.names.map((name) => name.trim()))].filter(
        (name) => name !== "",
      );
      if (Option.isNone(sql)) {
        if (names.length === 0) return;
        return yield* new NukoBotChatError({
          message: "This server can't record a worker's tools. No thread was created.",
        });
      }
      const record = (tools: NukoBotTools | undefined) =>
        (tools === undefined
          ? forgetWorkerTools(sql.value, input.workerThreadId)
          : Effect.flatMap(DateTime.now, (now) =>
              saveWorkerTools(sql.value, {
                threadId: input.workerThreadId,
                botThreadId: input.botThreadId,
                tools,
                at: DateTime.formatIso(now),
              }),
            )
        ).pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
              new NukoBotChatError({
                message: "Could not record the worker's tools. No thread was created.",
              }),
          ),
        );
      // A fresh attempt handing nothing clears what a failed attempt of it may have left.
      if (names.length === 0) return yield* record(undefined);
      const bot = yield* (
        projections
          .findThread(input.botThreadId)
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
          .pipe(Effect.mapError(() => new NukoBotChatError({ message: "Could not read the Bot." })))
      );
      if (!nukoIsBot(bot, true))
        return yield* new NukoBotChatError({
          message: "Only a Bot hands its own tools to a worker. No thread was created.",
        });
      const refusal = nukoHandRefusal(bot.botConfig.tools, names);
      if (refusal !== null) return yield* new NukoBotChatError({ message: refusal });
      yield* record(nukoHandedTools(bot.botConfig.tools, names).tools);
    });

    const forgetUnlaunchedWorker: NukoBotToolsService["Service"]["forgetUnlaunchedWorker"] =
      Effect.fn("Nuko.forgetUnlaunchedWorker")(function* (workerThreadId) {
        if (Option.isNone(sql)) return;
        const thread = yield* projections
          .findThread(workerThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (thread !== null) return;
        yield* forgetWorkerTools(sql.value, workerThreadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not drop the tools of a worker that never started.", {
              cause,
            }),
          ),
        );
      });

    const workerTools: NukoBotToolsService["Service"]["workerTools"] = Effect.fn(
      "Nuko.botWorkerTools",
    )(function* (input) {
      if (Option.isNone(sql)) return { workers: [] };
      const workers = yield* listWorkerTools(sql.value, input.threadId, input.workerThreadIds).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
          () => new NukoBotChatError({ message: "Could not read the workers' tools." }),
        ),
      );
      return { workers };
    });

    const endSessions = yield* PubSub.unbounded<{
      readonly threadId: ThreadId;
      readonly key: string;
    }>();
    let tries = 0;
    const tryAgain: NukoBotToolsService["Service"]["tryAgain"] = (threadId, name) =>
      forgetReports(threadId, name).pipe(
        // A live session keeps the servers it opened with, so the next turn needs a new one.
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((now) =>
          PubSub.publish(endSessions, { threadId, key: `try-again:${now}:${++tries}` }),
        ),
        Effect.asVoid,
      );

    const signedIn: NukoBotToolsService["Service"]["signedIn"] = (threadId, instanceId, server) =>
      forgetReports(threadId, server, instanceId);

    const addSecret: NukoBotToolsService["Service"]["addSecret"] = Effect.fn("Nuko.addBotSecret")(
      function* (threadId, name, value) {
        const refuse = (message: string) => new NukoBotChatError({ message });
        if (!isSecretName(name))
          return yield* refuse(
            "A secret name is an uppercase environment variable name, such as LINEAR_API_KEY.",
          );
        const thread = yield* projections
          .findThread(threadId)
          .pipe(Effect.mapError(() => refuse("Could not read the Bot.")));
        if (thread === null || !nukoIsBot(thread, true))
          return yield* refuse(`Thread ${threadId} is not a Bot.`);
        if (!(thread.botConfig.tools?.secrets ?? []).includes(name))
          return yield* refuse(`This Bot doesn't name the secret ${name}.`);
        if (!isLongEnough(Redacted.value(value)))
          return yield* refuse(
            "That value is too short to protect. It needs at least 8 characters.",
          );
        if (!isUsableValue(Redacted.value(value)))
          return yield* refuse("That value can't be used as an environment variable.");
        const hostEnvironment = yield* HostProcess.Environment;
        if (!hasOnePasswordAccess(hostEnvironment))
          return yield* refuse(nukoSecretSaveFailure("noAccess", name));
        const environment = { ...hostEnvironment, PATH: yield* nukoLoginPath() };
        yield* Effect.tryPromise({
          try: (signal) =>
            writeOnePasswordItem(
              { name, value: Redacted.value(value), vault: SECRETS_VAULT },
              environment,
              signal,
            ),
          catch: (cause) =>
            refuse(
              nukoSecretSaveFailure(
                cause instanceof OnePasswordWriteError ? cause.reason : "cantWrite",
                name,
              ),
            ),
        });
        // Every Bot that names this secret reads it again at its next check, and a live session
        // that opened without it starts again before its next turn, as Try again does.
        cache.clear();
        const affected = new Set<ThreadId>([threadId]);
        for (const [botId, known] of latest)
          if (known.unreported.some((check) => check.kind === "secret" && check.name === name)) {
            latest.delete(botId);
            affected.add(botId as ThreadId);
          }
        const now = yield* Clock.currentTimeMillis;
        for (const botId of affected) {
          yield* PubSub.publish(endSessions, { threadId: botId, key: `secret:${now}:${++tries}` });
          if (botId !== threadId) yield* statusesChanged(botId);
        }
        yield* statusesChanged(threadId);
      },
    );

    const projectTools: NukoBotToolsService["Service"]["projectTools"] = Effect.fn(
      "Nuko.botProjectTools",
    )(function* (projectId) {
      const unreadable = () => new NukoBotChatError({ message: "Could not read the project." });
      const row = yield* projects.get(projectId).pipe(Effect.mapError(unreadable));
      if (Option.isNone(row)) return yield* unreadable();
      const settings = Option.isSome(settingsService)
        ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const found = yield* nukoProjectInventory(row.value, settings).pipe(
        Effect.provideContext(context),
        Effect.mapError(unreadable),
      );
      if (found === null) return { skills: [], mcpServers: [] };
      return {
        skills: [...new Set(found.skills.map((skill) => skill.name))].toSorted(),
        mcpServers: nukoProjectServerChoices(found, {
          environmentId: yield* environmentId,
          projectId,
        }),
      };
    });

    return NukoBotToolsService.of({
      projectTools,
      prepare,
      sessionTools,
      turn,
      observeServerStatus,
      tryAgain,
      signedIn,
      sessionsToEnd: Stream.fromPubSub(endSessions),
      addSecret,
      toolsNeedYouChanges: Stream.fromPubSub(needYou),
      toolsNeedYouUpdate,
      loadSkill,
      inspect,
      placeNames,
      checkNames,
      handToWorker,
      forgetUnlaunchedWorker,
      workerTools,
    });
  }),
);
