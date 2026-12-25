import { DesktopWindowMaterialSchema } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { NukoGlassWindow } from "./glassWindow.ts";
import {
  NUKO_GET_WINDOW_MATERIAL_CHANNEL,
  NUKO_SET_GLASS_WINDOW_CHANNEL,
} from "./glassWindowChannels.ts";

// nuko: the bridge's getWindowMaterial (sync, for the boot script) and setGlassWindow.
const getWindowMaterial = DesktopIpc.makeSyncIpcMethod({
  channel: NUKO_GET_WINDOW_MATERIAL_CHANNEL,
  result: DesktopWindowMaterialSchema,
  handler: Effect.fn("desktop.nuko.glassWindow.getWindowMaterial")(function* () {
    return yield* (yield* NukoGlassWindow).material;
  }),
});

const setGlassWindow = DesktopIpc.makeIpcMethod({
  channel: NUKO_SET_GLASS_WINDOW_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopWindowMaterialSchema,
  handler: Effect.fn("desktop.nuko.glassWindow.setGlassWindow")(function* (glass) {
    const { material, changed } = yield* (yield* NukoGlassWindow).setGlass(glass);
    // syncAppearance puts every app window on the saved material.
    if (changed) yield* (yield* DesktopWindow.DesktopWindow).syncAppearance;
    return material;
  }),
});

export const installNukoGlassWindowIpc = Effect.fn("desktop.nuko.glassWindow.installIpc")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    yield* ipc.handleSync(getWindowMaterial);
    yield* ipc.handle(setGlassWindow);
  },
);
