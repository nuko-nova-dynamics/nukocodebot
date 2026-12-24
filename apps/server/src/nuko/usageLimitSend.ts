import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ServerSettings,
} from "@t3tools/contracts";
import {
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export const NUKO_RELAYED = "nuko-bot-relay:";

export const nukoLimitRefusal = (resetAt: string) =>
  `Nothing was sent: this agent is at its usage limit until ${resetAt}, and nothing would start it again by itself. Keep the message and send it again after that.`;

export const nukoLimitAhead = Effect.fn("Nuko.limitAhead")(function* <E, S>(input: {
  readonly command: Pick<Dispatch, "createdBy" | "creationSource" | "messageId">;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly instanceId: ProviderInstanceId;
  readonly workedSince: (
    instanceId: ProviderInstanceId,
    since: DateTime.Utc,
  ) => Effect.Effect<boolean, E>;
  readonly settings: Effect.Effect<ServerSettings, S>;
}): Effect.fn.Return<
  | {
      readonly run: OrchestrationV2Run;
      readonly resetAt: string;
      readonly waits: boolean;
    }
  | undefined,
  E | S
> {
  const { command, projection, instanceId } = input;
  if (command.createdBy !== "agent" || command.creationSource !== "mcp") return undefined;
  const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
  if (run === null || run.providerInstanceId !== instanceId) return undefined;
  const resetAt = latestRootProviderFailure(run, projection.turnItems)?.resetAt;
  if (resetAt == null || !(Date.parse(resetAt) > DateTime.toEpochMillis(yield* DateTime.now)))
    return undefined;
  if (yield* input.workedSince(instanceId, run.completedAt ?? run.requestedAt)) return undefined;
  const recovery = projection.thread.limitRecovery;
  const resumesItself =
    recovery?.runId === run.id
      ? recovery.autoResume
      : (yield* input.settings).autoResumeLimitedThreads;
  const senderIsGone = command.messageId.startsWith(NUKO_RELAYED);
  return { run, resetAt, waits: resumesItself || senderIsGone };
});
