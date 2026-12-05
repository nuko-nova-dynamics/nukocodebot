import {
  McpServerName,
  NUKO_BOT_TOOL_SKILLS_MAX,
  type McpServerConfig,
  type McpServerTransport,
  type NukoBotToolArrival,
  type NukoBotToolCheck,
  type NukoBotToolChoice,
  type NukoBotToolFix,
  type NukoBotToolRef,
  type NukoBotTools,
  type NukoBotToolSource,
  nukoSameToolRef,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import * as Schema from "effect/Schema";

import { expandEnvironmentReferences } from "../../mcp/mcpEnvironmentReferences.ts";

/** A skill folder holding `SKILL.md`. `folder` is the folder's own name, the link's name. */
export interface NukoFoundSkill {
  readonly name: string;
  readonly folder: string;
  readonly path: string;
  readonly description?: string | undefined;
  /** For the user to start by name only (`disable-model-invocation`, or Codex's policy). */
  readonly userInvokedOnly?: boolean | undefined;
  /** Carries settings only Claude applies, such as `allowed-tools` or `hooks`. */
  readonly claudeOnlySettings?: boolean | undefined;
  /** Has Codex's own `agents/openai.yaml`. */
  readonly codexOnlySettings?: boolean | undefined;
  /** Its `SKILL.md` links outside its folder: Claude follows it, Nuko does not carry it. */
  readonly linkedOutside?: boolean | undefined;
}

/** A skill Nuko hands the Bot itself: listed in its turn, loaded with `t3_bot_skill`. */
export interface NukoCarriedSkill {
  readonly name: string;
  readonly description?: string | undefined;
  readonly path: string;
  readonly userInvokedOnly: boolean;
}

/** The Agent Skills limit on a description; longer ones are cut where Nuko lists them. */
const NUKO_SKILL_DESCRIPTION_MAX_CHARS = 1024;

function clipCarriedSkillDescription(description: string): string {
  const limit = NUKO_SKILL_DESCRIPTION_MAX_CHARS;
  if (description.length <= limit) return description;
  const before = description.charCodeAt(limit - 1);
  const after = description.charCodeAt(limit);
  const splitsSurrogatePair =
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return description.slice(0, splitsSurrogatePair ? limit - 1 : limit);
}

export interface NukoProjectInventory {
  readonly title: string;
  readonly root: string;
  readonly skills: ReadonlyArray<NukoFoundSkill>;
  /** Servers the project defines, from Nuko's project MCP settings and its `.mcp.json`. */
  readonly servers: ReadonlyMap<string, McpServerTransport | { readonly unsupported: string }>;
  /** Every server name in its `.mcp.json`; null when the file is there but can't be read. */
  readonly mcpJsonServers: ReadonlyArray<string> | null;
}

/** What one machine holds for a Bot's names, read before the Bot's session starts there. */
export interface NukoToolInventory {
  readonly environmentId: string;
  /** The provider the session runs on (`claudeAgent`, `codex`, ...), or null when unknown. */
  readonly driver: string | null;
  /** OpenCode 1.x attached to a server Nuko didn't start, which takes no added servers. */
  readonly externalServer?: boolean | undefined;
  /** The project the session runs in, when it is a home project; its own skills load natively. */
  readonly homeProjectId: string | undefined;
  /** Skills the provider already loads on this machine (its own skill folders and plugins). */
  readonly machineSkills: ReadonlyArray<{
    readonly name: string;
    readonly description?: string | undefined;
  }>;
  /** Skills in other providers' folders on this machine, which Nuko hands to this session. */
  readonly otherMachineSkills: ReadonlyArray<NukoFoundSkill & { readonly provider: string }>;
  /** MCP servers the provider's own config already gives every session on this machine. */
  readonly machineServers: ReadonlyArray<string>;
  /** MCP servers only other providers' configs on this machine define; Nuko adds them. */
  readonly otherMachineServers: ReadonlyMap<string, NukoOtherServer>;
  /** Sources here that are there but can't be read, so they may hold any name of their kind. */
  readonly unreadable?: ReadonlyArray<NukoUnreadableSource> | undefined;
  /** Nuko's own MCP settings, secrets filled in. */
  readonly nukoServers: Readonly<Record<string, McpServerConfig>>;
  /** Keyed by `environmentId/projectId`. Absent: not on this machine. Null: gone or unreadable. */
  readonly projects: ReadonlyMap<string, NukoProjectInventory | null>;
  /** The Bot's secrets as this machine's secret store answered. */
  readonly secrets: ReadonlyMap<string, { readonly value: string } | { readonly error: string }>;
  /** The server process's own environment, which T3 also reads for `${NAME}`. */
  readonly environment: (name: string) => string | undefined;
  /** What the provider reported for the Bot's servers in its recent sessions, by server name. */
  readonly serverReports?: ReadonlyMap<string, NukoServerReport> | undefined;
  /** Skills switched off in the settings of the project the session works in. */
  readonly disabledSkills?: ReadonlyArray<string> | undefined;
}

/** A source of skills or of servers that Nuko could not read here, and what it could not read. */
export interface NukoUnreadableSource {
  readonly kind: "skill" | "mcpServer";
  readonly from: NukoBotToolSource;
  /** As the user finds it: a file or folder, a project, or Nuko's settings. */
  readonly what: string;
}

/** A provider's report on one of a Bot's servers, kept until it connects or the user tries again. */
export interface NukoServerReport {
  /** The pick it is about, so a pick moved to a same-named server elsewhere starts afresh. */
  readonly from?: NukoBotToolSource | undefined;
  readonly status: "failed" | "needsSignIn";
  readonly error?: string | undefined;
  /** Failed starts in a row; at `NUKO_SERVER_FAILED_STARTS_MAX` the server is left out. */
  readonly failedStarts: number;
}

export const NUKO_SERVER_FAILED_STARTS_MAX = 3;

/** A server only another provider's config defines, and that provider's name. */
export interface NukoOtherServer {
  readonly provider: string;
  readonly transport: McpServerTransport | { readonly unsupported: string };
  /** Variables the source provider instance sets for itself, which its config may name. */
  readonly environment?: Readonly<Record<string, string>> | undefined;
}

export interface NukoSkillLink {
  readonly folder: string;
  readonly target: string;
  /** The picked skill's name and source, so a failed link marks exactly that pick. */
  readonly name: string;
  readonly from: NukoBotToolSource;
}

export interface NukoResolvedBotTools {
  /** The provider the checks were made for, as the inventory named it. */
  readonly driver: string | null;
  /** The checks before the provider's reports, which change while a session stays open. */
  readonly unreported: ReadonlyArray<NukoBotToolCheck>;
  readonly checks: ReadonlyArray<NukoBotToolCheck>;
  /**
   * The problems Nuko found itself, for the Bot's chat line. A failure or sign-in the provider
   * reported is not here: the provider's own notice already showed it in the chat.
   */
  readonly announce: ReadonlyArray<NukoBotToolCheck>;
  readonly refusal: string | null;
  /** Servers to add next to the session's other servers, secrets filled in. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Servers left out after failed starts; the session drops its own copies of them too. */
  readonly leftOut: ReadonlyArray<string>;
  /** Skill folders to link into the Bot's generated skills folder (Claude's `--add-dir`). */
  readonly skillLinks: ReadonlyArray<NukoSkillLink>;
  /** Skills the provider can't load from another folder, which Nuko hands the Bot itself. */
  readonly carriedSkills: ReadonlyArray<NukoCarriedSkill>;
  /**
   * The home project's skill switches, which replace the session's own: a Bot's thread sits in the
   * scratch project. Undefined without a home project.
   */
  readonly disabledSkills?: ReadonlyArray<string> | undefined;
  /**
   * The home project's `.mcp.json` servers, which a provider that starts them itself must leave
   * off; one the Bot picked arrives as one of `servers`. Null when the file can't be read.
   */
  readonly blockedProjectServers: ReadonlyArray<string> | null;
  /** The home project's folder, whose `.mcp.json` names a session launch reads again. */
  readonly homeRoot?: string | undefined;
}

export const nukoProjectKey = (project: {
  readonly environmentId: string;
  readonly projectId: string;
}) => `${project.environmentId}/${project.projectId}`;

/** Link folder key matching case-insensitive, Unicode-normalizing disks (macOS). */
export const nukoSkillLinkFolderKey = (folder: string) =>
  folder.normalize("NFC").toLowerCase().normalize("NFC");

/** Key for a provider server report scoped to a specific source. */
export const nukoServerReportKey = (name: string, from: NukoBotToolSource | undefined): string =>
  from === undefined
    ? name
    : `${name}\0${from.kind === "project" ? `project:${from.project.environmentId}/${from.project.projectId}` : from.kind}`;

const isServerName = Schema.is(McpServerName);

/**
 * Providers whose adapters pass a session's added MCP servers to the agent: Claude, Codex,
 * OpenCode, Cursor and Muse directly; Kiro, fx, Antigravity and the ACP registry through the shared
 * ACP adapter, which runs an HTTP server through T3's stdio relay since ACP makes HTTP optional.
 * Pi has no MCP client: T3's own tools reach it through an extension of T3's.
 */
const LOADS_SESSION_MCP_SERVERS = new Set([
  "claudeAgent",
  "codex",
  "opencode",
  "cursor",
  "muse",
  "kiro",
  "fx",
  "antigravity",
  "acpRegistry",
]);

/**
 * Providers that load a skill folder T3 adds to the session (`--add-dir`). OpenCode reads extra
 * folders only from config, which its shared service would give every session, so Nuko carries.
 */
const LOADS_ADDED_SKILL_FOLDERS = new Set(["claudeAgent"]);

export const nukoLoadsAddedSkillFolders = (driver: string | null): boolean =>
  driver !== null && LOADS_ADDED_SKILL_FOLDERS.has(driver);

/**
 * Providers that run a personal skill over a project's of the same name: "personal over project"
 * (https://code.claude.com/docs/en/skills#resolve-skills-that-share-a-name).
 */
const PERSONAL_SKILLS_WIN = new Set(["claudeAgent"]);

/** A project's skill folders each provider reads by itself when the project is its working folder. */
const NATIVE_PROJECT_SKILL_FOLDERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  claudeAgent: [".claude"],
  codex: [".agents"],
  opencode: [".claude", ".agents"],
};

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  claudeAgent: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  pi: "Pi",
};

const sourceLabel = (from: NukoBotToolSource, project: NukoProjectInventory | null | undefined) =>
  from.kind === "machine"
    ? "this machine"
    : from.kind === "nuko"
      ? "Nuko's MCP settings"
      : project
        ? `project ${project.title}`
        : "its project";

type ProjectLookup =
  | { readonly kind: "found"; readonly project: NukoProjectInventory }
  | { readonly kind: "elsewhere" }
  | { readonly kind: "gone" };

function lookupProject(inventory: NukoToolInventory, from: NukoBotToolSource): ProjectLookup {
  if (from.kind !== "project") return { kind: "gone" };
  if (from.project.environmentId !== inventory.environmentId) return { kind: "elsewhere" };
  const project = inventory.projects.get(nukoProjectKey(from.project));
  return project ? { kind: "found", project } : { kind: "gone" };
}

/**
 * Looks each of a Bot's names up on one machine. Nothing here reads a disk: the inventory holds
 * what the machine has, so the same names give the same answer in tests and at session start.
 */
export function nukoResolveBotTools(
  tools: NukoBotTools,
  inventory: NukoToolInventory,
): NukoResolvedBotTools {
  const checks: NukoBotToolCheck[] = [];
  const skillLinks: NukoSkillLink[] = [];
  const carriedSkills: NukoCarriedSkill[] = [];
  const picked: ResolvedMcpServer[] = [];
  const pickedRefs: NukoBotToolRef[] = [];
  const ready = (
    kind: NukoBotToolCheck["kind"],
    ref: NukoBotToolRef,
    arrives: NukoBotToolArrival,
    detail: string,
  ) =>
    checks.push({
      kind,
      name: ref.name,
      from: ref.from,
      status: "ready",
      detail,
      state: "ready",
      arrives,
    });
  const missing = (
    kind: NukoBotToolCheck["kind"],
    ref: NukoBotToolRef,
    state: Exclude<NukoBotToolCheck["state"], "ready" | undefined>,
    detail: string,
    fix?: NukoBotToolFix,
    secret?: string,
  ) =>
    checks.push({
      kind,
      name: ref.name,
      from: ref.from,
      status: "missing",
      detail,
      state,
      fix: fix ?? FIX_FOR[state],
      ...(secret === undefined ? {} : { secret }),
    });
  const elsewhere = (kind: NukoBotToolCheck["kind"], ref: NukoBotToolRef) =>
    missing(
      kind,
      ref,
      "notFound",
      "Its project is on another machine. Pick one on this Bot's machine.",
    );

  const home =
    inventory.homeProjectId === undefined
      ? undefined
      : inventory.projects.get(
          nukoProjectKey({
            environmentId: inventory.environmentId,
            projectId: inventory.homeProjectId,
          }),
        );
  const nativeFolders = NATIVE_PROJECT_SKILL_FOLDERS[inventory.driver ?? ""] ?? [];
  const isNative = (skill: NukoFoundSkill) =>
    nativeFolders.some((folder) => skill.path.replaceAll("\\", "/").includes(`/${folder}/skills/`));

  const deliverSkill = (ref: NukoBotToolRef, skill: NukoFoundSkill, where: string) => {
    if (inventory.driver === null || !LOADS_ADDED_SKILL_FOLDERS.has(inventory.driver)) {
      if (skill.linkedOutside === true) {
        missing(
          "skill",
          ref,
          "cantRun",
          "Its SKILL.md links outside its folder, so Nuko can't hand it to this provider. Run the Bot on Claude, or keep the file inside the skill's folder.",
        );
        return;
      }
      if (
        carriedSkills.some((carried) => carried.name.toLowerCase() === skill.name.toLowerCase())
      ) {
        missing("skill", ref, "cantRun", "Another picked skill has the same name.");
        return;
      }
      carriedSkills.push({
        name: skill.name,
        ...(skill.description === undefined
          ? {}
          : { description: clipCarriedSkillDescription(skill.description) }),
        path: skill.path,
        userInvokedOnly: skill.userInvokedOnly === true,
      });
      const here = PROVIDER_NAMES[inventory.driver ?? ""] ?? "this provider";
      const notes = [
        ...(skill.claudeOnlySettings === true && inventory.driver !== "claudeAgent"
          ? [`Its Claude-only settings do not apply on ${here}.`]
          : []),
        // Codex applies its own file only to a skill it loads itself.
        ...(skill.codexOnlySettings === true ? ["Its Codex-only settings do not apply here."] : []),
        ...(skill.userInvokedOnly === true
          ? ["It is for you to start: the Bot loads it when you name it."]
          : []),
      ];
      ready(
        "skill",
        ref,
        "carried",
        [
          `From ${where}. Nuko hands it to the Bot: its turn lists the skill and t3_bot_skill loads it.`,
          ...notes,
        ].join(" "),
      );
      return;
    }
    const folderKey = nukoSkillLinkFolderKey(skill.folder);
    if (skillLinks.some((link) => nukoSkillLinkFolderKey(link.folder) === folderKey)) {
      missing(
        "skill",
        ref,
        "cantRun",
        `Another picked skill already uses the folder name ${skill.folder}.`,
      );
      return;
    }
    skillLinks.push({ folder: skill.folder, target: skill.path, name: ref.name, from: ref.from });
    ready("skill", ref, "session", `Loaded from ${where}.`);
  };

  /** The provider runs its own machine skill over a home skill of the same name. */
  const personalWins = (name: string) =>
    PERSONAL_SKILLS_WIN.has(inventory.driver ?? "") &&
    inventory.machineSkills.some((skill) => skill.name.toLowerCase() === name.toLowerCase());
  for (const ref of tools.skills ?? []) {
    const same = (skill: { readonly name: string }) =>
      skill.name.toLowerCase() === ref.name.toLowerCase();
    // Saves refuse these; one the project gained since resolves to the home copy, unless the
    // provider's own precedence runs the pick.
    if (!(ref.from.kind === "machine" && personalWins(ref.name)) && home?.skills.some(same)) {
      missing("skill", ref, "cantRun", nukoHomeSkillClashMessage(ref.name));
      continue;
    }
    if (ref.from.kind === "machine") {
      if (inventory.machineSkills.some(same)) {
        ready("skill", ref, "provider", "Loaded from this machine's skills.");
        continue;
      }
      const other = inventory.otherMachineSkills.find(same);
      if (other === undefined)
        missing("skill", ref, "notFound", "No skill by this name is installed on this machine.");
      else deliverSkill(ref, other, `${other.provider}'s skills on this machine`);
      continue;
    }
    if (ref.from.kind !== "project") {
      missing("skill", ref, "notFound", "Skills come from this machine or a project.");
      continue;
    }
    const lookup = lookupProject(inventory, ref.from);
    if (lookup.kind === "elsewhere") {
      elsewhere("skill", ref);
      continue;
    }
    if (lookup.kind === "gone") {
      missing("skill", ref, "notFound", "Its project is gone or its folder can't be read here.");
      continue;
    }
    const candidates = lookup.project.skills.filter((candidate) => candidate.name === ref.name);
    const native = candidates.find(isNative);
    const skill = native ?? candidates[0];
    if (skill === undefined) {
      missing(
        "skill",
        ref,
        "notFound",
        `Project ${lookup.project.title} has no skill by this name.`,
      );
      continue;
    }
    deliverSkill(ref, skill, `project ${lookup.project.title}`);
  }

  // The home project's skills come along with nothing picked, and follow the project as it
  // changes.
  if (home != null && inventory.homeProjectId !== undefined) {
    const from = {
      kind: "project",
      project: { environmentId: inventory.environmentId, projectId: inventory.homeProjectId },
    } as NukoBotToolSource;
    const seen = new Set<string>();
    const cantRun = (name: string, detail: string) =>
      checks.push({ kind: "skill", name, from, status: "missing", state: "cantRun", detail });
    // Only what Nuko itself delivers counts; the provider loads its own folder however large.
    let delivered = 0;
    for (const skill of home.skills) {
      if (seen.has(skill.name.toLowerCase())) continue;
      seen.add(skill.name.toLowerCase());
      const copies = home.skills.filter((other) => other.name === skill.name);
      const native = copies.find(isNative);
      const ref = { name: skill.name, from };
      const before = checks.length;
      // The provider already leaves these off; Nuko must not carry or link them either.
      if (isSkillDisabled(inventory.disabledSkills ?? [], skill.name))
        cantRun(
          skill.name,
          "It is switched off in its home project's skill settings. Switch it on there.",
        );
      else if (personalWins(skill.name))
        cantRun(skill.name, `Your ${skill.name} skill from this machine takes its place.`);
      else if (native !== undefined)
        ready("skill", ref, "provider", "Loaded from its home project.");
      else if (delivered >= NUKO_BOT_TOOL_SKILLS_MAX)
        cantRun(
          skill.name,
          `Nuko carries at most ${NUKO_BOT_TOOL_SKILLS_MAX} of a home project's skills that its provider doesn't load itself.`,
        );
      else {
        deliverSkill(ref, skill, "its home project");
        if (checks.at(-1)?.status === "ready") delivered += 1;
      }
      // Only the home project changes these, so none gets a fix button or a Needs you item.
      for (let index = before; index < checks.length; index += 1) {
        const { fix: _fix, ...check } = checks[index]!;
        checks[index] = { ...check, homeProject: true };
      }
    }
  }

  const pick = (ref: NukoBotToolRef, transport: McpServerTransport) => {
    if (inventory.driver === null || !LOADS_SESSION_MCP_SERVERS.has(inventory.driver)) {
      const name = PROVIDER_NAMES[inventory.driver ?? ""] ?? "this Bot's provider";
      missing(
        "mcpServer",
        ref,
        "cantRun",
        `Can't run on ${name}: it takes no MCP servers Nuko adds to a session. Run the Bot on another provider.`,
      );
      return;
    }
    if (inventory.externalServer === true) {
      missing(
        "mcpServer",
        ref,
        "cantRun",
        "This OpenCode instance attaches to a server Nuko didn't start, and OpenCode 1.x would share added servers with every client there, so Nuko adds none. Use an OpenCode instance Nuko starts, or OpenCode 2.",
      );
      return;
    }
    picked.push({ name: ref.name as McpServerName, transport });
    pickedRefs.push(ref);
  };
  /** Picked machine names another provider's config defines, by that provider's name. */
  const carriedFrom = new Map<NukoBotToolRef, string>();
  for (const ref of tools.mcpServers ?? []) {
    if (ref.from.kind === "machine") {
      if (inventory.machineServers.includes(ref.name)) {
        ready(
          "mcpServer",
          ref,
          "provider",
          "Set up in this machine's provider config, with its own sign-in.",
        );
        continue;
      }
      const other = inventory.otherMachineServers.get(ref.name);
      if (other === undefined) {
        missing(
          "mcpServer",
          ref,
          "notFound",
          "No provider's config on this machine has a server by this name.",
        );
        continue;
      }
      if ("unsupported" in other.transport) {
        missing("mcpServer", ref, "cantRun", other.transport.unsupported);
        continue;
      }
      if (pickedRefs.some((picked) => picked.name === ref.name)) {
        missing("mcpServer", ref, "cantRun", "Another picked server has the same name.");
        continue;
      }
      if (!isServerName(ref.name)) {
        missing("mcpServer", ref, "cantRun", serverNameProblem(ref.name));
        continue;
      }
      carriedFrom.set(ref, other.provider);
      pick(ref, other.transport);
      continue;
    }
    if (pickedRefs.some((other) => other.name === ref.name)) {
      missing("mcpServer", ref, "cantRun", "Another picked server has the same name.");
      continue;
    }
    if (!isServerName(ref.name)) {
      missing("mcpServer", ref, "cantRun", serverNameProblem(ref.name));
      continue;
    }
    if (ref.from.kind === "nuko") {
      const server = inventory.nukoServers[ref.name];
      if (server === undefined)
        missing("mcpServer", ref, "notFound", "Nuko's MCP settings have no server by this name.");
      else pick(ref, server.transport);
      continue;
    }
    const lookup = lookupProject(inventory, ref.from);
    if (lookup.kind === "elsewhere") {
      elsewhere("mcpServer", ref);
      continue;
    }
    if (lookup.kind === "gone") {
      missing(
        "mcpServer",
        ref,
        "notFound",
        "Its project is gone or its folder can't be read here.",
      );
      continue;
    }
    const server = lookup.project.servers.get(ref.name);
    if (server === undefined)
      missing(
        "mcpServer",
        ref,
        "notFound",
        `Project ${lookup.project.title} defines no server by this name.`,
      );
    else if ("unsupported" in server) missing("mcpServer", ref, "cantRun", server.unsupported);
    else if (inventory.nukoServers[ref.name]?.enabled === true)
      // Every session already gets that one under this name, so the project's would not run.
      missing(
        "mcpServer",
        ref,
        "cantRun",
        "Nuko's MCP settings already give every session a server by this name. Rename one of them.",
      );
    else pick(ref, server);
  }

  for (const name of tools.secrets ?? []) {
    const answer = inventory.secrets.get(name);
    checks.push(
      answer !== undefined && "value" in answer
        ? {
            kind: "secret",
            name,
            status: "ready",
            detail: "Found in this machine's secret store.",
            state: "ready",
            arrives: "session",
          }
        : {
            kind: "secret",
            name,
            status: "missing",
            detail: answer?.error ?? "Not found in this machine's secret store.",
            state: "needsSecret",
            // A machine without 1Password access can't take a secret from the page.
            ...(answer?.error.startsWith("This machine") === true ? {} : { fix: "addSecret" }),
          },
    );
  }

  const botSecret = (name: string) => {
    const secret = inventory.secrets.get(name);
    return secret !== undefined && "value" in secret && (tools.secrets ?? []).includes(name)
      ? secret.value
      : undefined;
  };
  // A project's file is repo content, so its `${NAME}` takes only the Bot's own secrets; Nuko's
  // servers also read the server's environment, as T3 does for every session.
  const lookupFor = (ref: NukoBotToolRef) => {
    if (ref.from.kind === "project") return botSecret;
    const source = carriedFrom.has(ref)
      ? inventory.otherMachineServers.get(ref.name)?.environment
      : undefined;
    return (name: string) => botSecret(name) ?? source?.[name] ?? inventory.environment(name);
  };
  const servers: ResolvedMcpServer[] = [];
  picked.forEach((server, index) => {
    const ref = pickedRefs[index]!;
    const project =
      ref.from.kind === "project"
        ? inventory.projects.get(nukoProjectKey(ref.from.project))
        : undefined;
    const emptySecret = variablesOf(server.transport).find(
      (variable) => variable.sensitive && variable.value === "",
    );
    if (emptySecret !== undefined) {
      missing(
        "mcpServer",
        ref,
        "needsSecret",
        `Its saved value for ${emptySecret.name} is not on this machine. Enter it again in Nuko's MCP settings.`,
      );
      return;
    }
    // Protocol logs redact env and header values only, so a secret may go nowhere else. A
    // project's file and another provider's config may name any variable, so all are checked.
    const exposed = nukoPlainFieldReferences(server.transport).filter(
      (name) =>
        ref.from.kind === "project" || carriedFrom.has(ref) || (tools.secrets ?? []).includes(name),
    );
    if (exposed.length > 0) {
      missing(
        "mcpServer",
        ref,
        "cantRun",
        `It puts ${exposed.join(", ")} in its URL, command or arguments. Nuko passes secrets only in headers or env values; move ${exposed.length === 1 ? "it" : "them"} there.`,
      );
      return;
    }
    const expanded = expandEnvironmentReferences([server], lookupFor(ref));
    if (expanded.missing.length > 0) {
      // The helper reports each as "<server> <NAME>".
      const unset = [...new Set(expanded.missing.map((entry) => entry.split(" ").at(-1)!))];
      // A name the Bot already has is only missing from this machine's vault.
      const named = unset.filter((name) => (tools.secrets ?? []).includes(name));
      const unnamed = unset.filter((name) => !named.includes(name));
      const it = (list: ReadonlyArray<string>) => (list.length === 1 ? "it" : "them");
      // As on the secret's own row: a machine without 1Password access can't take one.
      const addable = named.find((name) => {
        const answer = inventory.secrets.get(name);
        return !(
          answer !== undefined &&
          "error" in answer &&
          answer.error.startsWith("This machine")
        );
      });
      missing(
        "mcpServer",
        ref,
        "needsSecret",
        [
          `It needs ${unset.join(", ")}.`,
          ...(unnamed.length === 0
            ? []
            : [
                `Add ${unnamed.join(", ")} to the Bot's secrets and save ${it(unnamed)} in the 1Password vault Agent Secrets.`,
              ]),
          ...(named.length === 0
            ? []
            : [
                `${named.join(", ")} ${named.length === 1 ? "is" : "are"} not in the 1Password vault Agent Secrets on this machine; save ${it(named)} there.`,
              ]),
        ].join(" "),
        undefined,
        addable,
      );
      return;
    }
    servers.push(...expanded.servers);
    const carried = carriedFrom.get(ref);
    ready(
      "mcpServer",
      ref,
      "session",
      carried === undefined
        ? `Added from ${sourceLabel(ref.from, project)}.`
        : server.transport.type === "http" && server.transport.headers.length === 0
          ? `Added from ${carried}'s config on this machine. It has no token there, so it may sign in through a browser; that sign-in stays with ${carried}, so sign in to it on this Bot's provider if its tools don't appear.`
          : `Added from ${carried}'s config on this machine.`,
    );
  });

  const kindRank = { skill: 0, mcpServer: 1, secret: 2 } as const;
  const position = (check: NukoBotToolCheck) =>
    check.kind === "secret"
      ? (tools.secrets ?? []).indexOf(check.name)
      : (check.kind === "skill" ? (tools.skills ?? []) : (tools.mcpServers ?? [])).findIndex(
          (ref) => ref.name === check.name && ref.from === check.from,
        );
  // The home project's group comes last, as the page shows it.
  const rank = (check: NukoBotToolCheck) => (check.homeProject === true ? 3 : kindRank[check.kind]);
  checks.sort((left, right) => rank(left) - rank(right) || position(left) - position(right));
  const reported = nukoApplyServerReports(checks, inventory.serverReports, inventory.driver);
  const lines = reported.checks
    .filter(nukoNeedsYou)
    .map(
      (check) =>
        `${check.kind === "skill" ? "skill" : check.kind === "mcpServer" ? "MCP server" : "secret"} ${check.name}. ${check.detail}`,
    );
  return {
    driver: inventory.driver,
    unreported: checks,
    checks: reported.checks,
    announce: reported.announce,
    refusal:
      lines.length === 0
        ? null
        : `Some of this Bot's skills and tools aren't on this machine, so its sessions start without them.\n${lines.map((line) => `• ${line}`).join("\n")}\nFix them under Skills & tools on the Bot's page, or remove the names.`,
    servers: servers.filter((server) => !reported.leftOut.has(server.name)),
    leftOut: [...reported.leftOut],
    skillLinks,
    carriedSkills,
    ...(home == null ? {} : { disabledSkills: inventory.disabledSkills ?? [] }),
    blockedProjectServers: home == null ? [] : home.mcpJsonServers,
    ...(home == null ? {} : { homeRoot: home.root }),
  };
}

/** Why a Bot can't have a skill its home project already has: the home copy comes by itself. */
const nukoHomeSkillClashMessage = (name: string) =>
  `The home project already has a skill named ${name}, and the Bot gets it automatically.`;

/** Why a save can't add `after`'s skills: one new pick shares its name with a home project skill. */
export function nukoHomeSkillClash(
  homeSkills: ReadonlyArray<string>,
  before: NukoBotTools | null | undefined,
  after: NukoBotTools | null | undefined,
): string | null {
  const home = new Set(homeSkills.map((name) => name.toLowerCase()));
  // Only the exact pick saved before the project gained the name stays; another source is new.
  const added = (after?.skills ?? []).find(
    (ref) =>
      home.has(ref.name.toLowerCase()) &&
      !(before?.skills ?? []).some((saved) => nukoSameToolRef(saved, ref)),
  );
  return added === undefined ? null : nukoHomeSkillClashMessage(added.name);
}

/**
 * Why a save can't land `after`'s skills with `homeSkills`: either a new pick shares a home
 * skill's name, or on a provider that links skill folders (`--add-dir`), the picks displace a
 * working non-native home skill's normalized link folder.
 */
export function nukoHomeSkillLinkClash(input: {
  readonly driver: string | null;
  readonly homeSkills: ReadonlyArray<NukoFoundSkill>;
  readonly projectSkills: ReadonlyMap<string, ReadonlyArray<NukoFoundSkill>>;
  readonly nativeMachineSkills?: ReadonlyArray<string> | undefined;
  readonly otherMachineSkills?: ReadonlyArray<NukoFoundSkill> | undefined;
  readonly before: NukoBotTools | null | undefined;
  readonly after: NukoBotTools | null | undefined;
}): string | null {
  const nameClash = nukoHomeSkillClash(
    input.homeSkills.map((skill) => skill.name),
    input.before,
    input.after,
  );
  if (nameClash !== null) return nameClash;
  if (!nukoLoadsAddedSkillFolders(input.driver)) return null;
  const nativeFolders = NATIVE_PROJECT_SKILL_FOLDERS[input.driver ?? ""] ?? [];
  const isNative = (skill: NukoFoundSkill) =>
    nativeFolders.some((folder) => skill.path.replaceAll("\\", "/").includes(`/${folder}/skills/`));
  const nativeMachine = new Set(
    (input.nativeMachineSkills ?? []).map((name) => name.toLowerCase()),
  );
  const homeNames = new Set(input.homeSkills.map((skill) => skill.name.toLowerCase()));
  const linkedFoldersOf = (picks: ReadonlyArray<NukoBotToolRef> | undefined) => {
    const used = new Set<string>();
    for (const ref of picks ?? []) {
      const lower = ref.name.toLowerCase();
      if (ref.from.kind === "machine") {
        if (nativeMachine.has(lower)) continue;
        if (homeNames.has(lower)) continue;
        const other = (input.otherMachineSkills ?? []).find(
          (skill) => skill.name.toLowerCase() === lower,
        );
        if (other !== undefined) used.add(nukoSkillLinkFolderKey(other.folder));
        continue;
      }
      if (ref.from.kind !== "project") continue;
      if (homeNames.has(lower)) continue;
      const skills = input.projectSkills.get(ref.from.project.projectId);
      if (skills === undefined) continue;
      const candidates = skills.filter((candidate) => candidate.name === ref.name);
      const skill = candidates.find(isNative) ?? candidates[0];
      if (skill !== undefined) used.add(nukoSkillLinkFolderKey(skill.folder));
    }
    return used;
  };
  const beforeFolders = linkedFoldersOf(input.before?.skills);
  const afterFolders = linkedFoldersOf(input.after?.skills);
  const seen = new Set<string>();
  for (const skill of input.homeSkills) {
    const lower = skill.name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (input.homeSkills.some((other) => other.name === skill.name && isNative(other))) continue;
    if (PERSONAL_SKILLS_WIN.has(input.driver ?? "") && nativeMachine.has(lower)) continue;
    const key = nukoSkillLinkFolderKey(skill.folder);
    if (!beforeFolders.has(key) && afterFolders.has(key)) {
      return `Adding these names would stop the home project's skill ${skill.name} from loading. Another picked skill already uses the folder name ${skill.folder}. Leave out the name that clashes with it.`;
    }
  }
  return null;
}

/**
 * A name the user can act on: one of the Bot's own that is not ready. A home project skill that
 * can't come along is shown on the page, but only the project changes it.
 */
export const nukoNeedsYou = (check: NukoBotToolCheck) =>
  check.status === "missing" && check.homeProject !== true;

const FIX_FOR: Readonly<Record<string, NukoBotToolFix>> = {
  needsSignIn: "signIn",
  needsSecret: "addSecret",
  notSetUp: "setUp",
  programMissing: "askBot",
  failing: "tryAgain",
  notFound: "remove",
  cantRun: "remove",
};

const ERROR_EXCERPT_MAX_CHARS = 300;

/** A provider error's first line, short enough for the inspection and the turn's note. */
export const nukoErrorExcerpt = (text: string | undefined): string | undefined => {
  const line = text
    ?.split("\n")
    .map((part) => part.trim())
    .find((part) => part !== "");
  if (line === undefined) return undefined;
  return line.length <= ERROR_EXCERPT_MAX_CHARS
    ? line
    : `${line.slice(0, ERROR_EXCERPT_MAX_CHARS - 1)}…`;
};

const firstLine = (text: string | undefined) => nukoErrorExcerpt(text) ?? "no error given";

/**
 * A Bot's checks with what the provider reported since its servers last started. A server Nuko
 * added that failed to start too many times in a row is left out until the user tries again.
 * Every problem is announced: the Bot's chat hides the providers' own notices, so its turn line
 * is the one place it hears about them.
 */
export function nukoApplyServerReports(
  checks: ReadonlyArray<NukoBotToolCheck>,
  reports: ReadonlyMap<string, NukoServerReport> | undefined,
  driver: string | null,
): {
  readonly checks: ReadonlyArray<NukoBotToolCheck>;
  readonly leftOut: ReadonlySet<string>;
  readonly announce: ReadonlyArray<NukoBotToolCheck>;
} {
  const leftOut = new Set<string>();
  const announce: NukoBotToolCheck[] = [];
  const provider = PROVIDER_NAMES[driver ?? ""] ?? "this provider";
  const out = checks.map((check) => {
    const named =
      check.kind === "mcpServer" && check.status === "ready"
        ? (reports?.get(nukoServerReportKey(check.name, check.from)) ?? reports?.get(check.name))
        : undefined;
    // A report about a same-named server from another source says nothing about this one.
    const report =
      named?.from === undefined ||
      check.from === undefined ||
      nukoSameToolRef(
        { name: check.name, from: named.from },
        { name: check.name, from: check.from },
      )
        ? named
        : undefined;
    if (report === undefined) {
      if (nukoNeedsYou(check)) announce.push(check);
      return check;
    }
    const base = { ...check, status: "missing" as const };
    const left =
      report.status === "failed" &&
      report.failedStarts >= NUKO_SERVER_FAILED_STARTS_MAX &&
      check.arrives === "session";
    if (left) leftOut.add(check.name);
    const reported: NukoBotToolCheck =
      report.status === "needsSignIn"
        ? {
            ...base,
            state: "needsSignIn",
            fix: "signIn",
            detail: `It needs a sign-in on ${provider}.`,
          }
        : left
          ? {
              ...base,
              state: "failing",
              fix: "tryAgain",
              detail: `It failed to start ${report.failedStarts} times in a row, so Nuko leaves it out. Try again on the Bot's page starts it again. Last error: ${firstLine(report.error)}`,
            }
          : {
              ...base,
              state: "failing",
              fix: "tryAgain",
              detail: `${provider} reported it failing: ${firstLine(report.error)}`,
            };
    announce.push(reported);
    return reported;
  });
  return { checks: out, leftOut, announce };
}

const noticeKey = (check: NukoBotToolCheck) =>
  JSON.stringify([check.kind, check.name, check.from ?? null]);
const noticeCause = (check: NukoBotToolCheck) => `${check.state ?? check.status}\n${check.detail}`;

/**
 * The problems a Bot's chat has not shown yet. `shown` holds the cause each problem last showed
 * and is updated: a problem that went away is forgotten, so it shows again if it comes back.
 */
export function nukoNewToolNotices(
  shown: Map<string, string>,
  announce: ReadonlyArray<NukoBotToolCheck>,
): ReadonlyArray<NukoBotToolCheck> {
  const problems = new Map(announce.map((check) => [noticeKey(check), check]));
  for (const key of shown.keys()) if (!problems.has(key)) shown.delete(key);
  return [...problems].flatMap(([key, check]) => {
    if (shown.get(key) === noticeCause(check)) return [];
    shown.set(key, noticeCause(check));
    return [check];
  });
}

/**
 * The note a Bot's turn gets for its own names missing here: what is unavailable and why, and the
 * rule that keeps a half-equipped Bot honest. Undefined when nothing is missing.
 */
export function nukoUnavailableToolsNote(
  checks: ReadonlyArray<NukoBotToolCheck>,
  lookupFailed: string | null,
): string | undefined {
  const homeSkills = new Set(
    checks
      .filter((check) => check.kind === "skill" && check.homeProject === true)
      .map((check) => check.name.toLowerCase()),
  );
  // A pick named like a home skill stays on the page, but the Bot has the home copy, so listing
  // it here would make the model avoid a skill it can use.
  const missing = checks.filter(
    (check) =>
      nukoNeedsYou(check) && !(check.kind === "skill" && homeSkills.has(check.name.toLowerCase())),
  );
  if (missing.length === 0 && lookupFailed === null) return undefined;
  const kind = (check: NukoBotToolCheck) =>
    check.kind === "skill" ? "skill" : check.kind === "mcpServer" ? "MCP server" : "secret";
  return [
    "[Your skills and tools missing here]",
    ...(missing.length === 0
      ? [lookupFailed!]
      : [
          "These of your own skills, MCP servers or secrets are not available in this session:",
          ...missing.map((check) => `- ${kind(check)} ${check.name}: ${check.detail}`),
        ]),
    "If the task in front of you needs one of these, tell the user which one and why, then stop. Do not use another tool or a workaround in its place. Tasks that need none of them go ahead as usual.",
  ].join("\n");
}

/**
 * The note a Bot's turn gets for the skills Nuko carries, the way a provider lists its own: names
 * and descriptions here, the full text on demand. Skills for the user to start stay off the list.
 */
export function nukoCarriedSkillsNote(
  skills: ReadonlyArray<NukoCarriedSkill>,
  /** A routine run, which has no t3_bot_skill and reads each SKILL.md itself. */
  byPath = false,
): string | undefined {
  // A run has no t3_bot_skill to fetch the rest, so it gets every path.
  const listed = byPath ? skills : skills.filter((skill) => !skill.userInvokedOnly);
  if (listed.length === 0) return undefined;
  return [
    "[Your skills, carried by Nuko]",
    byPath
      ? "This provider does not load these skills of your Bot by itself. When a task matches one, read its SKILL.md at the path given before you start, then follow it; its scripts and reference files are in the same folder, so run them by full path."
      : "This provider does not load these skills of yours by itself. When a task matches one, call t3_bot_skill with its name before you start, then follow what it returns; its scripts and reference files are in the folder it gives, so run them by full path.",
    ...listed.map((skill) => {
      const line =
        skill.description === undefined
          ? `- ${skill.name}`
          : `- ${skill.name}: ${skill.description}`;
      if (!byPath) return line;
      const only = skill.userInvokedOnly ? ", only when the task names it" : "";
      return `${line} (${skill.path}/SKILL.md${only})`;
    }),
  ].join("\n");
}

const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

/** Names a server reads into its URL, command or arguments. */
export function nukoPlainFieldReferences(transport: McpServerTransport): ReadonlyArray<string> {
  const fields =
    transport.type === "stdio"
      ? [transport.command, ...transport.args]
      : [
          transport.url,
          transport.oauth?.clientId ?? "",
          transport.oauth?.clientSecret?.value ?? "",
        ];
  return [...new Set(fields.flatMap((field) => [...field.matchAll(REFERENCE)].map((m) => m[1]!)))];
}

/**
 * A session's servers and skill switches with a Bot's own added. A picked server replaces the
 * settings copy (it carries the Bot's secrets); a picked skill is switched back on; a server left
 * out after failed starts stays out. A home project's skill switches replace the session's.
 */
export function nukoMergeBotSessionTools<
  T extends {
    readonly servers: ReadonlyArray<ResolvedMcpServer>;
    readonly disabledSkills: ReadonlyArray<string>;
  },
>(
  base: T,
  resolved: Pick<NukoResolvedBotTools, "servers" | "checks" | "leftOut" | "disabledSkills">,
) {
  const own = new Set([...resolved.servers.map((server) => server.name), ...resolved.leftOut]);
  // A home project skill the user switched off for every session stays off.
  const picked = new Set(
    resolved.checks
      .filter(
        (check) => check.kind === "skill" && check.status === "ready" && check.homeProject !== true,
      )
      .map((check) => check.name.toLowerCase()),
  );
  return {
    servers: [
      ...base.servers.filter((server) => !own.has(server.name)),
      ...resolved.servers,
    ].toSorted((left, right) => left.name.localeCompare(right.name)),
    disabledSkills: (resolved.disabledSkills ?? base.disabledSkills).filter(
      (name) => !picked.has(name.toLowerCase()),
    ),
  };
}

// The limit McpServerName checks (packages/contracts/src/agentTools.ts).
const MCP_SERVER_NAME_MAX_CHARS = 48;

/** Why a picked server's name can't be passed to a session, in the words that fix it. */
function serverNameProblem(name: string): string {
  if (name.length > MCP_SERVER_NAME_MAX_CHARS)
    return `Its name has ${name.length} characters, and Nuko allows at most ${MCP_SERVER_NAME_MAX_CHARS}. Rename it where it is defined.`;
  if (/^[a-z][a-z0-9_-]*$/u.test(name))
    return "This name is reserved for Nuko's own server. Rename it where it is defined.";
  return "Nuko needs a server name that starts with a lowercase letter and has only lowercase letters, digits, - and _. Rename it where it is defined.";
}

function variablesOf(transport: McpServerTransport) {
  return transport.type === "stdio" ? transport.env : transport.headers;
}

/** What a Bot can pick on this machine: any provider's skills and servers, Nuko's, its projects'. */
export function nukoBotToolChoices(inventory: NukoToolInventory): {
  readonly skills: ReadonlyArray<NukoBotToolChoice>;
  readonly mcpServers: ReadonlyArray<NukoBotToolChoice>;
} {
  const machine = { kind: "machine" } as const;
  const skills: NukoBotToolChoice[] = [];
  for (const skill of [...inventory.machineSkills, ...inventory.otherMachineSkills])
    if (!skills.some((listed) => listed.name.toLowerCase() === skill.name.toLowerCase()))
      skills.push({
        name: skill.name,
        from: machine,
        ...(skill.description === undefined ? {} : { description: skill.description }),
      });
  const machineServerNames = new Set(inventory.machineServers);
  for (const [name, other] of inventory.otherMachineServers)
    if (!("unsupported" in other.transport)) machineServerNames.add(name);
  const mcpServers: NukoBotToolChoice[] = [
    ...[...machineServerNames].map((name) => ({ name, from: machine })),
    ...Object.keys(inventory.nukoServers).map((name) => ({
      name,
      from: { kind: "nuko" } as const,
    })),
  ];
  for (const [key, project] of inventory.projects) {
    if (project === null) continue;
    const [environmentId, projectId] = splitKey(key);
    const from = {
      kind: "project" as const,
      project: { environmentId, projectId },
    } as NukoBotToolSource;
    const listed = new Set<string>();
    for (const skill of project.skills) {
      if (listed.has(skill.name)) continue;
      listed.add(skill.name);
      skills.push({
        name: skill.name,
        from,
        ...(skill.description === undefined ? {} : { description: skill.description }),
      });
    }
    for (const [name, server] of project.servers)
      if (!("unsupported" in server)) mcpServers.push({ name, from });
  }
  const byName = (left: NukoBotToolChoice, right: NukoBotToolChoice) =>
    left.name.localeCompare(right.name);
  return { skills: skills.toSorted(byName), mcpServers: mcpServers.toSorted(byName) };
}

export interface NukoPlacedBotTools {
  readonly tools: NukoBotTools;
  /** Names found only under a source other than the one given, and saved from there. */
  readonly moved: ReadonlyArray<{
    readonly kind: "skill" | "mcpServer";
    readonly name: string;
    readonly from: NukoBotToolSource;
    /** Where it was not and where it is, without what was done about it. */
    readonly where: string;
    readonly note: string;
  }>;
  /**
   * Why some names can't be placed: more than one other source has one, with each candidate, or a
   * source that may have it can't be read. Null when every name is placed; nothing saves otherwise.
   */
  readonly refusal: string | null;
  /** Names no source here has, kept under the source given; they show as missing once saved. */
  readonly nowhere: NukoBotTools;
}

/**
 * Each skill or server name that is not under the source it was given, moved to the one other
 * source on this machine that has it: machine, Nuko's settings, or a project the inventory read.
 * A name under several other sources, or one that a source Nuko can't read may hold, is not
 * placed, and `refusal` says why.
 */
export function nukoPlaceBotTools(
  tools: NukoBotTools,
  inventory: NukoToolInventory,
  /** The Bot's names as saved, which share skill folder names with its home project's skills. */
  saved?: NukoBotTools,
): NukoPlacedBotTools {
  const moved: Array<NukoPlacedBotTools["moved"][number]> = [];
  const refusals: string[] = [];
  const nowhere = { skills: [] as NukoBotToolRef[], mcpServers: [] as NukoBotToolRef[] };
  const homeFrom =
    inventory.homeProjectId === undefined
      ? undefined
      : ({
          kind: "project",
          project: { environmentId: inventory.environmentId, projectId: inventory.homeProjectId },
        } as NukoBotToolSource);
  // Skills found only in the home project, left to it rather than saved as picks.
  const leftToHome: string[] = [];
  const projects = [...inventory.projects].flatMap(([key, project]) => {
    if (project == null) return [];
    const [environmentId, projectId] = splitKey(key);
    if (environmentId !== inventory.environmentId) return [];
    const from = { kind: "project", project: { environmentId, projectId } } as NukoBotToolSource;
    return [{ from, project }];
  });
  const projectOf = (from: NukoBotToolSource) =>
    from.kind === "project" ? inventory.projects.get(nukoProjectKey(from.project)) : undefined;
  const labelOf = (from: NukoBotToolSource) => {
    const project = projectOf(from);
    return from.kind === "project" && project != null
      ? `project ${project.title} (projectId ${from.project.projectId})`
      : sourceLabel(from, project);
  };
  const place = (
    kind: "skill" | "mcpServer",
    refs: ReadonlyArray<NukoBotToolRef> | undefined,
  ): ReadonlyArray<NukoBotToolRef> | undefined => {
    if (refs === undefined) return undefined;
    const sources = (name: string): NukoBotToolSource[] => {
      const lower = name.toLowerCase();
      if (kind === "skill")
        return [
          ...([...inventory.machineSkills, ...inventory.otherMachineSkills].some(
            (skill) => skill.name.toLowerCase() === lower,
          )
            ? [{ kind: "machine" } as const]
            : []),
          ...projects
            .filter(({ project }) => project.skills.some((skill) => skill.name === name))
            .map(({ from }) => from),
        ];
      return [
        ...(inventory.machineServers.includes(name) || inventory.otherMachineServers.has(name)
          ? [{ kind: "machine" } as const]
          : []),
        ...(Object.hasOwn(inventory.nukoServers, name) ? [{ kind: "nuko" } as const] : []),
        ...projects.filter(({ project }) => project.servers.has(name)).map(({ from }) => from),
      ];
    };
    const what = kind === "skill" ? "skill" : "MCP server";
    // Any of these may hold a name no lookup sees, so a name missing from its source stays unplaced.
    const unreadable = (inventory.unreadable ?? [])
      .filter((source) => source.kind === kind)
      .map((source) => source.what);
    const out: NukoBotToolRef[] = [];
    for (const ref of refs) {
      const found = sources(ref.name);
      const sameSource = (from: NukoBotToolSource) =>
        nukoSameToolRef({ name: ref.name, from }, ref);
      let placed = ref;
      if (!found.some(sameSource)) {
        const offMachine =
          ref.from.kind === "project" &&
          (ref.from.project.environmentId !== inventory.environmentId ||
            !inventory.projects.has(nukoProjectKey(ref.from.project)));
        const blockers = [
          ...(offMachine ? [`${labelOf(ref.from)}, which is not on this machine`] : []),
          ...unreadable,
        ];
        if (blockers.length > 0) {
          refusals.push(
            `Nuko can't tell where the ${what} ${ref.name} is: it is not in ${labelOf(ref.from)} as far as Nuko can read, and Nuko can't read ${blockers.join("; ")}, which may have it. Fix ${blockers.length === 1 ? "that" : "those"} and add it again.`,
          );
        } else if (found.length === 1) {
          placed = { name: ref.name, from: found[0]! };
          if (
            kind === "skill" &&
            homeFrom !== undefined &&
            nukoSameToolRef(placed, { name: ref.name, from: homeFrom })
          )
            leftToHome.push(ref.name);
          const where = `It is not in ${labelOf(ref.from)}; it is in ${labelOf(placed.from)}`;
          moved.push({
            kind,
            name: ref.name,
            from: placed.from,
            where,
            note: `${where}, so it is saved from there.`,
          });
        } else if (found.length > 1) {
          refusals.push(
            `The ${what} ${ref.name} is not in ${labelOf(ref.from)}, and more than one other place has it: ${found.map(labelOf).join("; ")}. Name the one you mean with from (and projectId for a project).`,
          );
        } else if (
          ref.from.kind === "project" &&
          inventory.projects.get(nukoProjectKey(ref.from.project)) === null
        ) {
          // Not unreadable (that blocks above), so the project itself is gone from this machine.
          refusals.push(
            `The ${what} ${ref.name} is named from projectId ${ref.from.project.projectId}, which is no longer on this machine, and no other place here has it. Name the place that has it, or leave it out.`,
          );
        } else {
          nowhere[kind === "skill" ? "skills" : "mcpServers"].push(ref);
        }
      }
      if (!out.some((listed) => nukoSameToolRef(listed, placed))) out.push(placed);
    }
    return out;
  };
  const skills = place("skill", tools.skills);
  const mcpServers = place("mcpServer", tools.mcpServers);
  if (homeFrom !== undefined && (skills ?? []).length > 0) {
    // The home's skills load only when no pick takes their name or link folder, so compare how
    // they load with the Bot's skills as saved and as they will be.
    const homeChecks = (picks: ReadonlyArray<NukoBotToolRef>) =>
      nukoResolveBotTools({ skills: picks }, inventory).checks.filter(
        (check) => check.homeProject === true && check.kind === "skill",
      );
    const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
    const before = homeChecks(saved?.skills ?? []);
    const added = (skills ?? []).filter((ref) => !leftToHome.some((name) => same(name, ref.name)));
    const after = homeChecks([
      ...(saved?.skills ?? []).filter((ref) => !added.some((one) => nukoSameToolRef(one, ref))),
      ...added,
    ]);
    const now = (name: string) => after.find((check) => same(check.name, name));
    for (const name of leftToHome)
      if (now(name)?.status !== "ready")
        refusals.push(
          `The skill ${name} is only in ${labelOf(homeFrom)}, this Bot's home project, and the Bot would not get it from there.${now(name) === undefined ? "" : ` ${now(name)!.detail}`} Otherwise leave it out.`,
        );
    for (const check of before)
      if (
        check.status === "ready" &&
        now(check.name)?.status !== "ready" &&
        !leftToHome.some((name) => same(name, check.name))
      )
        refusals.push(
          `Adding these names would stop the home project's skill ${check.name} from loading.${now(check.name) === undefined ? "" : ` ${now(check.name)!.detail}`} Leave out the name that clashes with it.`,
        );
  }
  return {
    tools: {
      ...tools,
      ...(skills === undefined ? {} : { skills }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
    },
    moved,
    refusal: refusals.length === 0 ? null : refusals.join("\n"),
    nowhere: {
      ...(nowhere.skills.length === 0 ? {} : { skills: nowhere.skills }),
      ...(nowhere.mcpServers.length === 0 ? {} : { mcpServers: nowhere.mcpServers }),
    },
  };
}

/**
 * The home project's MCP servers the Bot has not picked, offered on its page. A server carries
 * access and usually a secret, so none reaches a session until the user adds it.
 */
export function nukoHomeServerOffers(
  tools: NukoBotTools,
  inventory: NukoToolInventory,
): ReadonlyArray<NukoBotToolChoice> {
  if (inventory.homeProjectId === undefined) return [];
  const project = { environmentId: inventory.environmentId, projectId: inventory.homeProjectId };
  const home = inventory.projects.get(nukoProjectKey(project));
  if (home == null) return [];
  return nukoProjectServerChoices(home, project).filter(
    (choice) => !(tools.mcpServers ?? []).some((ref) => ref.name === choice.name),
  );
}

/** A project's servers Nuko can add to a session, by name. */
export function nukoProjectServerChoices(
  project: NukoProjectInventory,
  at: { readonly environmentId: string; readonly projectId: string },
): ReadonlyArray<NukoBotToolChoice> {
  const from = { kind: "project", project: at } as NukoBotToolSource;
  return [...project.servers]
    .filter(([name, server]) => !("unsupported" in server) && isServerName(name))
    .map(([name]) => ({ name, from }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

function splitKey(key: string): [string, string] {
  const slash = key.indexOf("/");
  return [key.slice(0, slash), key.slice(slash + 1)];
}
