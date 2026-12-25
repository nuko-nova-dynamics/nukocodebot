import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import type { PeerForwarding } from "../../peer/PeerForwarding.ts";
import type { PeerLinks } from "../../peer/PeerLinks.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";

import { isDeletedBox } from "../boxes/store.ts";
import { workerLaunchClaims } from "../openWork/openWorkStore.ts";

// Internal forwarding receipt. Only the durable claim knows the original
// launcher run if a client retries from a subsequent turn.
export const launchNoticeClaimed = Symbol("launchNoticeClaimed");

export const ownerGone = (owner: OrchestrationV2ThreadShell | null) =>
  owner === null ||
  owner.deletedAt != null ||
  owner.archivedAt != null ||
  owner.settledAt != null ||
  owner.settledOverride === "settled";

export const deliverLaunchNotice = (
  threads: Pick<ThreadManagementServiceShape, "dispatch">,
  callerId: ThreadId,
  threadId: ThreadId,
  runId: RunId,
  status: string,
  environmentId?: EnvironmentId,
  link?: string,
  ownerRun?: string | null,
) => {
  const key = `${environmentId ?? "here"}:${threadId}:${runId}${status === "unlinked" ? ":unlinked" : ""}`;
  const where = environmentId === undefined ? "" : ` environmentId ${environmentId}`;
  return threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`server:launch-notice:${key}`),
    threadId: callerId,
    messageId: MessageId.make(`message:launch-notice:${key}`),
    text:
      status === "unreachable"
        ? `Could not confirm the outcome of ${link ?? threadId}. Check it with t3_thread_read threadId ${threadId}${where}.`
        : status === "unlinked"
          ? `This machine's link to environmentId ${environmentId} is gone or expired, so the outcome of ${link ?? threadId} is unknown. If that machine is linked again, you hear the result.`
          : `The thread you launched, ${link ?? threadId}, ended: ${status}. Read it with t3_thread_read threadId ${threadId}${where}.`,
    notification: {
      source: { kind: "system", launchedThreadId: threadId },
      threads: [{ threadId, ...(environmentId === undefined ? {} : { environmentId }) }],
      ...(ownerRun == null ? {} : { sourceRunId: RunId.make(ownerRun) }),
      outcome:
        status === "completed" || status === "failed"
          ? status
          : status === "cancelled" || status === "interrupted"
            ? "cancelled"
            : "unknown",
      summary: `Launched thread ${status}`,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    nukoAutoBotReply: true,
    createdBy: "agent",
    creationSource: "server",
  });
};

export const deliverLaunchClaims = Effect.fn("LaunchClaims.deliver")(function* (
  sql: SqlClient.SqlClient,
  threads: Pick<ThreadManagementServiceShape, "dispatch" | "getThreadShell" | "waitForThread">,
  forwarding: Pick<PeerForwarding["Service"], "waitForThread">,
  links: Pick<PeerLinks["Service"], "get">,
  scopeFor: (owner: OrchestrationV2ThreadShell) => McpInvocationScope,
) {
  const store = workerLaunchClaims(sql);
  const claims = yield* store.pending;
  yield* Effect.forEach(
    claims,
    (claim) =>
      Effect.gen(function* () {
        if (claim.run_id === null) return;
        const threadId = ThreadId.make(claim.thread_id);
        const runId = RunId.make(claim.run_id);
        const owner = yield* threads.getThreadShell(ThreadId.make(claim.bot_thread_id));
        if (owner !== null && !ownerGone(owner)) {
          if (claim.environment_id === "") {
            const child = yield* threads.getThreadShell(threadId);
            if (child !== null && child.deletedAt === null && child.archivedAt === null) {
              const result = yield* threads.waitForThread({
                threadId,
                runId,
                projectId: child.projectId,
                timeoutMs: 1,
                untilDelegatedWorkSettled: true,
              });
              if (result.timedOut) return yield* store.finish(claim, "claimed");
              if (!(yield* store.current(claim))) return;
              yield* deliverLaunchNotice(
                threads,
                owner.id,
                threadId,
                runId,
                (result.resultRun ?? result.run)?.status ?? "unknown",
                undefined,
                undefined,
                claim.launch_owner_run,
              );
            }
          } else {
            const environmentId = EnvironmentId.make(claim.environment_id);
            const link = yield* links.get(environmentId);
            const deleted = yield* isDeletedBox(sql, environmentId);
            // Any live link to that machine serves, also a later one, as for a Bot's linked workers.
            // No answer is not an end: only the machine can say that the work is gone.
            const linked =
              !deleted &&
              Option.isSome(link) &&
              DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now);
            if (claim.state === "unlinked") {
              if (deleted) return yield* store.finish(claim, "completed");
              if (!linked) return;
              yield* store.finish(claim, "claimed");
            }
            const result = linked
              ? yield* forwarding
                  .waitForThread(scopeFor(owner), environmentId, {
                    threadId,
                    runId,
                    timeoutMs: 1,
                    untilDelegatedWorkSettled: true,
                  })
                  .pipe(
                    Effect.timeout("8 seconds"),
                    Effect.catchIf(
                      (error) =>
                        "code" in error &&
                        (error.code === "thread_not_found" || error.code === "run_not_found"),
                      () => Effect.succeed(null),
                    ),
                  )
              : null;
            if (result?.timedOut) return yield* store.finish(claim, "claimed");
            if (!(yield* store.current(claim))) return;
            const waits = !linked && !deleted;
            yield* deliverLaunchNotice(
              threads,
              owner.id,
              threadId,
              runId,
              waits ? "unlinked" : (result?.resultRun?.status ?? result?.status ?? "unreachable"),
              environmentId,
              undefined,
              claim.launch_owner_run,
            );
            if (waits) return yield* store.finish(claim, "unlinked");
          }
        }
        // A crash after queueing replays the same message. A follow-up advances the epoch.
        yield* store.finish(claim, "completed");
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("Worker completion delivery will retry", {
            threadId: claim.thread_id,
            cause,
          }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
});
