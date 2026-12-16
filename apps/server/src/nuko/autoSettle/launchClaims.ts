import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import type { PeerForwarding } from "../../peer/PeerForwarding.ts";
import type { PeerLinks } from "../../peer/PeerLinks.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type * as BotService from "../../bots/BotService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";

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

const encodeWakeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const deliverLaunchNotice = Effect.fn("deliverLaunchNotice")(function* (
  threads: Pick<ThreadManagementServiceShape, "dispatch">,
  callerId: ThreadId,
  threadId: ThreadId,
  runId: RunId,
  status: string,
  environmentId?: EnvironmentId,
  link?: string,
  ownerRun?: string | null,
  bots?: Pick<BotService.BotService["Service"], "wakeLinkedLaunch">,
  resultRunId?: RunId,
) {
  const noticeRunId = resultRunId ?? runId;
  const key = `${environmentId ?? "here"}:${threadId}:${noticeRunId}`;
  const where = environmentId === undefined ? "" : ` environmentId ${environmentId}`;
  const text =
    status === "unreachable"
      ? `Could not confirm the outcome of ${link ?? threadId}. Check it with t3_thread_read threadId ${threadId}${where}.`
      : `The thread you launched, ${link ?? threadId}, ended: ${status}. Read it with t3_thread_read threadId ${threadId}${where}.`;
  const notification: OrchestrationV2Notification = {
    source: { kind: "system" },
    ...(ownerRun == null ? {} : { sourceRunId: RunId.make(ownerRun) }),
    outcome:
      status === "completed" || status === "failed"
        ? status
        : status === "cancelled" || status === "interrupted"
          ? "cancelled"
          : "unknown",
    summary: `Launched thread ${status}`,
  };
  if (bots !== undefined) {
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const workerEnvironmentId =
      environmentId ??
      (Option.isSome(environment)
        ? yield* environment.value.getEnvironmentId
        : EnvironmentId.make("here"));
    const woke = yield* bots
      .wakeLinkedLaunch({
        botThreadId: callerId,
        key:
          environmentId === undefined
            ? `run:${noticeRunId}:${callerId}`
            : encodeWakeKey([environmentId, threadId, callerId, `run:${noticeRunId}`]),
        text,
        notification,
        ends: [],
        worker: {
          environmentId: workerEnvironmentId,
          threadId,
          phase: "end",
        },
      })
      .pipe(Effect.retry({ times: 2 }));
    if (woke) return;
  }
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`server:launch-notice:${key}`),
    threadId: callerId,
    messageId: MessageId.make(`message:launch-notice:${key}`),
    text,
    notification,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    nukoAutoBotReply: true,
    createdBy: "agent",
    creationSource: "server",
  });
});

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
              if (result.timedOut) return yield* store.finish(claim, false);
              if (!(yield* store.current(claim))) return;
              const resultRun = result.resultRun ?? result.run;
              yield* deliverLaunchNotice(
                threads,
                owner.id,
                threadId,
                runId,
                resultRun?.status ?? "unknown",
                undefined,
                undefined,
                claim.launch_owner_run,
                undefined,
                resultRun?.id,
              );
            }
          } else {
            const environmentId = EnvironmentId.make(claim.environment_id);
            const link = yield* links.get(environmentId);
            // A newly paired machine cannot answer for an earlier pairing.
            const sameLink =
              Option.isSome(link) &&
              DateTime.formatIso(link.value.linkedAt) === claim.launch_linked_at &&
              DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now);
            const result = sameLink
              ? yield* forwarding
                  .waitForThread(scopeFor(owner), environmentId, {
                    threadId,
                    runId,
                    timeoutMs: 1,
                    untilDelegatedWorkSettled: true,
                  })
                  .pipe(
                    Effect.timeout("8 seconds"),
                    Effect.catch((error) =>
                      Effect.gen(function* () {
                        if (
                          ("code" in error &&
                            (error.code === "thread_not_found" ||
                              error.code === "run_not_found")) ||
                          store.expired(claim, yield* Clock.currentTimeMillis)
                        )
                          return null;
                        return yield* error;
                      }),
                    ),
                  )
              : null;
            if (result?.timedOut) return yield* store.finish(claim, false);
            if (!(yield* store.current(claim))) return;
            yield* deliverLaunchNotice(
              threads,
              owner.id,
              threadId,
              runId,
              result?.resultRun?.status ?? result?.status ?? "unreachable",
              environmentId,
              undefined,
              claim.launch_owner_run,
              undefined,
              result?.resultRun?.runId,
            );
          }
        }
        // A crash after queueing replays the same message. A follow-up advances the epoch.
        yield* store.finish(claim, true);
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
