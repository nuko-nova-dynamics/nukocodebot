import * as NodeOS from "node:os";

import {
  CommandId,
  NUKO_APPROVAL_QUESTION_MAX_CHARS,
  NUKO_APPROVAL_QUESTIONS_MAX,
  type NukoApprovalQuestion,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  ProviderRequestKind,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "../mcp/threadAccess.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import {
  type ApprovalAction,
  type ApprovalItem,
  type BotApprovalVerdict,
  classifyBotApproval,
} from "./approvalClassifier.ts";
import { nukoChangeApprovalQuestions } from "./approvalQuestions.ts";
import { nukoBotApprovalCommandId } from "./botChain.ts";

/** A Bot answers one request at a time: never a grant for the session or for good. */
const BotDecision = Schema.Literals(["accept", "decline"]);
type BotDecision = typeof BotDecision.Type;
const TASK_MAX_CHARS = 1_500;
const ACTION_MAX_CHARS = 4_000;

const Approval = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  task: Schema.optional(Schema.String),
  requestId: RuntimeRequestId,
  kind: ProviderRequestKind,
  action: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  decisions: Schema.Array(BotDecision),
  feedback: Schema.Boolean,
  onlyJulio: Schema.optional(Schema.String),
  forJulio: Schema.optional(Schema.String),
  askedJulio: Schema.optional(Schema.String),
});
type Approval = typeof Approval.Type;

const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "respond", "ask"]),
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
      description: "ask: the Yes / No question for Julio, with plain context.",
    }),
  ),
});
type Parameters = typeof Parameters.Type;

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
  ],
  description:
    "Permission approvals your workers wait on. list: each with its worker, task, action, folder, reason and the decisions you may give. respond: accept or decline one; feedback only with decline where offered. ask: hand one to Julio with your Yes / No question; his list shows it with Yes and No, and you can no longer accept it.",
  parameters: Parameters,
  success: Schema.Union([
    Schema.Struct({ approvals: Schema.Array(Approval) }),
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

const supportsFeedback = (request: OrchestrationV2RuntimeRequest) =>
  request.responseCapability.type === "live" &&
  request.responseCapability.supportsFeedback === true;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`;

const cwdInAction = (action: string | undefined) =>
  action
    ?.split("\n")
    .find((line) => line.startsWith("cwd "))
    ?.slice(4)
    .trim();

/**
 * `questions` with `question` added or replaced. Unchanged when the list is full: an open question
 * is what makes a request Julio's, so none is ever dropped to make room.
 */
const withQuestion = (
  questions: ReadonlyArray<NukoApprovalQuestion>,
  question: NukoApprovalQuestion,
): ReadonlyArray<NukoApprovalQuestion> => {
  const others = questions.filter((open) => open.requestId !== question.requestId);
  return others.length >= NUKO_APPROVAL_QUESTIONS_MAX ? questions : [...others, question];
};

const isOpen = (questions: ReadonlyArray<NukoApprovalQuestion>, requestId: string) =>
  questions.some((open) => open.requestId === requestId);

const tooManyQuestions = () =>
  failure(
    `You have ${NUKO_APPROVAL_QUESTIONS_MAX} approvals waiting on Julio already. Wait for his answers, or decline one, before you ask about another.`,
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
  shell.botConfig == null &&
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

/**
 * The approvals pending on a worker, each with the tool call it is for: the item the provider
 * reported under the same native item id, which holds the structured command or file change.
 */
const pendingApprovals = Effect.fn("Nuko.pendingApprovals")(function* (
  worker: OrchestrationV2ThreadShell,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const ref = { projectId: worker.projectId, threadId: worker.id };
  const records = yield* threads
    .getProjectThreadRecords(ref, ["runtimeRequests", "turnItems"], {
      turnItemTypes: ["approval_request"],
    })
    .pipe(Effect.mapError(unreadable));
  const pending = records.runtimeRequests
    .filter((request) => request.status === "pending" && isApproval(request))
    .map((request) => ({
      request,
      item: records.turnItems.findLast(
        (item): item is ApprovalItem =>
          item.type === "approval_request" && item.requestId === request.id,
      ),
    }));
  const runIds = [
    ...new Set(pending.flatMap(({ item }) => (item?.runId == null ? [] : [item.runId]))),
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
  const workspace = yield* workspaceOf(worker);
  const secretsDir = (yield* ServerConfig.ServerConfig).secretsDir;
  return pending.map(({ request, item }) => {
    const native = item?.nativeItemRef;
    const action =
      native == null
        ? undefined
        : actions.findLast(
            (candidate) =>
              candidate.providerTurnId === item!.providerTurnId &&
              candidate.nativeItemRef?.driver === native.driver &&
              candidate.nativeItemRef.nativeId === native.nativeId,
          );
    const verdict = classifyBotApproval({
      request,
      item,
      action,
      workspace,
      home: NodeOS.homedir(),
      secretsPaths: [secretsDir],
    });
    return { request, item, action, workspace, verdict };
  });
});

const openQuestions = Effect.fn("Nuko.openApprovalQuestions")(function* (botId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const bot = yield* threads.getThreadShell(botId).pipe(Effect.mapError(unreadable));
  return bot?.botConfig?.approvalQuestions ?? [];
});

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

const list = Effect.fn("Nuko.listWorkerApprovals")(function* () {
  const botId = yield* callerBot;
  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workerIds = yield* store.listGroupedWorkerIds(botId).pipe(Effect.mapError(unreadable));
  const questions = yield* openQuestions(botId);
  const approvals: Array<Approval> = [];
  for (const workerId of workerIds) {
    const worker = yield* threads.getThreadShell(workerId).pipe(Effect.orElseSucceed(() => null));
    if (!isWorkerOf(botId, worker) || worker!.pendingRuntimeRequest === null) continue;
    const pending = yield* pendingApprovals(worker!);
    if (pending.length === 0) continue;
    // A worker moved to another Bot while its approvals were read is no longer this Bot's.
    const still = yield* threads.getThreadShell(workerId).pipe(Effect.orElseSucceed(() => null));
    if (!isWorkerOf(botId, still)) continue;
    const task = yield* firstTask(worker!);
    for (const { request, item, action, workspace, verdict } of pending) {
      const asked = questions.find(
        (open) => open.threadId === worker!.id && open.requestId === request.id,
      );
      const command = action?.type === "command_execution" ? action.input : item?.prompt;
      const cwd = cwdInAction(item?.prompt) ?? workspace;
      approvals.push({
        threadId: worker!.id,
        title: worker!.title,
        ...(task === undefined ? {} : { task }),
        requestId: request.id,
        kind: item?.requestKind ?? (request.kind as ProviderRequestKind),
        ...(command === undefined ? {} : { action: clip(command, ACTION_MAX_CHARS) }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(item?.reason === undefined ? {} : { reason: item.reason }),
        decisions: botDecisions(verdict, item, asked !== undefined),
        feedback: verdict.kind !== "person" && supportsFeedback(request),
        ...(verdict.kind === "julio" ? { onlyJulio: verdict.reason } : {}),
        ...(verdict.kind === "person" ? { forJulio: verdict.reason } : {}),
        ...(asked === undefined ? {} : { askedJulio: asked.question }),
      });
    }
  }
  // Questions whose approval was answered elsewhere, lapsed, or left this Bot close here.
  const live = new Set(approvals.map((approval) => `${approval.threadId}\n${approval.requestId}`));
  // A question asked after this read began is about a request the read may have missed: it stays.
  yield* changeQuestions(botId, (open) =>
    open.filter(
      (question) =>
        question.askedAt >= startedAt || live.has(`${question.threadId}\n${question.requestId}`),
    ),
  );
  return { approvals };
});

const pendingApproval = Effect.fn("Nuko.pendingWorkerApproval")(function* (
  botId: ThreadId,
  input: Parameters,
) {
  const threadId = yield* required(input.threadId, "threadId");
  const requestId = yield* required(input.requestId, "requestId");
  const worker = yield* workerOf(botId, threadId);
  const found = (yield* pendingApprovals(worker)).find(({ request }) => request.id === requestId);
  if (found === undefined) {
    return yield* failure(
      `Approval ${requestId} is not pending on thread ${threadId}. It may be answered already; list again.`,
    );
  }
  return { worker, ...found };
});

const forPerson = (verdict: BotApprovalVerdict) =>
  failure(
    `This approval is for Julio: ${verdict.kind === "person" ? verdict.reason : ""} Leave it to him.`,
    "capability_denied",
  );

const respond = Effect.fn("Nuko.respondToWorkerApproval")(function* (input: Parameters) {
  const botId = yield* callerBot;
  const decision = yield* required(input.decision, "decision");
  const { worker, request, item, verdict } = yield* pendingApproval(botId, input);
  if (verdict.kind === "person") return yield* forPerson(verdict);
  const questions = yield* openQuestions(botId);
  const asked = questions.some(
    (open) => open.threadId === worker.id && open.requestId === request.id,
  );
  if (decision === "accept" && asked) {
    return yield* failure(
      "You asked Julio about this approval, so only he can accept it. Wait for his answer, or decline it with what he said.",
      "capability_denied",
    );
  }
  if (decision === "accept" && verdict.kind === "julio") {
    const action = item?.prompt?.split("\n")[0]?.trim();
    const askedAt = DateTime.formatIso(yield* DateTime.now);
    const after = yield* changeQuestions(botId, (open) =>
      isOpen(open, request.id)
        ? open
        : withQuestion(open, {
            threadId: worker.id,
            requestId: request.id,
            question: clip(
              `${worker.title} wants to ${action ? `run \`${action}\`` : "do something"}. ${verdict.reason} Allow it? Yes / No`,
              NUKO_APPROVAL_QUESTION_MAX_CHARS - 20,
            ),
            askedAt,
          }),
    );
    return yield* failure(
      isOpen(after, request.id)
        ? `Only Julio can accept this approval. ${verdict.reason} It is his now and his list shows it with Yes and No. You may still decline it.`
        : `Only Julio can accept this approval. ${verdict.reason} It reaches his list on its own; you may still decline it.`,
      "capability_denied",
    );
  }
  if (!botDecisions(verdict, item, asked).includes(decision)) {
    return yield* failure(`This approval does not offer ${decision}.`);
  }
  if (input.feedback !== undefined && (decision !== "decline" || !supportsFeedback(request))) {
    return yield* failure(
      "Feedback goes only with decline, on an approval that lists feedback: true. Tell the worker with t3_thread_send instead.",
    );
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  // The orchestrator checks again, under the lock grouping changes take, that the worker is still
  // this Bot's and that Julio was not asked before it accepts (botChain.ts).
  yield* threads
    .dispatch({
      type: "runtime-request.respond",
      commandId: nukoBotApprovalCommandId(botId, yield* random.uuidV4()),
      threadId: worker.id,
      requestId: request.id,
      decision,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
    })
    .pipe(Effect.mapError(dispatchFailure));
  yield* changeQuestions(botId, (open) =>
    open.filter((question) => question.requestId !== request.id),
  );
  return { answered: true as const };
});

const ask = Effect.fn("Nuko.askJulioAboutApproval")(function* (input: Parameters) {
  const botId = yield* callerBot;
  const question = yield* required(input.question, "question");
  const { worker, request, verdict } = yield* pendingApproval(botId, input);
  if (verdict.kind === "person") return yield* forPerson(verdict);
  const askedAt = DateTime.formatIso(yield* DateTime.now);
  const after = yield* changeQuestions(botId, (open) =>
    withQuestion(open, { threadId: worker.id, requestId: request.id, question, askedAt }),
  );
  if (!isOpen(after, request.id)) return yield* tooManyQuestions();
  return {
    asked: true as const,
    next: "The approval is Julio's now: his list shows your question with Yes and No, and you cannot accept it. Tell him (in your reply, or with send_to_user in a private turn) and end your turn. You are woken when it is answered. If he answers you in his own words, you may decline it with what he said or tell the worker what to do.",
  };
});

/** The actions without their MCP access checks, for tests. */
export const nukoApprovalActions = { list, respond, ask };

export const nukoBotApprovalHandler = McpToolAccess.either(
  (input: Parameters) => input.action === "list",
  McpToolAccess.readsAsCaller((_input: Parameters) => list()),
  McpToolAccess.either(
    (input: Parameters) => input.action === "ask",
    McpToolAccess.actsAsCaller(ask),
    McpToolAccess.writesThreads((input: Parameters) => [input.threadId], respond),
  ),
);
