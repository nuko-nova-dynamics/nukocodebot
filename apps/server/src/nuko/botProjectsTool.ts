import { nukoIsBot } from "@t3tools/contracts";
import {
  CommandId,
  EnvironmentId,
  type NukoBotProject,
  nukoSameProject,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as Project from "../project/ProjectService.ts";
import { nukoIsJulioMessage } from "./botCreateTool.ts";
import { NukoListedProject, makeProjectDescriber } from "./botProjects.ts";

// Not the linked-environment target: these calls stay here and only name where the project is.
const ProjectLocation = {
  projectId: ProjectId.annotate({ description: "From t3_project_list or t3_bot_memory_read." }),
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description:
        "The linked machine the project is on, as for t3_project_list. Omit for this one.",
    }),
  ),
};

const ProjectsUpdateParameters = Schema.Struct({
  action: Schema.Literals(["add", "remove"]),
  ...ProjectLocation,
  botThreadId: Schema.optional(
    ThreadId.annotate({ description: "Chief only: another Bot whose list to change." }),
  ),
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  BotService.BotService,
];

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotProjectsUpdate = Tool.make("t3_bot_projects_update", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description:
    "Add or remove a project on the list of projects you look after, only when Julio asks, in a turn his own message started.",
  parameters: ProjectsUpdateParameters,
  success: Schema.Struct({ projects: Schema.Array(NukoListedProject) }),
})
  .annotate(Tool.Title, "Change a Bot's projects")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const LookupBot = Schema.Struct({
  threadId: ThreadId,
  name: Schema.String,
  title: Schema.optional(Schema.String),
  you: Schema.optional(Schema.Literal(true)),
});

export const NukoBotProjectLookup = Tool.make("t3_bot_project_lookup", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description: "Which of Julio's Bots here look after a project. An empty list means nobody does.",
  parameters: Schema.Struct(ProjectLocation),
  success: Schema.Struct({ bots: Schema.Array(LookupBot) }),
})
  .annotate(Tool.Title, "Who looks after a project")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const notFromJulio = failure(
  "Only a turn Julio's own message started can change a Bot's projects. Ask Julio, and change it when he says so.",
);

const notABot = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Only a Bot has a list of projects.",
});

/** The calling Bot, while it is a live Bot. */
const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) return yield* notABot;
  return { scope, bots, callerId };
});

/**
 * A project on this machine must exist here. One on another machine must be on a linked machine
 * that can read it. Removing never checks, so a stale entry can always go.
 */
export const nukoCheckProjectExists = Effect.fn("Nuko.checkProjectExists")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  project: NukoBotProject,
) {
  if (project.environmentId === scope.environmentId) {
    const projects = yield* Effect.serviceOption(Project.ProjectService);
    if (Option.isNone(projects)) return yield* failure("The projects here could not be read.");
    const found = yield* projects.value
      .getById(project.projectId)
      .pipe(Effect.mapError(() => failure("The projects here could not be read.")));
    if (Option.isNone(found)) {
      return yield* failure(
        `No project ${project.projectId} on this machine. Find it with t3_project_list.`,
      );
    }
    return;
  }
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  if (Option.isNone(forwarding)) {
    return yield* failure(
      "This machine cannot reach other machines, so it cannot add that project.",
    );
  }
  const { links } = yield* forwarding.value.links(scope);
  if (!links.some((link) => link.environmentId === project.environmentId)) {
    return yield* failure(
      `No linked machine ${project.environmentId}. See t3_environment_links for the machines you can reach.`,
    );
  }
  yield* forwarding.value
    .call(scope, ProjectToolkit.tools.t3_project_read, project.environmentId, {
      projectId: project.projectId,
    })
    .pipe(
      Effect.mapError((cause) =>
        failure(
          `Could not find project ${project.projectId} on machine ${project.environmentId}: ${cause.message}`,
        ),
      ),
    );
});

export const nukoBotProjectsUpdateHandler = McpToolAccess.actsAsCaller(
  (input: typeof ProjectsUpdateParameters.Type) =>
    Effect.gen(function* () {
      const { scope, bots, callerId } = yield* callerBot;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const unreadable = () => failure("The Bots could not be read.");
      const caller = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unreadable));
      if (caller === null) return yield* unreadable();
      if (caller.activeRunId === null) return yield* notFromJulio;
      const { messages } = yield* threads
        .getThreadRecords(callerId, ["messages"], {
          messageRunIds: [caller.activeRunId],
          messageRoles: ["user"],
        })
        .pipe(Effect.mapError(unreadable));
      if (messages.length === 0 || !messages.every(nukoIsJulioMessage)) return yield* notFromJulio;

      const targetId = input.botThreadId ?? callerId;
      if (targetId !== callerId) {
        if (!nukoIsBot(caller) || caller.botConfig.chief !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only the chief changes another Bot's projects. Change your own.",
          });
        }
        if (!(yield* bots.isBot(targetId)))
          return yield* failure(`Thread ${targetId} is not a Bot.`);
      }

      const project: NukoBotProject = {
        environmentId: input.environmentId ?? scope.environmentId,
        projectId: input.projectId,
      };
      if (input.action === "add") yield* nukoCheckProjectExists(scope, project);
      const now = yield* Clock.currentTimeMillis;
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`nuko-projects:${caller.activeRunId}:${now}:${input.action}`),
          threadId: targetId,
          nukoBotChain:
            input.action === "add" ? { addProject: project } : { removeProject: project },
        })
        .pipe(Effect.mapError((error) => failure(error.message)));
      const target = yield* threads.getThreadShell(targetId).pipe(Effect.mapError(unreadable));
      const describe = yield* makeProjectDescriber(scope.environmentId);
      return {
        projects: yield* describe(nukoIsBot(target) ? (target.botConfig.projects ?? []) : []),
      };
    }),
);

export const nukoBotProjectLookupHandler = McpToolAccess.readsAsCaller(
  (input: Schema.Schema.Type<typeof NukoBotProjectLookup.parametersSchema>) =>
    Effect.gen(function* () {
      const { scope, bots, callerId } = yield* callerBot;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const project = {
        environmentId: input.environmentId ?? scope.environmentId,
        projectId: input.projectId,
      };
      const roster = [{ threadId: callerId, name: "" }, ...(yield* bots.otherBots(callerId))];
      const found = yield* Effect.forEach(
        roster,
        ({ threadId, name }) =>
          threads.getThreadShell(threadId).pipe(
            Effect.map((shell) => {
              const config = nukoIsBot(shell) ? shell.botConfig : undefined;
              if (!(config?.projects ?? []).some((listed) => nukoSameProject(listed, project)))
                return [];
              return [
                {
                  threadId,
                  name: threadId === callerId ? (shell?.title ?? name) : name,
                  ...(config?.title === undefined ? {} : { title: config.title }),
                  ...(threadId === callerId ? { you: true as const } : {}),
                },
              ];
            }),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 8 },
      );
      return { bots: found.flat() };
    }),
);
