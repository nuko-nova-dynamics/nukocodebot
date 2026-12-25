import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, nukoReportsUpTo } from "@t3tools/contracts/nuko";
import type { NukoBotProject } from "@t3tools/contracts/nuko/botProjects";
import {
  NUKO_BOT_TOOL_SECRETS_MAX,
  NUKO_BOT_TOOL_SERVERS_MAX,
  NUKO_BOT_TOOL_SKILLS_MAX,
  NukoBotSecretName,
  NukoBotToolCheck,
  NukoBotToolChoice,
  type NukoBotToolRef,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoSameToolRef,
} from "@t3tools/contracts/nuko/botTools";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCheckProjectExists } from "../botProjectsTool.ts";
import { nukoNeedsOwnersTurn } from "../answersOwnTurn.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import { nukoSecretsVault } from "../linkedCommandOp.ts";
import * as ReadOutcome from "../readOutcome.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";
import {
  NukoDeferredBotTools,
  nukoHomeSkillsHere,
  nukoToolsRefusalTeller,
  nukoToolsWithQueued,
} from "./deferred.ts";
import { nukoPlaceAdd } from "./place.ts";
import { nukoHomeSkillClash, nukoProjectKey } from "./resolve.ts";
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
    Schema.Array(NukoBotSecretName)
      .check(Schema.isMaxLength(NUKO_BOT_TOOL_SECRETS_MAX))
      .annotate({
        description: `Names, never values, of secrets its servers need as \${NAME}. Each machine reads them from its own 1Password vault ${nukoSecretsVault(process.env)}.`,
      }),
  ),
};

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The names as a Bot stores them. */
export const nukoToolNamesFromParameters = Effect.fn("Nuko.toolNamesFromParameters")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  input: {
    readonly skills?: ReadonlyArray<ToolRefParameter> | undefined;
    readonly mcpServers?: ReadonlyArray<ToolRefParameter> | undefined;
    readonly secrets?: ReadonlyArray<string> | undefined;
  },
) {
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

/**
 * Fails when a name to save still comes from a project that is not on this machine. Checked after
 * placement, so a pick under a deleted project can move to the source that has it in one call.
 */
export const nukoCheckToolProjects = Effect.fn("Nuko.checkToolProjects")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  tools: NukoBotTools,
) {
  const checked = new Set<string>();
  for (const ref of [...(tools.skills ?? []), ...(tools.mcpServers ?? [])]) {
    if (ref.from.kind !== "project" || checked.has(nukoProjectKey(ref.from.project))) continue;
    checked.add(nukoProjectKey(ref.from.project));
    yield* nukoCheckProjectExists(scope, ref.from.project);
  }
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
      "check: see whether each name is on this machine, and what you can pick. add or remove: only when {{owner}} asks, in a turn {{their}} own message started.",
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

const notFromOwner = (...caller: readonly [...Parameters<typeof nukoCallerTurn>]) =>
  nukoNeedsOwnersTurn(
    ...caller,
    renderOwnerText(
      "Only a turn {{owner's}} own message started can change a Bot's skills and tools. Ask {{owner}}, and change them when {{they}} {{verb:says|say}} so.",
    ),
  ).pipe(Effect.flatMap(failure));

/** Whether `botId` reports to `managerId`, directly or through other Bots. */
const reportsUpTo = Effect.fn("Nuko.reportsUpTo")(function* (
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
  return nukoReportsUpTo(botId, managerId, roster);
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
  if (targetId !== callerId && !(yield* reportsUpTo(targetId, callerId, bots, threads)))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Bot ${targetId} does not report to you, so you can't change its tools. Ask ${ownerWords().name} to change them on its page.`,
    });

  // A session keeps its tools, so a change waits for the Bot's turn to settle (botHomeMoves.ts).
  const deferred = yield* NukoDeferredBotTools;
  let draft: NukoBotTools | undefined;
  let moved: ReadonlyArray<Parameters<typeof nukoNoteMovedChecks>[1][number]> = [];
  let stopped: Effect.Effect<void> | undefined;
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
    if (!(yield* nukoCallerTurn(threads, callerId)).byOwner)
      return yield* notFromOwner(threads, callerId);
    const target =
      targetId === callerId
        ? caller
        : yield* threads.getThreadShell(targetId).pipe(Effect.mapError(unreadable));
    if (target === null || !nukoIsBot(target))
      return yield* failure(`Bot ${targetId} could not be read.`);
    const given = yield* nukoToolNamesFromParameters(scope, input);
    let edit: NukoBotToolsChange = { remove: given };
    let asked = {};
    if (input.action === "add") {
      // Placed now against the Bot's staged tools to refuse early and show where each name comes
      // from; the save places again and tells this Bot if that comes out otherwise once this returns.
      const placed = yield* nukoPlaceAdd(
        { threadId: targetId, saved: yield* willHave },
        given,
        target.botConfig.homeProject,
      );
      yield* nukoCheckToolProjects(scope, placed.change.add ?? {});
      moved = placed.moved;
      edit = placed.change;
      asked = { given, nowhere: placed.nowhere };
    }
    // Queued before the save is tried, so a turn that ends at any point from here finds it. The
    // save checks it against the Bot as saved then, and a Bot in a turn saves it when that ends.
    const { item, refused, saved } = yield* deferred.request(targetId, edit, callerId, asked, {
      dispatch: threads.dispatch,
      read: ReadOutcome.fromNullable(
        threads
          .getThreadShell(targetId)
          .pipe(
            Effect.map((thread) =>
              thread === null || thread.deletedAt !== null || !nukoIsBot(thread)
                ? null
                : { tools: thread.botConfig.tools, home: thread.botConfig.homeProject },
            ),
          ),
      ),
      homeSkills: yield* nukoHomeSkillsHere(scope.environmentId),
      tell: nukoToolsRefusalTeller(threads),
      place: (names, home, savedTools) =>
        nukoPlaceAdd({ threadId: targetId, saved: savedTools }, names, home).pipe(
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
      canChange: (requestedBy) =>
        reportsUpTo(targetId, requestedBy, bots, threads).pipe(Effect.orElseSucceed(() => true)),
    });
    if (refused !== undefined) return yield* failure(refused);
    if (saved !== undefined) moved = saved.moved;
    const notice = deferred.noticeFor(targetId, item);
    if (notice !== undefined) stopped = nukoToolsRefusalTeller(threads)(notice);
    if (deferred.queued(targetId).includes(item)) draft = (yield* willHave) ?? {};
  } else if (deferred.queued(targetId).length > 0) {
    draft = yield* willHave;
  }

  const inspection = yield* service.value.inspect({ threadId: targetId }, draft).pipe(
    Effect.mapError((error) => failure(error.message)),
    // Stopped after its save, this call never reports it; the Bot hears it as a notice instead.
    Effect.onInterrupt(() => (stopped === undefined ? Effect.void : stopped)),
  );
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
