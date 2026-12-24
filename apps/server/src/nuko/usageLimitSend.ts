import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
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
  readonly command: Pick<
    Dispatch,
    "createdBy" | "creationSource" | "messageId" | "nukoAutoBotReply"
  >;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly modelSelection: ModelSelection;
  readonly workedSince: (
    modelSelection: ModelSelection,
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
  const { command, projection, modelSelection } = input;
  const byATool = command.createdBy === "agent" && command.creationSource === "mcp";
  if (!byATool || command.nukoAutoBotReply === true) return undefined;
  const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
  if (
    run === null ||
    run.providerInstanceId !== modelSelection.instanceId ||
    run.modelSelection.model !== modelSelection.model
  )
    return undefined;
  const resetAt = latestRootProviderFailure(run, projection.turnItems)?.resetAt;
  if (resetAt == null || !(Date.parse(resetAt) > DateTime.toEpochMillis(yield* DateTime.now)))
    return undefined;
  if (yield* input.workedSince(modelSelection, run.completedAt ?? run.requestedAt))
    return undefined;
  const recovery = projection.thread.limitRecovery;
  const resumesItself =
    recovery?.runId === run.id
      ? recovery.autoResume
      : (yield* input.settings).autoResumeLimitedThreads;
  const senderIsGone = command.messageId.startsWith(NUKO_RELAYED);
  return { run, resetAt, waits: resumesItself || senderIsGone };
});
