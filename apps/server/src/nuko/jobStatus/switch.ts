import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerSettingsService } from "../../serverSettings.ts";

const isOnIn = ({ getSettings }: Pick<ServerSettingsService["Service"], "getSettings">) =>
  getSettings.pipe(
    Effect.map(({ nukoStatusCard }) => nukoStatusCard),
    Effect.orElseSucceed(() => false),
  );

export const nukoStatusCardSwitch = Effect.serviceOption(ServerSettingsService).pipe(
  Effect.map(Option.match({ onNone: () => Effect.succeed(true), onSome: isOnIn })),
);
