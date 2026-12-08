import {
  CommandId,
  type EnvironmentId,
  type OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerForwarding from "../peer/PeerForwarding.ts";
import type {
  NukoAskSource,
  NukoAskSourceFailure,
  NukoAskSourcePort,
  NukoAskSourceQuestion,
  NukoAskSourceRead,
} from "./botChat/askSource.ts";
import { nukoIsPluginUserInput, nukoIsPluginUserInputItemId } from "./pluginUserInput.ts";

const PendingRequest = ThreadToolkit.tools.t3_pending_request;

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

/** What a refused read or answer on another machine says about the worker's question. */
const linkedFailure = (failure: OrchestratorMcpFailure): NukoAskSourceFailure => {
  if (failure.code === "thread_not_found") return "settled";
  if (failure.code === "capability_denied") return "refused";
  if (failure.code === "invalid_request") {
    return /already answered|no longer pending|was not found/u.test(failure.message)
      ? "settled"
      : "refused";
  }
  return "unreachable";
};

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
  readonly forwarding: Pick<PeerForwarding.PeerForwarding["Service"], "call" | "readThread">;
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
    return {
      kind: "pending" as const,
      title: shell.title ?? null,
      // A user-only prompt is answered on its own card: nothing here can map an answer to it.
      questions: userOnly ? [] : sourceQuestions(item.questions),
      userOnly,
    };
  });

  const readThere = Effect.fn("Nuko.askSource.readThere")(function* (
    scope: McpInvocationScope,
    source: NukoAskSource,
  ) {
    const read = yield* forwarding
      .call(scope, PendingRequest, source.environmentId, {
        action: "read",
        threadId: source.threadId,
        requestId: source.requestId,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((failure) =>
          Effect.succeed({ ok: false as const, failed: linkedFailure(failure), failure }),
        ),
      );
    if (!read.ok) {
      if (read.failed === "unreachable") return yield* Effect.fail("unreachable" as const);
      return {
        kind: "settled",
        answered: /already answered/u.test(read.failure.message),
      } satisfies NukoAskSourceRead;
    }
    if (!("questions" in read.result)) return yield* Effect.fail("unreachable" as const);
    const thread = yield* forwarding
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

  const read: NukoAskSourcePort["read"] = (botThreadId, source) =>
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
              scope === undefined ? Effect.fail("unreachable" as const) : readThere(scope, source),
            ),
          );

  const respond: NukoAskSourcePort["respond"] = Effect.fn("Nuko.askSource.respond")(
    function* (botThreadId, source, answers) {
      if (here(source)) {
        const current = yield* readHere(source);
        if (current.kind === "settled") return yield* Effect.fail("settled" as const);
        if (current.userOnly) return yield* Effect.fail("refused" as const);
        yield* threads
          .dispatch({
            type: "runtime-request.respond",
            // One answer per relayed question, however often a look retries it.
            commandId: CommandId.make(`nuko-relay-answer:${source.threadId}:${source.requestId}`),
            threadId: source.threadId,
            requestId: source.requestId,
            answers,
          })
          .pipe(Effect.mapError(() => "refused" as const));
        return;
      }
      const scope = yield* deps.scopeFor(botThreadId);
      if (scope === undefined) return yield* Effect.fail("unreachable" as const);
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

  return { read, respond };
};
