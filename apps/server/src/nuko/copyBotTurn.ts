import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotGroupMeta } from "@t3tools/contracts/nuko/botGroupChat";
import type { NukoAskingRun, NukoBotTurn, NukoOwedTo } from "@t3tools/contracts/nuko/botTurnNote";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

export const nukoCopyBotTurn = (source: {
  readonly nukoBotTurn?: NukoBotTurn | undefined;
  readonly nukoBotGroup?: NukoBotGroupMeta | undefined;
  readonly nukoSenderDevice?: string | undefined;
  readonly nukoAnswerBy?: "reply" | "tool" | undefined;
  readonly nukoOwnWorker?: true | undefined;
  readonly nukoNeedsAnswer?: boolean | undefined;
  readonly nukoOwedTo?: NukoOwedTo | undefined;
  readonly nukoAskingRuns?: ReadonlyArray<NukoAskingRun> | undefined;
  readonly nukoStoppedWorkOf?: ReadonlyArray<RunId | null> | undefined;
  readonly nukoCutsByAgents?: number | undefined;
}): {
  readonly nukoBotTurn?: NukoBotTurn;
  readonly nukoBotGroup?: NukoBotGroupMeta;
  readonly nukoSenderDevice?: string;
  readonly nukoAnswerBy?: "reply" | "tool";
  readonly nukoOwnWorker?: true;
  readonly nukoNeedsAnswer?: boolean;
  readonly nukoOwedTo?: NukoOwedTo;
  readonly nukoAskingRuns?: ReadonlyArray<NukoAskingRun>;
  readonly nukoStoppedWorkOf?: ReadonlyArray<RunId | null>;
  readonly nukoCutsByAgents?: number;
} => ({
  ...(source.nukoBotTurn === undefined ? {} : { nukoBotTurn: source.nukoBotTurn }),
  ...(source.nukoBotGroup === undefined ? {} : { nukoBotGroup: source.nukoBotGroup }),
  ...(source.nukoSenderDevice === undefined ? {} : { nukoSenderDevice: source.nukoSenderDevice }),
  ...(source.nukoAnswerBy === undefined ? {} : { nukoAnswerBy: source.nukoAnswerBy }),
  ...(source.nukoOwnWorker === undefined ? {} : { nukoOwnWorker: source.nukoOwnWorker }),
  ...(source.nukoNeedsAnswer === undefined ? {} : { nukoNeedsAnswer: source.nukoNeedsAnswer }),
  ...(source.nukoOwedTo === undefined ? {} : { nukoOwedTo: source.nukoOwedTo }),
  ...(source.nukoAskingRuns === undefined ? {} : { nukoAskingRuns: source.nukoAskingRuns }),
  ...(source.nukoStoppedWorkOf === undefined
    ? {}
    : { nukoStoppedWorkOf: source.nukoStoppedWorkOf }),
  ...(source.nukoCutsByAgents === undefined ? {} : { nukoCutsByAgents: source.nukoCutsByAgents }),
});

export const nukoOwnTurnOf = (
  run: Pick<OrchestrationV2Run, "explicitQueue" | "nukoOwnTurnFrom" | "freshContext">,
  message: { readonly nukoCutsByAgents?: number | undefined },
) => ({
  ...(run.freshContext === true && message.nukoCutsByAgents === undefined
    ? { freshContext: true as const }
    : {}),
  ...(run.explicitQueue === true ? { explicitQueue: true as const } : {}),
  ...(run.nukoOwnTurnFrom === undefined ? {} : { nukoOwnTurnFrom: run.nukoOwnTurnFrom }),
});
