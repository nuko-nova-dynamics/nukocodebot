import {
  NUKO_BOT_TOOL_SECRETS_MAX,
  NUKO_BOT_TOOL_SERVERS_MAX,
  NUKO_BOT_TOOL_SKILLS_MAX,
  type NukoBotProject,
  NukoBotSecretName,
  NukoBotToolCheck,
  NukoBotToolChoice,
  type NukoBotToolRef,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsEmpty,
  nukoIsBot,
  nukoReportsTo,
  nukoSameProject,
  nukoSameToolRef,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCheckProjectExists } from "../botProjectsTool.ts";
import { nukoIsJulioMessage } from "../julioMessage.ts";
import {
  NukoDeferredBotTools,
  nukoHomeSkillsHere,
  nukoToolsRefusalTeller,
  nukoToolsWithQueued,
} from "./deferred.ts";
import { nukoHomeSkillClash } from "./resolve.ts";
import { NukoBotToolsService } from "./tag.ts";

const ToolRefParameter = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  from: Schema.Literals(["machine", "nuko", "project"]).annotate({
    description:
      "machine: this machine's own skills or provider MCP servers. nuko: Nuko's MCP settings (servers only). project: a project's .claude/skills, .agents/skills, .mcp.json or MCP settings.",
  }),
  projectId: Schema.optional(
    ProjectId.annotate({ description: "With from project: a project on this machine." }),
  ),
});
type ToolRefParameter = typeof ToolRefParameter.Type;

/** The names a Bot can be given, as both tools take them. */
export const NukoBotToolNamesParameters = {
  skills: Schema.optional(
    Schema.Array(ToolRefParameter)
      .check(Schema.isMaxLength(NUKO_BOT_TOOL_SKILLS_MAX))
      .annotate({ description: "Skills by name. from is machine or project." }),
  ),
  mcpServers: Schema.optional(
    Schema.Array(ToolRefParameter)
      .check(Schema.isMaxLength(NUKO_BOT_TOOL_SERVERS_MAX))
      .annotate({ description: "MCP servers by name." }),
  ),
  secrets: Schema.optional(
    Schema.Array(NukoBotSecretName).check(Schema.isMaxLength(NUKO_BOT_TOOL_SECRETS_MAX)).annotate({
      description:
        "Names, never values, of secrets its servers need as ${NAME}. Each machine reads them from its own 1Password vault Agent Secrets.",
    }),
  ),
};

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The names as a Bot stores them, each project checked to exist on this machine. */
export const nukoToolNamesFromParameters = Effect.fn("Nuko.toolNamesFromParameters")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  input: {
    readonly skills?: ReadonlyArray<ToolRefParameter> | undefined;
    readonly mcpServers?: ReadonlyArray<ToolRefParameter> | undefined;
    readonly secrets?: ReadonlyArray<string> | undefined;
  },
  checkProjects: boolean,
) {
  const checked = new Set<string>();
  const refs = Effect.fn("Nuko.toolRefs")(function* (
    kind: "skill" | "MCP server",
    list: ReadonlyArray<ToolRefParameter> | undefined,
  ) {
    const out: NukoBotToolRef[] = [];
    for (const ref of list ?? []) {
      if (ref.from === "project") {
        if (ref.projectId === undefined)
          return yield* failure(
            `The ${kind} ${ref.name} comes from a project: give its projectId.`,
          );
        const project = { environmentId: scope.environmentId, projectId: ref.projectId };
        if (checkProjects && !checked.has(ref.projectId)) {
          yield* nukoCheckProjectExists(scope, project);
          checked.add(ref.projectId);
        }
        out.push({ name: ref.name, from: { kind: "project", project } });
      } else if (ref.from === "nuko" && kind === "skill") {
        return yield* failure(`Skills come from machine or project, not nuko (${ref.name}).`);
      } else {
        out.push({ name: ref.name, from: { kind: ref.from } });
      }
    }
    return out;
  });
  const skills = yield* refs("skill", input.skills);
  const mcpServers = yield* refs("MCP server", input.mcpServers);
  const secrets = [...new Set(input.secrets ?? [])];
  return {
    ...(skills.length === 0 ? {} : { skills }),
    ...(mcpServers.length === 0 ? {} : { mcpServers }),
    ...(secrets.length === 0 ? {} : { secrets }),
  } satisfies NukoBotTools;
});

/** Fails when `after` adds a skill its home project already has, which the Bot gets by itself. */
export const nukoRefuseHomeSkillClash = Effect.fn("Nuko.refuseHomeSkillClash")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  home: NukoBotProject | undefined,
  before: NukoBotTools | undefined,
  after: NukoBotTools,
) {
  if (home === undefined || home.environmentId !== scope.environmentId) return;
  if ((after.skills ?? []).length === 0) return;
  const service = yield* Effect.serviceOption(NukoBotToolsService);
  if (Option.isNone(service)) return;
  const homeSkills = yield* service.value.projectTools(home.projectId).pipe(
    Effect.map((tools) => tools.skills),
    Effect.orElseSucceed(() => []),
  );
  const clash = nukoHomeSkillClash(homeSkills, before, after);
  if (clash !== null) return yield* failure(clash);
});

/**
 * The names with each one missing under its source saved from the one other source here that has
 * it; refused when several others have it, when a source that may have it can't be read, or when
 * the lookup can't run. Unchanged on a server without the lookup.
 */
export const nukoPlaceToolNames = Effect.fn("Nuko.placeToolNames")(function* (
  names: NukoBotTools,
  bot: Parameters<(typeof NukoBotToolsService.Service)["placeNames"]>[1],
  home: NukoBotProject | undefined,
) {
  const service = yield* Effect.serviceOption(NukoBotToolsService);
  if (Option.isNone(service)) return { tools: names, moved: [], replaced: {}, leftToHome: false };
  const placed = yield* service.value
    .placeNames(names, bot)
    .pipe(
      Effect.mapError(() =>
        failure(
          "Nuko could not look up where these names are on this machine, so it saved none of them. Try again.",
        ),
      ),
    );
  if (placed.refusal !== null) return yield* failure(placed.refusal);
  // A skill found only in the home project comes along by itself, so it is not saved as a pick.
  const fromHome = (from: NukoBotToolRef["from"]) =>
    home !== undefined && from.kind === "project" && nukoSameProject(from.project, home);
  const toHome = placed.moved.filter((one) => one.kind === "skill" && fromHome(one.from));
  const skills = (placed.tools.skills ?? []).filter(
    (ref) => !(fromHome(ref.from) && toHome.some((one) => one.name === ref.name)),
  );
  const { skills: _skills, ...rest } = placed.tools;
  const tools: NukoBotTools = skills.length === 0 ? rest : { ...rest, skills };
  const notKept = (
    given: ReadonlyArray<NukoBotToolRef> | undefined,
    kept: ReadonlyArray<NukoBotToolRef> | undefined,
  ) => (given ?? []).filter((ref) => !(kept ?? []).some((other) => nukoSameToolRef(other, ref)));
  const replacedSkills = notKept(names.skills, tools.skills);
  const replacedServers = notKept(names.mcpServers, tools.mcpServers);
  return {
    tools,
    /** Names as given that were saved from elsewhere or left to the home, so a saved one is stale. */
    replaced: {
      ...(replacedSkills.length === 0 ? {} : { skills: replacedSkills }),
      ...(replacedServers.length === 0 ? {} : { mcpServers: replacedServers }),
    } satisfies NukoBotTools,
    /** Skills were left out because `home` gives them, which holds only while it is the home. */
    leftToHome: toHome.length > 0,
    moved: placed.moved.map((one) =>
      toHome.includes(one)
        ? {
            ...one,
            note: `${one.where}, the Bot's home project. The Bot gets that project's skills without a pick, so it is not saved as one.`,
          }
        : one,
    ),
  };
});

/** Checks for moved names, each saying where it was found. */
export const nukoNoteMovedChecks = (
  checks: ReadonlyArray<NukoBotToolCheck>,
  moved: ReadonlyArray<{
    readonly kind: string;
    readonly name: string;
    readonly from: NukoBotToolRef["from"];
    readonly note: string;
  }>,
): ReadonlyArray<NukoBotToolCheck> =>
  checks.map((check) => {
    const entry = moved.find(
      (one) =>
        one.kind === check.kind &&
        check.from !== undefined &&
        nukoSameToolRef({ name: one.name, from: one.from }, { name: check.name, from: check.from }),
    );
    return entry === undefined ? check : { ...check, detail: `${entry.note} ${check.detail}` };
  });

const ToolsUpdateParameters = Schema.Struct({
  action: Schema.Literals(["check", "add", "remove"]).annotate({
    description:
      "check: see whether each name is on this machine, and what you can pick. add or remove: only when Julio asks, in a turn his own message started.",
  }),
  botThreadId: Schema.optional(
    ThreadId.annotate({
      description:
        "A Bot that reports to you, directly or through others, such as one you just created: change its tools instead of yours.",
    }),
  ),
  ...NukoBotToolNamesParameters,
});

const ToolsUpdateSuccess = Schema.Struct({
  checks: Schema.Array(NukoBotToolCheck),
  /** What a session would show; null when every name is ready. */
  refusal: Schema.NullOr(Schema.String),
  /** The names checked are a change saved for when the Bot's current turn ends. */
  appliesAfterThisTurn: Schema.optional(Schema.Literal(true)),
  /** Only for check: names without descriptions, since a machine can hold hundreds of skills. */
  choices: Schema.optional(
    Schema.Struct({
      skills: Schema.Array(NukoBotToolChoice),
      mcpServers: Schema.Array(NukoBotToolChoice),
    }),
  ),
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotToolsUpdate = Tool.make("t3_bot_tools_update", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Check, add or remove your own skills, MCP servers and secret names, or with botThreadId those of a Bot that reports to you. Its sessions get them on top of this machine's; one missing here is left out, and its turn says so. A name not under the from you gave is saved from the one other place that has it. A change applies once the Bot has no turn running.",
  parameters: ToolsUpdateParameters,
  success: ToolsUpdateSuccess,
})
  .annotate(Tool.Title, "Change a Bot's skills and tools")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const notFromJulio = failure(
  "Only a turn Julio's own message started can change a Bot's skills and tools. Ask Julio, and change them when he says so.",
);

/** Whether `botId` reports to `managerId`, directly or through other Bots. */
const nukoReportsUpTo = Effect.fn("Nuko.reportsUpTo")(function* (
  botId: ThreadId,
  managerId: ThreadId,
  bots: BotService.BotService["Service"],
  threads: ThreadManagementService.ThreadManagementService["Service"],
) {
  const others = yield* bots.otherBots(managerId);
  const shells = yield* Effect.forEach(
    [managerId, ...others.map((other) => other.threadId)],
    (id) => threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
    { concurrency: 8 },
  );
  const roster = shells.filter((shell) => nukoIsBot(shell));
  let current = roster.find((bot) => bot.id === botId);
  for (let step = 0; current !== undefined && step < roster.length; step += 1) {
    const manager = nukoReportsTo(current, roster);
    if (manager?.id === managerId) return true;
    current = manager;
  }
  return false;
});

export const nukoBotToolsUpdateAction = Effect.fn("Nuko.botToolsUpdate")(function* (
  input: typeof ToolsUpdateParameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId)))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot has its own skills and tools.",
    });
  const service = yield* Effect.serviceOption(NukoBotToolsService);
  if (Option.isNone(service))
    return yield* failure("This server can't look up a Bot's skills and tools.");
  const unreadable = () => failure("Your thread could not be read.");
  const targetId = input.botThreadId ?? callerId;
  if (targetId !== callerId && !(yield* nukoReportsUpTo(targetId, callerId, bots, threads)))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Bot ${targetId} does not report to you, so you can't change its tools. Ask Julio to change them on its page.`,
    });

  // A session keeps its tools, so a change waits for the Bot's turn to settle (botHomeMoves.ts).
  const deferred = yield* NukoDeferredBotTools;
  let draft: NukoBotTools | undefined;
  let moved: ReadonlyArray<Parameters<typeof nukoNoteMovedChecks>[1][number]> = [];
  // The tools as the Bot will have them once what waits is saved, for the checks it shows.
  const willHave = threads.getThreadShell(targetId).pipe(
    Effect.map((thread) =>
      thread !== null && nukoIsBot(thread)
        ? nukoToolsWithQueued(thread.botConfig.tools, deferred.queued(targetId))
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (input.action !== "check") {
    const caller = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unreadable));
    if (caller === null || !nukoIsBot(caller)) return yield* unreadable();
    if (caller.activeRunId === null) return yield* notFromJulio;
    const { messages } = yield* threads
      .getThreadRecords(callerId, ["messages"], {
        messageRunIds: [caller.activeRunId],
        messageRoles: ["user"],
      })
      .pipe(Effect.mapError(unreadable));
    if (messages.length === 0 || !messages.every(nukoIsJulioMessage)) return yield* notFromJulio;
    const target =
      targetId === callerId
        ? caller
        : yield* threads.getThreadShell(targetId).pipe(Effect.mapError(unreadable));
    if (target === null || !nukoIsBot(target))
      return yield* failure(`Bot ${targetId} could not be read.`);
    const given = yield* nukoToolNamesFromParameters(scope, input, input.action === "add");
    let edit: NukoBotToolsChange = { remove: given };
    if (input.action === "add") {
      const home = target.botConfig.homeProject;
      const placed = yield* nukoPlaceToolNames(given, { threadId: targetId }, home);
      moved = placed.moved;
      edit = {
        add: placed.tools,
        // A saved pick of a name found elsewhere is the stale one, so it goes in the same save.
        ...(nukoBotToolsEmpty(placed.replaced) ? {} : { remove: placed.replaced }),
        ...(placed.leftToHome ? { whenHome: home ?? null } : {}),
      };
    }
    // Queued before the save is tried, so a turn that ends at any point from here finds it. The
    // save checks it against the Bot as saved then, and a Bot in a turn saves it when that ends.
    const { item, refused } = yield* deferred.request(targetId, edit, callerId, {
      dispatch: threads.dispatch,
      read: threads.getThreadShell(targetId).pipe(
        Effect.map((thread) =>
          thread === null || thread.deletedAt !== null || !nukoIsBot(thread)
            ? null
            : { tools: thread.botConfig.tools, home: thread.botConfig.homeProject },
        ),
        Effect.orElseSucceed(() => undefined),
      ),
      homeSkills: yield* nukoHomeSkillsHere(scope.environmentId),
      tell: nukoToolsRefusalTeller(threads),
    });
    if (refused !== undefined) return yield* failure(refused);
    if (deferred.queued(targetId).includes(item)) draft = (yield* willHave) ?? {};
  } else if (deferred.queued(targetId).length > 0) {
    draft = yield* willHave;
  }

  const inspection = yield* service.value
    .inspect({ threadId: targetId }, draft)
    .pipe(Effect.mapError((error) => failure(error.message)));
  const bare = (choices: ReadonlyArray<NukoBotToolChoice>) =>
    choices.map(({ name, from }) => ({ name, from }));
  return {
    checks: nukoNoteMovedChecks(inspection.checks, moved),
    refusal: inspection.refusal,
    ...(draft === undefined ? {} : { appliesAfterThisTurn: true as const }),
    ...(input.action === "check"
      ? {
          choices: {
            skills: bare(inspection.choices.skills),
            mcpServers: bare(inspection.choices.mcpServers),
          },
        }
      : {}),
  };
});

export const nukoBotToolsUpdateHandler = McpToolAccess.actsAsCaller(nukoBotToolsUpdateAction);
