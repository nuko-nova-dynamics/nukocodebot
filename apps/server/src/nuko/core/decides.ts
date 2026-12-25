import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerSettingsService } from "../../serverSettings.ts";
import { nukoRunsNextHoweverTheTurnEnds } from "../ownerRunsNext.ts";

type Thread = Parameters<typeof nukoIsBot>[0];
type Message = Parameters<typeof nukoRunsNextHoweverTheTurnEnds>[1];

export const nukoCoreDecides = (
  thread: Thread,
  settings: { readonly nukoCoreDecidesBotTurns: boolean } | null,
) => settings?.nukoCoreDecidesBotTurns === true && nukoIsBot(thread);

export const makeNukoComesBackUnread = Effect.map(
  Effect.serviceOption(ServerSettingsService),
  (service) =>
    (
      thread: Thread,
      message: Message | Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
    ) =>
      nukoRunsNextHoweverTheTurnEnds(thread, message) || Option.isNone(service)
        ? Effect.succeed(nukoRunsNextHoweverTheTurnEnds(thread, message))
        : service.value.getSettings.pipe(
            Effect.map((settings) => nukoCoreDecides(thread, settings)),
            Effect.orElseSucceed(() => false),
          ),
);
