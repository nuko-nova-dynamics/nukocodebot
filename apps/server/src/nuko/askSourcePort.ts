import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerForwarding from "../peer/PeerForwarding.ts";
import { NukoPeerWorkerApproval } from "./botApprovalTool.ts";
import { NUKO_BOT_REPLY_NAMESPACE } from "./botChat/linkedReply.ts";
import type {
  NukoAskSource,
  NukoAskSourceFailure,
  NukoAskSourcePort,
  NukoAskSourceQuestion,
  NukoAskSourceRead,
  NukoSubjectCard,
  NukoSubjectCardThere,
} from "./botChat/askSource.ts";
import { NukoPeerSharedAsk, type NukoPeerSharedAskParameters } from "./botChat/sharedAskPeer.ts";
import { nukoIsPluginUserInput, nukoIsPluginUserInputItemId } from "./pluginUserInput.ts";
import { AnswerSender, nukoAnswerAllowsText } from "./questionAnswerPrompt.ts";

const PendingRequest = ThreadToolkit.tools.t3_pending_request;
/** One look at a linked machine's cards about a subject; a sleeping machine is skipped. */
const SUBJECT_CALL_TIMEOUT = "5 seconds";

const sourceQuestions = (
  questions: ReadonlyArray<{
    readonly id: string;
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly value?: string | undefined;
    }>;
    readonly multiSelect?: boolean | undefined;
    readonly allowCustomAnswer?: boolean | undefined;
  }>,
): ReadonlyArray<NukoAskSourceQuestion> =>
  questions.map((question) => ({
    id: question.id,
    options: question.options.map((option) =>
      option.value === undefined
        ? { label: option.label }
        : { label: option.label, value: option.value },
    ),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
    ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
  }));

/** The worker's machine said its question is over: answered, dismissed, or gone. */
const settledThere = (failure: OrchestratorMcpFailure) =>
  failure.code === "thread_not_found" ||
  (failure.code === "invalid_request" &&
    /already answered|no longer pending|was not found/u.test(failure.message));

/** What a refused answer on another machine says about the worker's question. */
const linkedFailure = (failure: OrchestratorMcpFailure): NukoAskSourceFailure =>
  settledThere(failure)
    ? "settled"
    : failure.code === "capability_denied" || failure.code === "invalid_request"
      ? "refused"
      : "unreachable";

/**
 * Reads and answers the worker questions that Bots' cards relay: on this machine from the thread's
 * records, on a linked one through the same forwarded `t3_pending_request` the Bot would call.
 */
export const makeNukoAskSourcePort = (deps: {
  readonly environmentId: EnvironmentId;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords" | "dispatch"
  >;
  readonly forwarding: Pick<PeerForwarding.PeerForwarding["Service"], "call" | "readThread"> &
    Partial<Pick<PeerForwarding.PeerForwarding["Service"], "links">>;
  /** The Bot's scope for calls to other machines; undefined once it is gone. */
  readonly scopeFor: (botThreadId: ThreadId) => Effect.Effect<McpInvocationScope | undefined>;
}): NukoAskSourcePort => {
  const { threads, forwarding } = deps;

  const readHere = Effect.fn("Nuko.askSource.readHere")(function* (source: NukoAskSource) {
    const shell = yield* threads
      .getThreadShell(source.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) {
      return { kind: "settled", answered: false } satisfies NukoAskSourceRead;
    }
    const { runtimeRequests, turnItems } = yield* threads
      .getThreadRecords(source.threadId, ["runtimeRequests", "turnItems"], {
        turnItemTypes: ["user_input_request"],
      })
      .pipe(Effect.mapError(() => "unreachable" as const));
    const request = runtimeRequests.find(
      (candidate) => candidate.id === source.requestId && candidate.kind === "user_input",
    );
    if (request === undefined)
      return { kind: "settled", answered: false } satisfies NukoAskSourceRead;
    if (request.status !== "pending") {
      return {
        kind: "settled",
        answered: request.status === "resolved",
      } satisfies NukoAskSourceRead;
    }
    const item = turnItems.find(
      (candidate) =>
        candidate.type === "user_input_request" && candidate.requestId === source.requestId,
    );
    const userOnly =
      item?.type !== "user_input_request" ||
      nukoIsPluginUserInput(request.nativeRequestRef ?? item.nativeItemRef) ||
      nukoIsPluginUserInputItemId(item.id);
    const liveNonText =
      item?.type === "user_input_request" &&
      request.responseCapability?.type === "live" &&
      !nukoAnswerAllowsText(item.nativeItemRef?.driver);
    return {
      kind: "pending" as const,
      title: shell.title ?? null,
      // A user-only prompt is answered on its own card: nothing here can map an answer to it.
      questions: userOnly ? [] : sourceQuestions(item.questions),
      userOnly,
      liveNonText,
    };
  });

  const readThere = Effect.fn("Nuko.askSource.readThere")(function* (
    scope: McpInvocationScope,
    source: NukoAskSource,
    withTitle: boolean,
  ) {
    const read = yield* forwarding
      .call(scope, PendingRequest, source.environmentId, {
        action: "read",
        threadId: source.threadId,
        requestId: source.requestId,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((failure) => Effect.succeed({ ok: false as const, failure })),
      );
    if (!read.ok) {
      // Only the worker's machine saying the question is over closes a card: a refused or lost
      // call (links turned off here, an expired link) leaves it open.
      if (!settledThere(read.failure)) return yield* Effect.fail("unreachable" as const);
      return {
        kind: "settled",
        answered: /already answered/u.test(read.failure.message),
      } satisfies NukoAskSourceRead;
    }
    if (!("questions" in read.result)) return yield* Effect.fail("unreachable" as const);
    const thread = !withTitle
      ? null
      : yield* forwarding
          .readThread(scope, source.environmentId, {
            threadId: source.threadId,
            view: "activity",
            limit: 1,
            maxCharsPerItem: 1,
          })
          .pipe(
            Effect.map((page) => page.thread.title ?? null),
            Effect.orElseSucceed(() => null),
          );
    return {
      kind: "pending",
      title: thread,
      questions: sourceQuestions(read.result.questions),
    } satisfies NukoAskSourceRead;
  });

  const here = (source: NukoAskSource) => source.environmentId === deps.environmentId;

  const read: NukoAskSourcePort["read"] = (botThreadId, source, withTitle = false) =>
    here(source)
      ? readHere(source).pipe(
          Effect.map((read) =>
            read.kind === "pending"
              ? ({
                  kind: "pending",
                  title: read.title,
                  questions: read.questions,
                } satisfies NukoAskSourceRead)
              : read,
          ),
        )
      : deps
          .scopeFor(botThreadId)
          .pipe(
            Effect.flatMap((scope) =>
              scope === undefined
                ? Effect.fail("unreachable" as const)
                : readThere(scope, source, withTitle),
            ),
          );

  const respond: NukoAskSourcePort["respond"] = Effect.fn("Nuko.askSource.respond")(
    function* (botThreadId, source, answers, sender) {
      if (here(source)) {
        const current = yield* readHere(source);
        if (
          current.kind === "pending" &&
          (current.userOnly || (sender !== undefined && current.liveNonText))
        ) {
          return yield* Effect.fail("refused" as const);
        }
        // Sent even when the question reads as settled: a try that answered it before a restart
        // replays under the same command id, and any other answer refuses this one.
        const dispatch = threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`nuko-relay-answer:${source.threadId}:${source.requestId}`),
          threadId: source.threadId,
          requestId: source.requestId,
          answers,
          ...(sender === undefined ? {} : { createdBy: "agent", creationSource: "server" }),
        });
        yield* (
          sender === undefined
            ? dispatch
            : dispatch.pipe(
                Effect.provideService(AnswerSender, {
                  nukoBotTurn: { bot: sender.name, actsForMe: true },
                  senderThreadId: sender.botThreadId,
                }),
              )
        ).pipe(
          Effect.mapError(() =>
            current.kind === "settled" ? ("settled" as const) : ("refused" as const),
          ),
        );
        return;
      }
      // Never forward a chief-answered card over NUKO_BOT_REPLY_NAMESPACE (which strips Bot
      // provenance as the owner's own answer); let the asking Bot pass it on instead.
      if (sender !== undefined) return yield* Effect.fail("refused" as const);
      const bot = yield* deps.scopeFor(botThreadId);
      if (bot === undefined) return yield* Effect.fail("unreachable" as const);
      // the owner's answer, not a turn of the Bot's: sent like an automatic reply, so the worker's
      // server passes his answer on as given, with no Bot note in it.
      const scope = { ...bot, requestNamespace: `${NUKO_BOT_REPLY_NAMESPACE}${botThreadId}` };
      yield* forwarding
        .call(scope, PendingRequest, source.environmentId, {
          action: "respond",
          threadId: source.threadId,
          requestId: source.requestId,
          answers,
        })
        .pipe(Effect.mapError(linkedFailure));
    },
  );

  const answerApproval: NonNullable<NukoAskSourcePort["answerApproval"]> = Effect.fn(
    "Nuko.askSource.answerApproval",
  )(function* (botThreadId, { environmentId, threadId, requestId }, decision) {
    const scope = yield* deps.scopeFor(botThreadId);
    if (scope === undefined) return yield* Effect.fail("unreachable" as const);
    yield* forwarding
      .call(
        { ...scope, nukoOwnerApprovalAnswer: { requestId, decision } },
        NukoPeerWorkerApproval,
        environmentId,
        { action: "respond", threadId, requestId, decision },
      )
      .pipe(Effect.mapError(linkedFailure));
  });

  const launcherOf: NonNullable<NukoAskSourcePort["launcherOf"]> = Effect.fn(
    "Nuko.askSource.launcherOf",
  )(
    function* (botThreadId, environmentId, threadId) {
      const scope = yield* deps.scopeFor(botThreadId);
      if (scope === undefined || environmentId === deps.environmentId) return undefined;
      const { thread, items } = yield* forwarding.readThread(scope, environmentId, {
        threadId,
        view: "messages",
        afterPosition: -1,
        limit: 1,
        maxCharsPerItem: 1,
      });
      if (thread.relationshipToParent === "subagent") return thread.parentThreadId ?? undefined;
      const [first] = items;
      return thread.createdBy === "agent" &&
        thread.creationSource === "mcp" &&
        first?.type === "user_message" &&
        first.createdBy === "agent" &&
        first.creationSource === "mcp"
        ? first.senderThreadId
        : undefined;
    },
    Effect.timeoutOption(SUBJECT_CALL_TIMEOUT),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

  const timedOut = () => Effect.fail("unreachable" as const);
  const subjectCall = (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    params: NukoPeerSharedAskParameters,
  ) =>
    forwarding.call(scope, NukoPeerSharedAsk, environmentId, params).pipe(
      Effect.mapError(() => "unreachable" as const),
      Effect.timeoutOrElse({ duration: SUBJECT_CALL_TIMEOUT, orElse: timedOut }),
    );

  const findSubject: NonNullable<NukoAskSourcePort["findSubject"]> = Effect.fn(
    "Nuko.askSource.findSubject",
  )(function* (botThreadId, subjectKey, only) {
    const none = { cards: [], reached: [] };
    const scope = yield* deps.scopeFor(botThreadId);
    if (scope === undefined || forwarding.links === undefined) return none;
    const listed = yield* forwarding.links(scope).pipe(Effect.option);
    if (listed._tag === "None") return none;
    const links = listed.value.links.filter(
      (link) =>
        link.status === "reachable" && (only === undefined || only.includes(link.environmentId)),
    );
    const found = yield* Effect.forEach(
      links,
      (link) =>
        subjectCall(scope, link.environmentId, { action: "find", subject: subjectKey }).pipe(
          Effect.map((result) => ({ link, card: result.card as NukoSubjectCard | undefined })),
          Effect.option,
        ),
      { concurrency: 4 },
    );
    const cards: Array<NukoSubjectCardThere> = [];
    const reached: Array<EnvironmentId> = [];
    for (const result of found) {
      if (result._tag === "None") continue;
      const { link, card } = result.value;
      reached.push(link.environmentId);
      if (card !== undefined && card.status !== "closed") {
        cards.push({ environmentId: link.environmentId, machine: link.label, card });
      }
    }
    return { cards, reached };
  });

  const readSubjectCard: NonNullable<NukoAskSourcePort["readSubjectCard"]> = (
    botThreadId,
    environmentId,
    questionId,
  ) =>
    deps.scopeFor(botThreadId).pipe(
      Effect.flatMap((scope) =>
        scope === undefined
          ? Effect.fail("unreachable" as const)
          : subjectCall(scope, environmentId, { action: "read", questionId }),
      ),
      Effect.map((result) => (result.card as NukoSubjectCard | undefined) ?? null),
    );

  /** The links a Bot's scope reaches now, with that scope; none when it has none. */
  const reachable = Effect.fnUntraced(function* (botThreadId: ThreadId) {
    const scope = yield* deps.scopeFor(botThreadId);
    if (scope === undefined || forwarding.links === undefined) return undefined;
    const listed = yield* forwarding.links(scope).pipe(Effect.option);
    if (listed._tag === "None") return undefined;
    return {
      scope,
      links: listed.value.links.filter((link) => link.status === "reachable"),
    };
  });

  const offerSubject: NonNullable<NukoAskSourcePort["offerSubject"]> = Effect.fn(
    "Nuko.askSource.offerSubject",
  )(function* (botThreadId, subjectKey, card) {
    const there = yield* reachable(botThreadId);
    if (there === undefined) return [];
    const answers = yield* Effect.forEach(
      there.links,
      (link) =>
        subjectCall(there.scope, link.environmentId, {
          action: "offer",
          subject: subjectKey,
          card,
        }).pipe(
          Effect.map((result) =>
            result.standing === undefined
              ? []
              : [
                  {
                    environmentId: link.environmentId,
                    machine: link.label,
                    card: result.standing as NukoSubjectCard,
                  },
                ],
          ),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: 4 },
    );
    return answers.flat();
  });

  return {
    environmentId: deps.environmentId,
    read,
    respond,
    answerApproval,
    launcherOf,
    findSubject,
    readSubjectCard,
    offerSubject,
  };
};
