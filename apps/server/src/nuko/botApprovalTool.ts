import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { BotThreadWatch, ThreadBotConfig } from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  nukoIsBot,
  NUKO_APPROVAL_QUESTION_MAX_CHARS,
  NUKO_APPROVAL_QUESTIONS_MAX,
  type NukoApprovalQuestion,
} from "@t3tools/contracts/nuko";
import { type NukoApprovalRule, NukoApprovalRuleId } from "@t3tools/contracts/nuko/approvalRules";
import { NukoChatOutputFields } from "@t3tools/contracts/nuko/botChat";
import { NUKO_BOT_PROJECTS_MAX } from "@t3tools/contracts/nuko/botProjects";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as NodeOS from "node:os";

import type { NukoOwnerApprovalAnswer } from "@t3tools/contracts/nuko/botTurnNote";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { assertSameLink } from "../mcp/linkOrigin.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  dispatchFailure,
  loadCaller,
  newCommandId,
} from "../mcp/threadAccess.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import * as Project from "../project/ProjectService.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import {
  type ApprovalAction,
  type ApprovalItem,
  type BotApprovalVerdict,
  classifyBotApproval,
} from "./approvalClassifier.ts";
import { nukoApprovalButton } from "./approvalButton.ts";
import { approvalPathIsUnaliased } from "./approvalPathScope.ts";
import { nukoCachedRuleDecision, type NukoRuleDecision } from "./approvalRules.ts";
import { nukoAsksAbout, nukoChangeApprovalQuestions } from "./approvalQuestions.ts";
import {
  collectAttestedTargets,
  evaluateApprovalTaint,
  extractExternalTargets,
  normalizeApprovalActionFingerprint,
} from "./approvalTaint.ts";
import { nukoBotApprovalCommandId } from "./botChain.ts";
import { nukoBotTurn, nukoIsLinkedWorker } from "./botTurnNote.ts";
import { AnswerSender } from "./questionAnswerPrompt.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { linkedApprovalLock, linkedApprovalQuestion } from "./linkedApprovalQuestions.ts";
import { ownerWords, renderOwnerText } from "./owner.ts";
import {
  bindPluginSecretsToolCall,
  classifyPluginSecretsApproval,
  lookupProjectSecrets,
  parsePluginSecretsPrompt,
  pluginSecretsFingerprint,
  pluginSecretsWasDeclined,
  resolveSecretsEnvProjectTag,
  SECRETS_ENV_ALLOW_ONCE,
  SECRETS_ENV_DONT_ALLOW,
  type DynamicToolItem,
  type ParsedPluginSecretsPrompt,
  type UserInputItem,
} from "./pluginSecretsApproval.ts";

/** A Bot answers one request at a time: never a grant for the session or for good. */
const BotDecision = Schema.Literals(["accept", "decline"]);
type BotDecision = typeof BotDecision.Type;
const TASK_MAX_CHARS = 1_500;
const ACTION_MAX_CHARS = 4_000;

const Approval = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  environmentId: Schema.optional(EnvironmentId),
  task: Schema.optional(Schema.String),
  requestId: RuntimeRequestId,
  kind: ProviderRequestKind,
  action: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  decisions: Schema.Array(BotDecision),
  feedback: Schema.Boolean,
  onlyOwner: Schema.optional(Schema.String),
  forOwner: Schema.optional(Schema.String),
  askedOwner: Schema.optional(Schema.String),
  /**
   * The same three fields under the names a linked worker sent before they were renamed. A Bot
   * reads them through `withOwnerKeys`, so an upgraded Bot keeps an older worker's owner-only
   * reasons. Remove once every linked machine runs a build with the new names.
   */
  onlyJulio: Schema.optional(Schema.String),
  forJulio: Schema.optional(Schema.String),
  askedJulio: Schema.optional(Schema.String),
  outsideOnlyTargets: Schema.optional(Schema.Array(Schema.String)),
});
type Approval = typeof Approval.Type;

/** An approval from a linked worker, with fields under their old names moved to the new ones. */
const withOwnerKeys = ({ onlyJulio, forJulio, askedJulio, ...approval }: Approval): Approval => {
  const onlyOwner = approval.onlyOwner ?? onlyJulio;
  const forOwner = approval.forOwner ?? forJulio;
  const askedOwner = approval.askedOwner ?? askedJulio;
  return {
    ...approval,
    ...(onlyOwner === undefined ? {} : { onlyOwner }),
    ...(forOwner === undefined ? {} : { forOwner }),
    ...(askedOwner === undefined ? {} : { askedOwner }),
  };
};

const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "respond", "ask"]),
  environmentId: Schema.optional(EnvironmentId),
  threadId: Schema.optional(ThreadId.annotate({ description: "respond, ask: the worker." })),
  requestId: Schema.optional(RuntimeRequestId),
  decision: Schema.optional(BotDecision),
  feedback: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "With decline, when the approval lists feedback: true. What to do instead.",
    }),
  ),
  question: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(NUKO_APPROVAL_QUESTION_MAX_CHARS)).annotate({
      description: "ask: the Yes / No question for {{owner}}, with plain context.",
    }),
  ),
});
type Parameters = typeof Parameters.Type;

type ListResult = {
  readonly autoApproved?: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly requestId: RuntimeRequestId;
    readonly rule: string;
    readonly ruleId: string;
  }>;
};

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotApproval = Tool.make("t3_bot_approval", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    ProjectionStore.ProjectionStoreV2,
    Project.ProjectService,
    ServerConfig.ServerConfig,
    SecureRandom.SecureRandom,
    FileSystem.FileSystem,
  ],
  description:
    "Permission approvals your workers wait on. list: each with its worker, task, action, folder, reason and the decisions you may give. respond: accept or decline one; feedback only with decline where offered. ask: hand one to {{owner}} with your Yes / No question; {{their}} list shows it with Yes and No, and you can no longer accept it.",
  parameters: Parameters,
  success: Schema.Union([
    Schema.Struct({
      approvals: Schema.Array(Approval),
      /** Approved without the Bot by one of the owner's saved Allow rules; nothing left to answer. */
      autoApproved: Schema.optional(
        Schema.Array(
          Schema.Struct({
            threadId: ThreadId,
            title: Schema.String,
            requestId: RuntimeRequestId,
            rule: Schema.String,
            ruleId: NukoApprovalRuleId,
          }),
        ),
      ),
      ...NukoChatOutputFields,
      skippedWorkers: Schema.optional(
        Schema.Array(
          Schema.Struct({
            threadId: ThreadId,
            reason: Schema.String,
          }),
        ),
      ),
    }),
    Schema.Struct({ answered: Schema.Literal(true) }),
    Schema.Struct({ asked: Schema.Literal(true), next: Schema.String }),
  ]),
})
  .annotate(Tool.Title, "Answer a worker's approval")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string, code: OrchestratorMcpFailure["code"] = "invalid_request") =>
  new OrchestratorMcpFailure({ code, message });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(failure(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const isApproval = (request: OrchestrationV2RuntimeRequest) =>
  request.kind !== "user_input" &&
  request.kind !== "dynamic_tool_call" &&
  request.kind !== "auth_refresh";

/** What the Bot may answer, given who the approval belongs to and what the request offers. */
const botDecisions = (
  verdict: BotApprovalVerdict,
  item: Pick<ApprovalItem, "options"> | undefined,
  asked: boolean,
): ReadonlyArray<BotDecision> => {
  if (verdict.kind === "person") return [];
  const offered = (decision: BotDecision) =>
    item?.options === undefined || item.options.some((option) => option.decision === decision);
  const decisions: ReadonlyArray<BotDecision> =
    verdict.kind === "bot" && !asked ? ["accept", "decline"] : ["decline"];
  return decisions.filter(offered);
};

const ownerReason = (verdict: Extract<BotApprovalVerdict, { readonly kind: "owner" }>) =>
  verdict.advice === undefined ? verdict.reason : `${verdict.reason} ${verdict.advice}`;

const supportsFeedback = (request: OrchestrationV2RuntimeRequest) =>
  request.responseCapability.type === "live" &&
  request.responseCapability.supportsFeedback === true;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`;

/** the owner's saved approval rules for one Bot, and the model its rule checks fall back to. */
interface ApprovalRules {
  readonly botId: ThreadId;
  readonly rules: ReadonlyArray<NukoApprovalRule>;
  readonly botModel: ModelSelection;
}

/** The command, or each file the change touches, as the rule check reads it. */
const actionText = (action: ApprovalAction | undefined, item: ApprovalItem | undefined) =>
  action?.type === "command_execution"
    ? action.input
    : action?.type === "file_change"
      ? (action.changes ?? [])
          .map((change) =>
            change.oldPath === undefined
              ? `${change.operation} ${change.path}`
              : `${change.operation} ${change.oldPath} -> ${change.path}`,
          )
          .join("\n")
      : item?.prompt;

const cwdInAction = (action: string | undefined) =>
  action
    ?.split("\n")
    .find((line) => line.startsWith("cwd "))
    ?.slice(4)
    .trim();

/**
 * `questions` with `question` added or replaced. Unchanged when the list is full: an open question
 * is what makes a request the owner's, so none is ever dropped to make room.
 */
const withQuestion = (
  questions: ReadonlyArray<NukoApprovalQuestion>,
  question: NukoApprovalQuestion,
): ReadonlyArray<NukoApprovalQuestion> => {
  const others = questions.filter(
    (open) =>
      open.environmentId !== question.environmentId ||
      open.threadId !== question.threadId ||
      open.requestId !== question.requestId,
  );
  return others.length >= NUKO_APPROVAL_QUESTIONS_MAX ? questions : [...others, question];
};

const tooManyQuestions = () =>
  failure(
    `You have ${NUKO_APPROVAL_QUESTIONS_MAX} approvals waiting on ${ownerWords().name} already. ${renderOwnerText("Wait for {{their}} answers, or decline one, before you ask about another.")}`,
  );

/** The calling thread, while it is a live Bot. */
const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = scope.thread;
  const bots = yield* BotService.BotService;
  if (thread === undefined || thread.subagent === true || !(yield* bots.isBot(thread.threadId))) {
    return yield* failure("Only a Bot answers its workers' approvals.", "capability_denied");
  }
  return thread.threadId;
});

const unreadable = () => failure("The thread could not be read.");

const isWorkerOf = (botId: ThreadId, shell: OrchestrationV2ThreadShell | null) =>
  shell !== null &&
  shell.deletedAt === null &&
  shell.archivedAt === null &&
  shell.id !== botId &&
  !nukoIsBot(shell, true) &&
  shell.groupedUnderThreadId === botId;

/** A thread grouped under this Bot. Never the Bot itself, another Bot, or another Bot's worker. */
const workerOf = Effect.fn("Nuko.approvalWorker")(function* (botId: ThreadId, threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unreadable));
  if (!isWorkerOf(botId, shell)) {
    return yield* failure(
      `Thread ${threadId} is not one of your workers, so its approvals are not yours to answer.`,
      "capability_denied",
    );
  }
  return shell!;
});

const workspaceOf = Effect.fn("Nuko.approvalWorkspace")(function* (
  worker: OrchestrationV2ThreadShell,
) {
  if (worker.worktreePath !== null) return worker.worktreePath;
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(worker.projectId).pipe(Effect.option);
  return Option.isSome(project) && Option.isSome(project.value)
    ? project.value.value.workspaceRoot
    : undefined;
});

const approvalProjects = (
  config: ThreadBotConfig | null | undefined,
  environmentId: EnvironmentId,
) =>
  config?.actsForMe === true
    ? (config.projects ?? [])
        .filter((entry) => entry.environmentId === environmentId)
        .map(({ projectId }) => projectId)
    : undefined;

/** Every project this Bot owns on `environmentId` (listed projects + homeProject). */
const ownedProjects = (
  config: ThreadBotConfig | null | undefined,
  environmentId: EnvironmentId,
): ReadonlyArray<ProjectId> => {
  const ids = new Set<ProjectId>();
  for (const entry of config?.projects ?? []) {
    if (entry.environmentId === environmentId) ids.add(entry.projectId);
  }
  if (config?.homeProject?.environmentId === environmentId) {
    ids.add(config.homeProject.projectId);
  }
  return [...ids];
};

const localApprovalProjects = (config: ThreadBotConfig | null | undefined) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.map(({ environmentId }) => approvalProjects(config, environmentId)),
  );

const localOwnedProjects = (config: ThreadBotConfig | null | undefined) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.map(({ environmentId }) => ownedProjects(config, environmentId)),
  );

const pluginSecretsActionText = (parsed: ParsedPluginSecretsPrompt): string =>
  parsed.operation === "run_with_secrets" ? parsed.command : `write ${parsed.file}`;

const pluginSecretsKind = (parsed: ParsedPluginSecretsPrompt): ProviderRequestKind =>
  parsed.operation === "write_secrets_file" ? "file-change" : "command";

const pluginSecretsReason = (parsed: ParsedPluginSecretsPrompt): string =>
  `Use secrets: ${parsed.secretNames.join(", ")}`;

/**
 * Whether a local worker has recorded launch provenance from `botId` (not a user thread or
 * another Bot's worker merely grouped under `botId` in the UI).
 */
const isLocalWorkerLaunchedByBot = Effect.fn("Nuko.isLocalWorkerLaunchedByBot")(function* (
  botId: ThreadId,
  worker: OrchestrationV2ThreadShell,
) {
  if (worker.lineage.parentThreadId === botId) return true;
  if (worker.createdBy !== "agent" || worker.creationSource !== "mcp") return false;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { messages } = yield* threads
    .getThreadRecords(worker.id, ["messages"], { messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  const first = messages.reduce<(typeof messages)[number] | undefined>(
    (earliest, message) =>
      earliest === undefined || message.createdAt < earliest.createdAt ? message : earliest,
    undefined,
  );
  return first?.senderThreadId === botId;
});

/**
 * Pending approvals on a worker with their paired tool call. Also includes live `secrets-env`
 * plugin prompts bound to an active `mcp__secrets-env__*` tool call and classified against the
 * Bot's project secrets and account/auth/billing/production guards.
 */
const pendingApprovals = Effect.fn("Nuko.pendingApprovals")(function* (
  worker: OrchestrationV2ThreadShell,
  approvalProjectIds: ReadonlyArray<ProjectId> | undefined,
  botId?: ThreadId,
  extraAttestedTargets?: ReadonlyArray<string>,
  rules?: ApprovalRules,
  options?: {
    readonly botProjectIds?: ReadonlyArray<ProjectId> | undefined;
    readonly launchedByBot?: boolean | undefined;
    readonly freshSecretsLookup?: boolean | undefined;
  },
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const ref = { projectId: worker.projectId, threadId: worker.id };
  const records = yield* threads
    .getProjectThreadRecords(ref, ["runtimeRequests", "turnItems"], {
      turnItemTypes: ["approval_request", "user_input_request", "dynamic_tool"],
    })
    .pipe(Effect.mapError(unreadable));
  const workspace = yield* workspaceOf(worker);
  const home = NodeOS.homedir();
  const dynamicTools = records.turnItems.filter(
    (item): item is DynamicToolItem => item.type === "dynamic_tool",
  );
  const pending = records.runtimeRequests.flatMap((request) => {
    if (request.status !== "pending") return [];
    if (isApproval(request)) {
      return [
        {
          request,
          item: records.turnItems.findLast(
            (item): item is ApprovalItem =>
              item.type === "approval_request" && item.requestId === request.id,
          ),
          pluginSecrets: undefined as ParsedPluginSecretsPrompt | undefined,
        },
      ];
    }
    if (request.kind === "user_input") {
      const userInputItem = records.turnItems.findLast(
        (item): item is UserInputItem =>
          item.type === "user_input_request" && item.requestId === request.id,
      );
      const parsed = parsePluginSecretsPrompt(request, userInputItem);
      const bound =
        parsed === undefined
          ? undefined
          : bindPluginSecretsToolCall(parsed, dynamicTools, {
              runId: userInputItem?.runId ?? null,
              providerTurnId: userInputItem?.providerTurnId ?? null,
              workspace,
              home,
            });
      if (bound !== undefined) {
        return [
          {
            request,
            item: undefined as ApprovalItem | undefined,
            pluginSecrets: bound,
          },
        ];
      }
    }
    return [];
  });
  if (pending.length === 0) return [];
  const declined = records.runtimeRequests
    .filter(
      (request) =>
        request.status === "resolved" &&
        (request.decision === "decline" || request.decision === "cancel") &&
        isApproval(request),
    )
    .map((request) => ({
      request,
      item: records.turnItems.findLast(
        (item): item is ApprovalItem =>
          item.type === "approval_request" && item.requestId === request.id,
      ),
    }));
  const declinedPluginSecrets = new Set<string>();
  for (const request of records.runtimeRequests) {
    if (request.status !== "resolved" || request.kind !== "user_input") continue;
    const userInputItem = records.turnItems.findLast(
      (item): item is UserInputItem =>
        item.type === "user_input_request" && item.requestId === request.id,
    );
    if (!pluginSecretsWasDeclined(userInputItem)) continue;
    const parsed = parsePluginSecretsPrompt(
      {
        ...request,
        status: "pending",
        responseCapability: { type: "live", providerSessionId: "x" as never },
      },
      userInputItem,
    );
    if (parsed !== undefined) {
      const bound =
        bindPluginSecretsToolCall(parsed, dynamicTools, {
          runId: userInputItem?.runId ?? null,
          providerTurnId: userInputItem?.providerTurnId ?? null,
          workspace,
          home,
          allowCompleted: true,
        }) ?? parsed;
      declinedPluginSecrets.add(pluginSecretsFingerprint(bound));
    }
  }
  const runIds = [
    ...new Set(
      [...pending, ...declined].flatMap(({ item }) => (item?.runId == null ? [] : [item.runId])),
    ),
  ];
  const actions =
    runIds.length === 0
      ? []
      : (yield* threads
          .getProjectThreadRecords(ref, ["turnItems"], {
            turnItemTypes: ["command_execution", "file_change"],
            turnItemRunIds: runIds,
          })
          .pipe(Effect.mapError(unreadable))).turnItems.filter(
          (item): item is ApprovalAction =>
            item.type === "command_execution" || item.type === "file_change",
        );
  const matchAction = (item: ApprovalItem | undefined) => {
    const native = item?.nativeItemRef;
    return native == null
      ? undefined
      : actions.findLast(
          (candidate) =>
            candidate.providerTurnId === item!.providerTurnId &&
            candidate.nativeItemRef?.driver === native.driver &&
            candidate.nativeItemRef.nativeId === native.nativeId,
        );
  };
  const deniedFingerprints = new Set<string>();
  for (const { request, item } of declined) {
    const fp = normalizeApprovalActionFingerprint(request.kind, matchAction(item), item, {
      workspace,
      home,
    });
    if (fp !== undefined) deniedFingerprints.add(fp);
  }
  const { baseDir, secretsDir, stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Effect.serviceOption(Path.Path);
  const scratchRoot =
    path._tag === "Some" ? scratchFolderRoot(baseDir, path.value) : `${baseDir}/scratch`;
  const ownScratch =
    worker.worktreePath !== null &&
    worker.worktreePath.startsWith(`${scratchRoot}/`) &&
    !worker.worktreePath.slice(scratchRoot.length + 1).includes("/")
      ? [worker.worktreePath]
      : [];
  const projects = yield* Project.ProjectService;
  const projectRoots = yield* Effect.forEach(approvalProjectIds ?? [], (id) =>
    projects.getById(id).pipe(Effect.orElseSucceed(Option.none)),
  );
  const roots = projectRoots.flatMap((project) =>
    Option.isSome(project) &&
    project.value.workspaceRoot !== scratchRoot &&
    !project.value.workspaceRoot.startsWith(`${scratchRoot}/`)
      ? [project.value.workspaceRoot]
      : [],
  );
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  let cachedOwnerTexts: ReadonlyArray<string> | undefined;
  const loadOwnerTexts = Effect.fnUntraced(function* () {
    if (cachedOwnerTexts !== undefined) return cachedOwnerTexts;
    const sources = botId === undefined ? [worker.id] : [botId, worker.id];
    const texts: string[] = [];
    for (const threadId of sources) {
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
        .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
      for (const message of messages) {
        if (nukoIsOwnerMessage(message)) texts.push(message.text);
      }
    }
    cachedOwnerTexts = texts;
    return texts;
  });
  const hasPluginSecrets = pending.some((entry) => entry.pluginSecrets !== undefined);
  const launchedByBot =
    options?.launchedByBot !== undefined
      ? options.launchedByBot
      : hasPluginSecrets && botId !== undefined
        ? yield* isLocalWorkerLaunchedByBot(botId, worker)
        : false;
  const workerProject = hasPluginSecrets
    ? yield* projects.getById(worker.projectId).pipe(Effect.orElseSucceed(Option.none))
    : Option.none();
  const workerProjectTagResult = Option.isSome(workerProject)
    ? resolveSecretsEnvProjectTag(workerProject.value.workspaceRoot, workspace)
    : ({ ok: false, reason: "missing" } as const);
  const workerProjectTag = workerProjectTagResult.ok ? workerProjectTagResult.tag : undefined;
  const projectCheckoutMismatch =
    !workerProjectTagResult.ok && workerProjectTagResult.reason === "checkout_mismatch";
  const workerInBotProjects = (options?.botProjectIds ?? approvalProjectIds ?? []).includes(
    worker.projectId,
  );
  const pluginSecretsWanted = hasPluginSecrets
    ? [...new Set(pending.flatMap((entry) => entry.pluginSecrets?.secretNames ?? []))]
    : [];
  const projectSecretsLookup =
    hasPluginSecrets && launchedByBot && workerInBotProjects && pluginSecretsWanted.length > 0
      ? yield* lookupProjectSecrets(
          workerProjectTag,
          pluginSecretsWanted,
          options?.freshSecretsLookup === true ? { fresh: true } : undefined,
        )
      : ({ ok: false } as const);
  return yield* Effect.forEach(
    pending,
    Effect.fnUntraced(function* ({ request, item, pluginSecrets }) {
      if (pluginSecrets !== undefined) {
        const checkedPaths = new Set<string>();
        let verdict: BotApprovalVerdict = classifyPluginSecretsApproval({
          parsed: pluginSecrets,
          workspace,
          home,
          secretsPaths: [secretsDir],
          statePaths: [stateDir],
          appHome: baseDir,
          worktreesDir,
          inspectPath: (targetPath) => {
            checkedPaths.add(targetPath);
          },
          launchedByBot,
          workerInBotProjects,
          projectCheckoutMismatch,
          projectSecrets: projectSecretsLookup,
        });
        if (verdict.kind === "bot" && checkedPaths.size > 0) {
          const verified =
            fs._tag === "Some"
              ? yield* Effect.forEach(
                  checkedPaths,
                  (targetPath) => approvalPathIsUnaliased(fs.value, targetPath),
                  { concurrency: 4 },
                )
              : [];
          if (verified.includes(false) || fs._tag === "None") {
            verdict = {
              kind: "owner",
              reason: "The server could not verify the approval's paths.",
            };
          }
        }
        if (
          verdict.kind === "bot" &&
          declinedPluginSecrets.has(pluginSecretsFingerprint(pluginSecrets))
        ) {
          verdict = {
            kind: "owner",
            reason: "This secrets action was already declined earlier in this worker.",
          };
        }
        let rule: NukoRuleDecision = { kind: "none" };
        if (verdict.kind === "bot" && rules !== undefined && rules.rules.length > 0) {
          rule = yield* nukoCachedRuleDecision(
            { botId: rules.botId, threadId: worker.id, requestId: request.id },
            rules.rules,
            {
              requestKind: pluginSecretsKind(pluginSecrets),
              worker: worker.title,
              action: pluginSecretsActionText(pluginSecrets),
              cwd:
                (pluginSecrets.operation === "run_with_secrets" ? pluginSecrets.cwd : undefined) ??
                workspace,
              reason: pluginSecretsReason(pluginSecrets),
            },
            rules.botModel,
          );
          if (rule.kind === "ask") verdict = { kind: "owner", reason: rule.reason };
          // Never auto-approve secrets via an Allow rule; the Bot reviews each use.
          if (rule.kind === "allow") rule = { kind: "none" };
        }
        return {
          request,
          item,
          action: undefined as ApprovalAction | undefined,
          pluginSecrets,
          workspace,
          verdict,
          outsideOnlyTargets: [] as ReadonlyArray<string>,
          rule,
        };
      }
      const action = matchAction(item);
      const checkedPaths = new Set<string>();
      let verdict: BotApprovalVerdict = classifyBotApproval({
        request,
        item,
        action,
        workspace,
        home,
        secretsPaths: [secretsDir],
        actsForMe: approvalProjectIds !== undefined,
        projectRoots: roots,
        privateRoots: ownScratch,
        statePaths: [stateDir],
        appHome: baseDir,
        inspectPath: (path) => {
          checkedPaths.add(path);
        },
      });
      if (verdict.kind === "bot") {
        const verified =
          fs._tag === "Some"
            ? yield* Effect.forEach(
                checkedPaths,
                (path) => approvalPathIsUnaliased(fs.value, path),
                { concurrency: 4 },
              )
            : [];
        if (verified.includes(false) || (fs._tag === "None" && verdict.needsAuthority))
          verdict = { kind: "owner", reason: "The server could not verify the approval's paths." };
      }
      let outsideTargets: ReadonlyArray<string> = [];
      if (verdict.kind === "bot") {
        const ownerTexts = extractExternalTargets(action).length > 0 ? yield* loadOwnerTexts() : [];
        const taint = evaluateApprovalTaint({
          kind: request.kind,
          action,
          item,
          workspace,
          home,
          deniedFingerprints,
          ownerTexts,
          extraAttestedTargets,
        });
        outsideTargets = taint.outsideOnlyTargets;
        if (taint.escalate && taint.reason !== undefined) {
          verdict = { kind: "owner", reason: taint.reason };
        }
      }
      // the owner's rules come last, and only for what every check above left to the Bot: Ask-first
      // makes it his, Allow lets the server approve it. They never reopen a gate.
      let rule: NukoRuleDecision = { kind: "none" };
      if (verdict.kind === "bot" && rules !== undefined && rules.rules.length > 0) {
        rule = yield* nukoCachedRuleDecision(
          { botId: rules.botId, threadId: worker.id, requestId: request.id },
          rules.rules,
          {
            requestKind: item?.requestKind ?? request.kind,
            worker: worker.title,
            action: actionText(action, item),
            cwd: cwdInAction(item?.prompt) ?? workspace,
            reason: item?.reason,
          },
          rules.botModel,
        );
        if (rule.kind === "ask") verdict = { kind: "owner", reason: rule.reason };
      }
      return {
        request,
        item,
        action,
        pluginSecrets: undefined as ParsedPluginSecretsPrompt | undefined,
        workspace,
        verdict,
        outsideOnlyTargets: outsideTargets,
        rule,
      };
    }),
  );
});

const botConfig = Effect.fn("Nuko.approvingBotConfig")(function* (botId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const bot = yield* threads.getThreadShell(botId).pipe(Effect.mapError(unreadable));
  return nukoIsBot(bot) ? bot.botConfig : undefined;
});

/** The Bot's rules, or undefined when it has none, so no rule check runs. */
const rulesFor = Effect.fn("Nuko.approvalRules")(function* (botId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const bot = yield* threads.getThreadShell(botId).pipe(Effect.mapError(unreadable));
  if (!nukoIsBot(bot)) return undefined;
  const rules = bot.botConfig.approvalRules ?? [];
  return rules.length === 0
    ? undefined
    : ({ botId, rules, botModel: bot.modelSelection } satisfies ApprovalRules);
});

/**
 * The calling Bot's mode limit when it could answer this worker's approval itself, with the
 * checks McpToolAccess.writesThreads makes for respond; undefined when it could not.
 */
const callerAnswerLimit = Effect.fn("Nuko.approvalCallerAnswerLimit")(
  function* (worker: OrchestrationV2ThreadShell) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.client?.access === "read-only") return undefined;
    const caller = yield* loadCaller();
    yield* assertLiveCaller(caller);
    yield* assertTargetWithinLimits(caller.limits, worker, scope.client);
    yield* assertSameLink(caller, worker);
    return caller.limits;
  },
  Effect.orElseSucceed(() => undefined),
);

const openQuestions = (botId: ThreadId) =>
  botConfig(botId).pipe(Effect.map((config) => config?.approvalQuestions ?? []));

const saveQuestions = Effect.fn("Nuko.saveApprovalQuestions")(function* (
  botId: ThreadId,
  questions: ReadonlyArray<NukoApprovalQuestion>,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads
    .dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-approval-questions:${yield* newCommandId()}`),
      threadId: botId,
      nukoApprovalQuestions: questions,
    })
    .pipe(Effect.mapError(dispatchFailure));
});

const changeQuestions = (
  botId: ThreadId,
  change: (questions: ReadonlyArray<NukoApprovalQuestion>) => ReadonlyArray<NukoApprovalQuestion>,
) =>
  nukoChangeApprovalQuestions(openQuestions(botId), (next) => saveQuestions(botId, next), change);

const saveQuestionWhileWaiting = Effect.fn("Nuko.saveQuestionWhileWaiting")(function* (
  botId: ThreadId,
  question: NukoApprovalQuestion,
  keepsEarlier: boolean,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  let waiting = false;
  const readWhileLocked = Effect.gen(function* () {
    const onLinkedMachine = question.environmentId !== undefined;
    waiting =
      onLinkedMachine ||
      (yield* store
        .getRuntimeRequest(question.threadId, question.requestId)
        .pipe(Effect.mapError(unreadable)))?.status === "pending";
    return yield* openQuestions(botId);
  });
  const after = yield* nukoChangeApprovalQuestions(
    readWhileLocked,
    (next) => saveQuestions(botId, next),
    (open) =>
      !waiting || (keepsEarlier && open.some(nukoAsksAbout(question)))
        ? open
        : withQuestion(open, question),
  );
  return waiting ? after : undefined;
});

const noLongerWaiting = (threadId: ThreadId, requestId: RuntimeRequestId) =>
  failure(
    `Approval ${requestId} is not pending on thread ${threadId}. It may be answered already; list again.`,
  );

const LONGEST_WAIT_FOR_A_HANGING_AGENT = "20 seconds";

const failUnlessAgentTookAnswer = Effect.fn("Nuko.failUnlessAgentTookAnswer")(function* (
  commandId: CommandId,
  threadId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const taken = yield* threads
    .awaitAnswerTaken(commandId)
    .pipe(Effect.timeoutOption(LONGEST_WAIT_FOR_A_HANGING_AGENT));
  if (Option.getOrElse(taken, () => false)) return;
  return yield* failure(
    `Your answer is saved, but the worker's agent has not taken it, so do not count on it. The approval cannot be answered again. Read thread ${threadId} to see where it stands, then tell the worker what to do with t3_thread_send.`,
  );
});

const questionsOfEveryBot = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  return yield* store.listApprovalQuestions().pipe(Effect.mapError(unreadable));
});

const handToOwner = Effect.fn("Nuko.handApprovalToOwner")(function* (
  botId: ThreadId,
  approval: Pick<Approval, "environmentId" | "threadId" | "requestId" | "title"> & {
    readonly action?: string | undefined;
  },
  reason: string,
) {
  const { environmentId, threadId, requestId, title } = approval;
  const action = approval.action?.split("\n")[0]?.trim();
  const question: NukoApprovalQuestion = {
    ...(environmentId === undefined ? {} : { environmentId }),
    threadId,
    requestId,
    question: clip(
      `${title} wants to ${action ? `run \`${action}\`` : "do something"}. ${reason} Allow it? Yes / No`,
      NUKO_APPROVAL_QUESTION_MAX_CHARS - 20,
    ),
    askedAt: DateTime.formatIso(yield* DateTime.now),
  };
  return yield* saveQuestionWhileWaiting(botId, question, true);
});

const firstTask = Effect.fn("Nuko.approvalTask")(function* (worker: OrchestrationV2ThreadShell) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { messages } = yield* threads
    .getThreadRecords(worker.id, ["messages"], { messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  const first = messages.reduce<(typeof messages)[number] | undefined>(
    (earliest, message) =>
      earliest === undefined || message.createdAt < earliest.createdAt ? message : earliest,
    undefined,
  );
  return first === undefined ? undefined : clip(first.text, TASK_MAX_CHARS);
});

const peerCaller = (scope: McpInvocationContext.McpInvocationScope | undefined) => {
  const client = scope?.client;
  return scope?.thread === undefined &&
    client?.linked === true &&
    client.access === "full-access" &&
    client.peerEnvironmentId !== undefined &&
    client.senderThread?.environmentId === client.peerEnvironmentId
    ? client
    : undefined;
};

const PeerParameters = Schema.Struct({
  ...Parameters.fields,
  approvalProjectIds: Schema.optional(
    Schema.Array(ProjectId).check(Schema.isMaxLength(NUKO_BOT_PROJECTS_MAX)),
  ),
  botProjectIds: Schema.optional(
    Schema.Array(ProjectId).check(Schema.isMaxLength(NUKO_BOT_PROJECTS_MAX)),
  ),
  attestedTargets: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(256))).check(
      Schema.isMaxLength(64),
    ),
  ),
});
type PeerParameters = typeof PeerParameters.Type;

export const NukoPeerWorkerApproval = Tool.make("t3_bot_linked_worker_approval", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Project.ProjectService,
    ServerConfig.ServerConfig,
    SecureRandom.SecureRandom,
    Digest.Digest,
    FileSystem.FileSystem,
    Path.Path,
  ],
  description: "Read or answer an approval on a worker your Bot launched over this link.",
  parameters: PeerParameters,
  success: NukoBotApproval.successSchema,
}).annotate(McpSchema.EnabledWhen, () => {
  const fiber = Fiber.getCurrent();
  return (
    peerCaller(
      fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext),
    ) !== undefined
  );
});

const linkedCall = Effect.fn("Nuko.callLinkedWorkerApproval")(function* (
  botId: ThreadId,
  environmentId: EnvironmentId,
  input: Parameters,
) {
  const bots = yield* BotService.BotService;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const forwarding = yield* Effect.serviceOption(PeerForwarding);
  if (Option.isNone(forwarding)) return yield* failure("Linked approvals are unavailable here.");
  const watches = (yield* bots.linkedWatches).get(botId) ?? [];
  const isAskedFor = (watch: BotThreadWatch) =>
    input.threadId === undefined
      ? watch.endedRunId === undefined
      : input.threadId === watch.threadId;
  const targets = watches.flatMap((watch) =>
    "threadId" in watch &&
    watch.environmentId === environmentId &&
    watch.reason === "launched" &&
    isAskedFor(watch)
      ? [watch.threadId]
      : [],
  );
  if (
    input.action !== "list" &&
    (input.threadId === undefined || !targets.includes(input.threadId))
  ) {
    return yield* failure(
      "This Bot has no launch watch for that linked worker.",
      "capability_denied",
    );
  }
  const links = yield* Effect.serviceOption(PeerLinks);
  const link = Option.isNone(links)
    ? Option.none()
    : yield* links.value.get(environmentId).pipe(Effect.orElseSucceed(Option.none));
  const machine = Option.isSome(link) ? link.value.label : environmentId;
  const owner = ownerWords();
  const fallback = `Tell ${owner.name} the approval is waiting on ${machine}, ask ${owner.them} to answer on that worker, and end your turn.`;
  const config = yield* botConfig(botId);
  const approvalProjectIds = approvalProjects(config, environmentId);
  const botProjectIds = ownedProjects(config, environmentId);
  const rules = yield* rulesFor(botId);
  const rulesSignature = (current: ApprovalRules | undefined) =>
    JSON.stringify((current?.rules ?? []).map(({ id, kind, text }) => [id, kind, text]));
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const botMessages = yield* threads
    .getThreadRecords(botId, ["messages"], { messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  // Iterate newest-first so forwarding preserves the 64 most recently attested targets.
  const botOwnerTexts = botMessages.messages
    .filter((message) => nukoIsOwnerMessage(message))
    .map((message) => message.text)
    .toReversed();
  const attestedTargets = [...collectAttestedTargets(botOwnerTexts)]
    .filter((target) => target.length > 0 && target.length <= 254)
    .slice(0, 64);
  const sendWith = (
    threadId: ThreadId,
    payload: Parameters,
    overrideProjects?: {
      readonly approvalProjectIds: ReadonlyArray<ProjectId> | undefined;
      readonly botProjectIds: ReadonlyArray<ProjectId>;
    },
  ) => {
    const effectiveApprovalProjects =
      overrideProjects !== undefined ? overrideProjects.approvalProjectIds : approvalProjectIds;
    const effectiveBotProjects =
      overrideProjects !== undefined ? overrideProjects.botProjectIds : botProjectIds;
    return forwarding.value
      .call(scope, NukoPeerWorkerApproval, environmentId, {
        ...payload,
        threadId,
        ...(effectiveApprovalProjects === undefined || effectiveApprovalProjects.length === 0
          ? {}
          : { approvalProjectIds: effectiveApprovalProjects }),
        ...(effectiveBotProjects.length === 0 ? {} : { botProjectIds: effectiveBotProjects }),
        ...(attestedTargets.length === 0 ? {} : { attestedTargets }),
      })
      .pipe(
        Effect.mapError((error) =>
          error.code === "orchestration_error" ||
          error.message.includes(NukoPeerWorkerApproval.name)
            ? failure(`${error.message} ${fallback}`, error.code)
            : error,
        ),
      );
  };
  const send = (threadId: ThreadId) => sendWith(threadId, input);
  const handRefusedToOwner = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const listed = yield* sendWith(threadId, { action: "list", environmentId, threadId });
    if (!("approvals" in listed)) return;
    const refused = listed.approvals
      .map(withOwnerKeys)
      .find((approval) => approval.requestId === requestId);
    if (refused?.askedOwner === undefined) return;
    yield* handToOwner(
      botId,
      { ...refused, environmentId },
      refused.onlyOwner ?? refused.askedOwner,
    );
  });
  const evaluateLinkedRule = (currentRules: ApprovalRules, approval: Approval) => {
    if (approval.action !== undefined && /\u2026 \(\d+ more characters\)$/u.test(approval.action)) {
      return Effect.succeed({
        kind: "ask",
        reason: "The action was clipped before rule evaluation and cannot be checked in full.",
      } satisfies NukoRuleDecision);
    }
    return nukoCachedRuleDecision(
      { botId: currentRules.botId, threadId: approval.threadId, requestId: approval.requestId },
      currentRules.rules,
      {
        requestKind: approval.kind,
        worker: approval.title,
        action: approval.action,
        cwd: approval.cwd,
        reason: approval.reason,
      },
      currentRules.botModel,
    );
  };
  if (input.action !== "list") {
    if (input.action === "ask") {
      const requestId = yield* required(input.requestId, "requestId");
      const question = yield* required(input.question, "question");
      const askedAt = DateTime.formatIso(yield* DateTime.now);
      const reservation = {
        environmentId,
        threadId: input.threadId!,
        requestId,
        question,
        askedAt,
      };
      const matches = (open: NukoApprovalQuestion) =>
        open.environmentId === environmentId &&
        open.threadId === reservation.threadId &&
        open.requestId === requestId;
      const after = yield* changeQuestions(botId, (open) =>
        open.some(matches) ? open : withQuestion(open, reservation),
      );
      const saved = after.find(matches);
      if (saved === undefined) return yield* tooManyQuestions();
      const result = yield* send(reservation.threadId);
      return "asked" in result ? { ...result, next: fallback } : result;
    }
    if (input.action === "respond" && input.decision === "accept") {
      const requestId = yield* required(input.requestId, "requestId");
      const open = yield* openQuestions(botId);
      if (
        open.some(
          (question) =>
            question.environmentId === environmentId &&
            question.threadId === input.threadId &&
            question.requestId === requestId,
        )
      ) {
        return yield* failure(
          renderOwnerText(
            "You asked {{owner}} about this approval, so only {{they}} can accept it. Wait for {{their}} answer, or decline it with what {{they}} said.",
          ),
          "capability_denied",
        );
      }
      if (rules !== undefined && rules.rules.length > 0) {
        const beforeSig = rulesSignature(rules);
        const listed = yield* sendWith(input.threadId!, {
          action: "list",
          environmentId,
          threadId: input.threadId,
        });
        const matched =
          "approvals" in listed
            ? listed.approvals
                .map(withOwnerKeys)
                .find((approval) => approval.requestId === requestId)
            : undefined;
        if (
          matched !== undefined &&
          matched.onlyOwner === undefined &&
          matched.forOwner === undefined
        ) {
          const rule = yield* evaluateLinkedRule(rules, matched);
          if (rule.kind === "ask") {
            yield* handToOwner(botId, { ...matched, environmentId }, rule.reason);
            return yield* failure(rule.reason, "capability_denied");
          }
        }
        const latestRules = yield* rulesFor(botId);
        if (rulesSignature(latestRules) !== beforeSig) {
          return yield* failure(
            renderOwnerText(
              "{{Owner}} changed {{their}} approval rules before this was applied. List the approvals again.",
            ),
            "capability_denied",
          );
        }
      }
      // Re-read current Bot project membership right before forwarding accept so a project
      // removed during list or rule checks cannot be authorized with stale membership.
      const latestConfig = yield* botConfig(botId);
      const result = yield* sendWith(input.threadId!, input, {
        approvalProjectIds: approvalProjects(latestConfig, environmentId),
        botProjectIds: ownedProjects(latestConfig, environmentId),
      }).pipe(
        Effect.tapError((error) =>
          error.code === "capability_denied"
            ? handRefusedToOwner(input.threadId!, requestId).pipe(Effect.ignore({ log: true }))
            : Effect.void,
        ),
      );
      yield* changeQuestions(botId, (open) =>
        open.filter(
          (question) =>
            question.environmentId !== environmentId ||
            question.threadId !== input.threadId ||
            question.requestId !== input.requestId,
        ),
      );
      return result;
    }
    const result = yield* send(input.threadId!);
    yield* changeQuestions(botId, (open) =>
      open.filter(
        (question) =>
          question.environmentId !== environmentId ||
          question.threadId !== input.threadId ||
          question.requestId !== input.requestId,
      ),
    );
    return result;
  }
  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const pages = yield* Effect.forEach(
    targets,
    (threadId) =>
      send(threadId).pipe(
        Effect.result,
        Effect.map((page) => ({ threadId, page })),
      ),
    { concurrency: 4 },
  );
  const approvals: Array<Approval> = [];
  const skippedWorkers: Array<{ threadId: ThreadId; reason: string }> = [];
  const checked = new Set<ThreadId>();
  for (const { threadId, page } of pages) {
    if (page._tag === "Failure") {
      skippedWorkers.push({ threadId, reason: page.failure.message });
    } else if ("approvals" in page.success) {
      checked.add(threadId);
      for (const rawApproval of page.success.approvals) {
        let approval: Approval = { ...withOwnerKeys(rawApproval), environmentId };
        if (
          rules !== undefined &&
          rules.rules.length > 0 &&
          approval.onlyOwner === undefined &&
          approval.forOwner === undefined &&
          approval.askedOwner === undefined &&
          approval.decisions.includes("accept")
        ) {
          const rule = yield* evaluateLinkedRule(rules, approval);
          if (rule.kind === "ask") {
            approval = {
              ...approval,
              decisions: approval.decisions.filter((decision) => decision !== "accept"),
              onlyOwner: rule.reason,
            };
          }
        }
        approvals.push(approval);
      }
    }
  }
  const result = { approvals, ...(skippedWorkers.length === 0 ? {} : { skippedWorkers }) };
  const live = new Set(approvals.map((approval) => `${approval.threadId}\n${approval.requestId}`));
  yield* changeQuestions(botId, (open) =>
    open.filter(
      (question) =>
        question.environmentId !== environmentId ||
        question.askedAt >= startedAt ||
        !checked.has(question.threadId) ||
        live.has(`${question.threadId}\n${question.requestId}`),
    ),
  );
  return result;
});

const peerWorker = Effect.fn("Nuko.peerApprovalWorker")(function* (threadId: ThreadId) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const client = peerCaller(scope);
  const denied = () =>
    failure(
      "Only the Bot that launched this worker over this link can answer its approvals.",
      "capability_denied",
    );
  if (client === undefined) return yield* denied();
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const worker = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unreadable));
  if (
    worker === null ||
    worker.deletedAt !== null ||
    worker.archivedAt !== null ||
    !(yield* nukoIsLinkedWorker(threads, worker, scope))
  )
    return yield* denied();
  return worker;
});

const list = Effect.fn("Nuko.listWorkerApprovals")(function* (input?: Parameters) {
  const botId = yield* callerBot;
  if (input?.environmentId !== undefined) {
    const result = yield* linkedCall(botId, input.environmentId, input);
    if ("approvals" in result) return result;
    return yield* failure(
      "The linked server did not return its approval list.",
      "orchestration_error",
    );
  }
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workerIds = yield* store.listGroupedWorkerIds(botId).pipe(Effect.mapError(unreadable));
  const config = yield* botConfig(botId);
  const projectIds = yield* localApprovalProjects(config);
  const ownedProjectIds = yield* localOwnedProjects(config);
  const rules = yield* rulesFor(botId);
  const questions = yield* questionsOfEveryBot;
  const approvals: Array<Approval> = [];
  const acceptedByRule: Array<
    NonNullable<ListResult["autoApproved"]>[number] & { readonly commandId: CommandId }
  > = [];
  const random = yield* SecureRandom.SecureRandom;
  for (const workerId of workerIds) {
    const worker = yield* threads.getThreadShell(workerId).pipe(Effect.orElseSucceed(() => null));
    if (!isWorkerOf(botId, worker) || worker!.pendingRuntimeRequest === null) continue;
    const pending = yield* pendingApprovals(worker!, projectIds, botId, undefined, rules, {
      botProjectIds: ownedProjectIds,
    });
    if (pending.length === 0) continue;
    // A worker moved to another Bot while its approvals were read is no longer this Bot's.
    const still = yield* threads.getThreadShell(workerId).pipe(Effect.orElseSucceed(() => null));
    if (!isWorkerOf(botId, still)) continue;
    const task = yield* firstTask(worker!);
    for (const {
      request,
      item,
      action,
      pluginSecrets,
      workspace,
      verdict,
      outsideOnlyTargets,
      rule,
    } of pending) {
      const asksAboutIt = nukoAsksAbout({ threadId: worker!.id, requestId: request.id });
      let asked = questions.find(asksAboutIt)?.question;
      // An Allow rule answers it here, only where the Bot could answer it itself, and the
      // orchestrator checks the modes and the rule set again under its lock. Anything that stops
      // it leaves the approval listed as before.
      const limit =
        pluginSecrets === undefined &&
        rule.kind === "allow" &&
        verdict.kind === "bot" &&
        asked === undefined &&
        botDecisions(verdict, item, false).includes("accept")
          ? yield* callerAnswerLimit(still!)
          : undefined;
      if (rule.kind === "allow" && limit !== undefined) {
        const commandId = nukoBotApprovalCommandId(
          botId,
          yield* random.uuidV4(),
          verdict.kind === "bot" && verdict.needsAuthority === true,
          rules?.rules ?? [],
          rule.rule.id,
        );
        const accepted = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            commandId,
            threadId: worker!.id,
            requestId: request.id,
            decision: "accept",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, limit),
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("Approval rule could not approve; the Bot decides", { cause }).pipe(
                Effect.as(false),
              ),
            ),
          );
        if (accepted) {
          acceptedByRule.push({
            commandId,
            threadId: worker!.id,
            title: worker!.title,
            requestId: request.id,
            rule: rule.rule.text,
            ruleId: rule.rule.id,
          });
          continue;
        }
      }
      // An Ask-first rule hands it to the owner at once, with the rule as the reason.
      if (pluginSecrets === undefined && rule.kind === "ask" && asked === undefined) {
        const saved = yield* handToOwner(
          botId,
          {
            threadId: worker!.id,
            requestId: request.id,
            title: worker!.title,
            action: item?.prompt,
          },
          rule.reason,
        );
        if (saved === undefined) continue;
        asked = saved.find(asksAboutIt)?.question;
      }
      const command =
        pluginSecrets !== undefined
          ? pluginSecretsActionText(pluginSecrets)
          : action?.type === "command_execution"
            ? action.input
            : item?.prompt;
      const cwd =
        pluginSecrets !== undefined
          ? ((pluginSecrets.operation === "run_with_secrets" ? pluginSecrets.cwd : undefined) ??
            workspace)
          : (cwdInAction(item?.prompt) ?? workspace);
      const reason =
        pluginSecrets !== undefined ? pluginSecretsReason(pluginSecrets) : item?.reason;
      approvals.push({
        threadId: worker!.id,
        title: worker!.title,
        ...(task === undefined ? {} : { task }),
        requestId: request.id,
        kind:
          pluginSecrets !== undefined
            ? pluginSecretsKind(pluginSecrets)
            : (item?.requestKind ?? (request.kind as ProviderRequestKind)),
        ...(command === undefined ? {} : { action: clip(command, ACTION_MAX_CHARS) }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(reason === undefined ? {} : { reason }),
        decisions: botDecisions(verdict, item, asked !== undefined),
        feedback:
          pluginSecrets === undefined && verdict.kind !== "person" && supportsFeedback(request),
        ...(verdict.kind === "owner" ? { onlyOwner: ownerReason(verdict) } : {}),
        ...(verdict.kind === "person" ? { forOwner: verdict.reason } : {}),
        ...(asked === undefined ? {} : { askedOwner: asked }),
        ...(outsideOnlyTargets.length === 0 ? {} : { outsideOnlyTargets: [...outsideOnlyTargets] }),
      });
    }
  }
  const [autoApproved, undelivered] = yield* Effect.partition(
    acceptedByRule,
    ({ commandId, ...approval }) =>
      failUnlessAgentTookAnswer(commandId, approval.threadId).pipe(
        Effect.as(approval),
        Effect.mapError(({ message }) => ({ threadId: approval.threadId, reason: message })),
      ),
    { concurrency: "unbounded" },
  );
  // An open question keeps its request the owner's, also once the worker left this Bot, so only an
  // ended request closes it. The wake closes it as it tells the Bot; this clears what a wake missed.
  const missedBefore = (yield* DateTime.now).pipe(DateTime.subtractDuration("1 minute"));
  const ended = yield* Effect.filter(
    (config?.approvalQuestions ?? []).filter((question) => question.environmentId === undefined),
    (question) =>
      store.getRuntimeRequest(question.threadId, question.requestId).pipe(
        Effect.map(
          (request) =>
            request?.status !== "pending" &&
            (request?.resolvedAt == null ||
              DateTime.isLessThanOrEqualTo(request.resolvedAt, missedBefore)),
        ),
        Effect.orElseSucceed(() => false),
      ),
  );
  if (ended.length > 0)
    yield* changeQuestions(botId, (open) =>
      open.filter((question) => !ended.some(nukoAsksAbout(question))),
    );
  return {
    approvals,
    ...(undelivered.length === 0 ? {} : { skippedWorkers: undelivered }),
    ...(autoApproved.length === 0
      ? {}
      : {
          autoApproved,
          nukoChat: {
            kind: "approval_rule" as const,
            approvals: autoApproved.slice(0, 10).map(({ threadId, title, ruleId }) => ({
              threadId,
              title: clip(title, 200),
              ruleId,
            })),
          },
        }),
  };
});

const pendingApproval = Effect.fn("Nuko.pendingWorkerApproval")(function* (
  botId: ThreadId,
  input: Parameters,
) {
  const threadId = yield* required(input.threadId, "threadId");
  const requestId = yield* required(input.requestId, "requestId");
  const worker = yield* workerOf(botId, threadId);
  const config = yield* botConfig(botId);
  const projectIds = yield* localApprovalProjects(config);
  const ownedProjectIds = yield* localOwnedProjects(config);
  const rules = yield* rulesFor(botId);
  const found = (yield* pendingApprovals(worker, projectIds, botId, undefined, rules, {
    botProjectIds: ownedProjectIds,
    freshSecretsLookup: input.action === "respond" && input.decision === "accept",
  })).find(({ request }) => request.id === requestId);
  if (found === undefined) {
    return yield* noLongerWaiting(threadId, requestId);
  }
  return { worker, rules, ...found };
});

const forPerson = (verdict: BotApprovalVerdict) => {
  const owner = ownerWords();
  return failure(
    `This approval is for ${owner.name}: ${verdict.kind === "person" ? verdict.reason : ""} Leave it to ${owner.them}.`,
    "capability_denied",
  );
};

const respond = Effect.fn("Nuko.respondToWorkerApproval")(function* (input: Parameters) {
  const botId = yield* callerBot;
  if (input.environmentId !== undefined)
    return yield* linkedCall(botId, input.environmentId, input);
  const decision = yield* required(input.decision, "decision");
  const { worker, request, item, pluginSecrets, verdict, rules } = yield* pendingApproval(
    botId,
    input,
  );
  if (verdict.kind === "person") return yield* forPerson(verdict);
  const asked = (yield* questionsOfEveryBot).some(
    nukoAsksAbout({ threadId: worker.id, requestId: request.id }),
  );
  if (decision === "accept" && asked) {
    return yield* failure(
      renderOwnerText(
        "{{Owner}} was asked about this approval, so only {{they}} can accept it. Wait for {{their}} answer, or decline it with what {{they}} said.",
      ),
      "capability_denied",
    );
  }
  if (decision === "accept" && verdict.kind === "owner") {
    const owner = ownerWords();
    if (pluginSecrets !== undefined) {
      return yield* failure(
        `Only ${owner.name} can accept this secrets approval. ${verdict.reason} Ask ${owner.them} to answer it directly on the worker thread's card, or decline it.`,
        "capability_denied",
      );
    }
    const after = yield* handToOwner(
      botId,
      {
        threadId: worker.id,
        requestId: request.id,
        title: worker.title,
        action: item?.prompt,
      },
      verdict.reason,
    );
    if (after === undefined) return yield* noLongerWaiting(worker.id, request.id);
    return yield* failure(
      after.some(nukoAsksAbout({ threadId: worker.id, requestId: request.id }))
        ? `Only ${owner.name} can accept this approval. ${verdict.reason} It is ${owner.theirs} now and ${owner.their} list shows it with Yes and No. You may still decline it.`
        : `Only ${owner.name} can accept this approval. ${verdict.reason} It reaches ${owner.their} list on its own; you may still decline it.`,
      "capability_denied",
    );
  }
  if (!botDecisions(verdict, item, asked).includes(decision)) {
    return yield* failure(`This approval does not offer ${decision}.`);
  }
  if (
    input.feedback !== undefined &&
    (pluginSecrets !== undefined || decision !== "decline" || !supportsFeedback(request))
  ) {
    return yield* failure(
      "Feedback goes only with decline, on an approval that lists feedback: true. Tell the worker with t3_thread_send instead.",
    );
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const bot = yield* threads.getThreadShell(botId).pipe(Effect.orElseSucceed(() => null));
  const botTurn = bot === null ? undefined : (yield* nukoBotTurn(threads, bot, true)).nukoBotTurn;
  const sender =
    botTurn === undefined
      ? undefined
      : {
          nukoBotTurn: botTurn,
          senderThreadId: botId,
          ...(pluginSecrets === undefined ? {} : { annotateAnswers: false }),
        };
  // The orchestrator checks again, under the lock grouping changes take, that the worker is still
  // this Bot's and that the owner was not asked before it accepts (botChain.ts).
  const commandId = nukoBotApprovalCommandId(
    botId,
    yield* random.uuidV4(),
    verdict.kind === "bot" && verdict.needsAuthority === true,
    rules?.rules ?? [],
  );
  yield* threads
    .dispatch({
      type: "runtime-request.respond",
      commandId,
      threadId: worker.id,
      requestId: request.id,
      ...(pluginSecrets !== undefined
        ? {
            answers: {
              [pluginSecrets.questionId]:
                decision === "accept" ? SECRETS_ENV_ALLOW_ONCE : SECRETS_ENV_DONT_ALLOW,
            },
          }
        : {
            decision,
            ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
          }),
    })
    .pipe(
      (dispatch) =>
        sender === undefined
          ? dispatch
          : dispatch.pipe(Effect.provideService(AnswerSender, sender)),
      Effect.mapError(dispatchFailure),
    );
  yield* changeQuestions(botId, (open) =>
    open.filter(
      (question) => question.environmentId !== undefined || question.requestId !== request.id,
    ),
  );
  yield* failUnlessAgentTookAnswer(commandId, worker.id);
  return { answered: true as const };
});

const ask = Effect.fn("Nuko.askOwnerAboutApproval")(function* (input: Parameters) {
  const botId = yield* callerBot;
  if (input.environmentId !== undefined)
    return yield* linkedCall(botId, input.environmentId, input);
  const question = yield* required(input.question, "question");
  const { worker, request, pluginSecrets, verdict } = yield* pendingApproval(botId, input);
  if (verdict.kind === "person") return yield* forPerson(verdict);
  const askedAt = DateTime.formatIso(yield* DateTime.now);
  const after = yield* saveQuestionWhileWaiting(
    botId,
    { threadId: worker.id, requestId: request.id, question, askedAt },
    false,
  );
  if (after === undefined) return yield* noLongerWaiting(worker.id, request.id);
  if (!after.some(nukoAsksAbout({ threadId: worker.id, requestId: request.id })))
    return yield* tooManyQuestions();
  if (pluginSecrets !== undefined) {
    return {
      asked: true as const,
      next: renderOwnerText(
        "The approval is {{owner's}} now, so you can no longer accept it. This secrets approval is already waiting on the worker thread's card for {{owner}} to answer directly. Tell {{them}} (in your reply, or with send_to_user in a private turn) what the worker needs and end your turn.",
      ),
    };
  }
  return {
    asked: true as const,
    next: renderOwnerText(
      "The approval is {{owner's}} now: {{their}} list shows your question with Yes and No, and you cannot accept it. Tell {{them}} (in your reply, or with send_to_user in a private turn) and end your turn. You are woken when it is answered. If {{they}} {{verb:answers|answer}} you in {{their}} own words, you may decline it with what {{they}} said or tell the worker what to do.",
    ),
  };
});

/** The actions without their MCP access checks, for tests. */
export const nukoApprovalActions = { list, respond, ask };

export const nukoBotApprovalHandler = McpToolAccess.either(
  (input: Parameters) => input.action === "list",
  McpToolAccess.readsAsCaller((input: Parameters) => list(input)),
  McpToolAccess.either(
    (input: Parameters) => input.action === "ask",
    McpToolAccess.actsAsCaller(ask),
    McpToolAccess.writesThreads(
      (input: Parameters) => [input.environmentId === undefined ? input.threadId : undefined],
      respond,
    ),
  ),
);

const linkedHandoffStorageError = () =>
  failure("The linked server could not read or save the approval handoff.", "orchestration_error");

export const pruneLinkedApprovalQuestions = (
  botId: ThreadId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  observed: ReadonlyArray<Pick<NukoApprovalQuestion, "requestId" | "askedAt">>,
  pending: ReadonlySet<RuntimeRequestId>,
) =>
  changeQuestions(botId, (open) =>
    open.filter(
      (question) =>
        question.environmentId !== environmentId ||
        question.threadId !== threadId ||
        !observed.some(
          (previous) =>
            previous.requestId === question.requestId && previous.askedAt === question.askedAt,
        ) ||
        pending.has(question.requestId),
    ),
  );

const passOnOwnersAnswer = Effect.fn("Nuko.passOnOwnersApprovalAnswer")(function* (
  { requestId, decision }: NukoOwnerApprovalAnswer,
  threadId: ThreadId,
  commandId: CommandId,
) {
  const button = yield* nukoApprovalButton(threadId, requestId, decision).pipe(
    Effect.mapError(unreadable),
  );
  if (button === "not-alone")
    return yield* failure("This worker waits for something else too, so only the button counts.");
  if (button === "ended") return yield* failure("This approval is no longer pending.");
  if (button === "hidden") return yield* failure(`This approval does not offer ${decision}.`);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads
    .dispatch({ type: "runtime-request.respond", commandId, threadId, requestId, decision })
    .pipe(Effect.mapError(dispatchFailure));
  const question = yield* linkedApprovalQuestion(threadId, requestId);
  yield* question.clear.pipe(Effect.ignore);
  return { answered: true as const };
});

const peerApprovalActionLocked = Effect.fn("Nuko.handlePeerWorkerApproval")(function* (
  input: PeerParameters,
  commandId: CommandId,
) {
  const worker = yield* peerWorker(yield* required(input.threadId, "threadId"));
  const { client } = yield* McpInvocationContext.McpInvocationContext;
  const ownerAnswer = client?.senderThread?.nukoBotTurn?.ownerApprovalAnswer;
  if (ownerAnswer !== undefined) {
    if (
      input.action !== "respond" ||
      input.requestId !== ownerAnswer.requestId ||
      input.decision !== ownerAnswer.decision
    )
      return yield* failure("The owner answered another approval.", "capability_denied");
    return yield* passOnOwnersAnswer(ownerAnswer, worker.id, commandId);
  }
  const pending = yield* pendingApprovals(
    worker,
    input.approvalProjectIds,
    undefined,
    input.attestedTargets,
    undefined,
    {
      botProjectIds: input.botProjectIds,
      launchedByBot: true,
      freshSecretsLookup: input.action === "respond" && input.decision === "accept",
    },
  );
  if (input.action === "list") {
    const task = yield* firstTask(worker);
    return {
      approvals: yield* Effect.forEach(
        pending,
        Effect.fnUntraced(function* ({
          request,
          item,
          action,
          pluginSecrets,
          workspace,
          verdict,
          outsideOnlyTargets,
        }) {
          const handoff = yield* linkedApprovalQuestion(worker.id, request.id);
          const asked = yield* handoff.read.pipe(Effect.mapError(linkedHandoffStorageError));
          const command =
            pluginSecrets !== undefined
              ? pluginSecretsActionText(pluginSecrets)
              : action?.type === "command_execution"
                ? action.input
                : item?.prompt;
          const cwd =
            pluginSecrets !== undefined
              ? ((pluginSecrets.operation === "run_with_secrets" ? pluginSecrets.cwd : undefined) ??
                workspace)
              : (cwdInAction(item?.prompt) ?? workspace);
          const reason =
            pluginSecrets !== undefined ? pluginSecretsReason(pluginSecrets) : item?.reason;
          return {
            threadId: worker.id,
            title: worker.title,
            ...(task === undefined ? {} : { task }),
            requestId: request.id,
            kind:
              pluginSecrets !== undefined
                ? pluginSecretsKind(pluginSecrets)
                : (item?.requestKind ?? (request.kind as ProviderRequestKind)),
            ...(command === undefined ? {} : { action: clip(command, ACTION_MAX_CHARS) }),
            ...(cwd === undefined ? {} : { cwd }),
            ...(reason === undefined ? {} : { reason }),
            decisions: botDecisions(verdict, item, asked !== undefined),
            ...(asked === undefined ? {} : { askedOwner: asked }),
            feedback:
              pluginSecrets === undefined && verdict.kind !== "person" && supportsFeedback(request),
            ...(verdict.kind === "owner" ? { onlyOwner: ownerReason(verdict) } : {}),
            ...(verdict.kind === "person" ? { forOwner: verdict.reason } : {}),
            ...(outsideOnlyTargets.length === 0
              ? {}
              : { outsideOnlyTargets: [...outsideOnlyTargets] }),
          };
        }),
      ),
    };
  }
  const requestId = yield* required(input.requestId, "requestId");
  const found = pending.find(({ request }) => request.id === requestId);
  if (found === undefined) return yield* failure("This approval is no longer pending.");
  const { request, item, pluginSecrets, verdict } = found;
  if (verdict.kind === "person") return yield* forPerson(verdict);
  const question = yield* linkedApprovalQuestion(worker.id, requestId);
  const asked = yield* question.read.pipe(Effect.mapError(linkedHandoffStorageError));
  if (input.action === "ask") {
    const text = yield* required(input.question, "question");
    if (asked === undefined) {
      yield* question.write(text).pipe(Effect.mapError(linkedHandoffStorageError));
    }
    return {
      asked: true as const,
      next: renderOwnerText(
        "Tell {{owner}} this approval waits on the linked worker, ask {{them}} to answer there, and end your turn.",
      ),
    };
  }
  const decision = yield* required(input.decision, "decision");
  if (decision === "accept" && asked !== undefined)
    return yield* failure(`You handed this approval to ${ownerWords().name}.`, "capability_denied");
  if (decision === "accept" && verdict.kind === "owner") {
    yield* question.write(verdict.reason).pipe(Effect.mapError(linkedHandoffStorageError));
    return yield* failure(verdict.reason, "capability_denied");
  }
  if (!botDecisions(verdict, item, asked !== undefined).includes(decision)) {
    return yield* failure(`This approval does not offer ${decision}.`, "capability_denied");
  }
  if (
    input.feedback !== undefined &&
    (pluginSecrets !== undefined || decision !== "decline" || !supportsFeedback(request))
  ) {
    return yield* failure("Feedback requires a decline on an approval that offers feedback.");
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const linked = scope.client?.senderThread;
  const sender =
    linked?.nukoBotTurn === undefined
      ? undefined
      : {
          nukoBotTurn: linked.nukoBotTurn,
          linkedSender: linked,
          ...(pluginSecrets === undefined ? {} : { annotateAnswers: false }),
        };
  yield* threads
    .dispatch({
      type: "runtime-request.respond",
      commandId,
      threadId: worker.id,
      requestId,
      ...(pluginSecrets !== undefined
        ? {
            answers: {
              [pluginSecrets.questionId]:
                decision === "accept" ? SECRETS_ENV_ALLOW_ONCE : SECRETS_ENV_DONT_ALLOW,
            },
          }
        : {
            decision,
            ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
          }),
    })
    .pipe(
      (dispatch) =>
        sender === undefined
          ? dispatch
          : dispatch.pipe(Effect.provideService(AnswerSender, sender)),
      Effect.mapError(dispatchFailure),
    );
  yield* question.clear.pipe(Effect.ignore);
  return { answered: true as const };
}, linkedApprovalLock.withPermits(1));

export const nukoPeerApprovalAction = Effect.fn("Nuko.peerApprovalAction")(function* (
  input: PeerParameters,
) {
  const commandId = yield* newCommandId();
  const result = yield* peerApprovalActionLocked(input, commandId);
  if ("answered" in result) yield* failUnlessAgentTookAnswer(commandId, input.threadId!);
  return result;
});

export const nukoPeerWorkerApprovalHandler = McpToolAccess.writesThreads(
  (input: PeerParameters) => [input.threadId],
  nukoPeerApprovalAction,
);
