import {
  type NukoMenuBarBot,
  NukoMenuBarBots,
  type NukoMenuBarBotState,
  nukoMenuBarOpenBotAction,
  nukoMenuBarOverallState,
} from "@t3tools/contracts/nuko/menuBar";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { nukoMenuBarGlyph } from "./menuBarGlyph.ts";
import { NUKO_MENU_BAR_BOTS_CHANNEL, nukoMenuBarEnabled } from "./menuBarShared.ts";

const { logWarning } = makeComponentLogger("nuko-menu-bar");

class NukoMenuBarTrayError extends Schema.TaggedError<NukoMenuBarTrayError>()(
  "NukoMenuBarTrayError",
  { cause: Schema.Defect() },
) {}

const ICON_PX = 16;
const MENU_ICON_PX = 16;
// Stable across launches, so macOS keeps the icon where the owner dragged it.
const TRAY_GUID = "6f1e5f4e-9a37-4b8e-8f43-6c0b9d0d4a21";

function glyphImage(state: NukoMenuBarBotState): Electron.NativeImage {
  const image = Electron.nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const size = ICON_PX * scaleFactor;
    image.addRepresentation({
      scaleFactor,
      width: size,
      height: size,
      buffer: Buffer.from(nukoMenuBarGlyph(state, size)),
    });
  }
  image.setTemplateImage(true);
  return image;
}

/** Avatars repeat across updates; each is decoded and scaled once. */
function makeAvatarImages() {
  const cache = new Map<string, Electron.NativeImage>();
  return (dataUrl: string | null): Electron.NativeImage | undefined => {
    if (dataUrl === null) return undefined;
    const cached = cache.get(dataUrl);
    if (cached !== undefined) return cached;
    const source = Electron.nativeImage.createFromDataURL(dataUrl);
    if (source.isEmpty()) return undefined;
    const image = Electron.nativeImage.createEmpty();
    for (const scaleFactor of [1, 2]) {
      const size = MENU_ICON_PX * scaleFactor;
      image.addRepresentation({
        scaleFactor,
        dataURL: source.resize({ width: size, height: size, quality: "best" }).toDataURL(),
      });
    }
    // Avatars change rarely; drop the oldest past a few hundred.
    if (cache.size >= 400) cache.delete(cache.keys().next().value!);
    cache.set(dataUrl, image);
    return image;
  };
}

function needsYouLabel(count: number): string {
  return count === 1
    ? m(msg({ context: "menu-bar Bot list: the Bot waits on the user" })`Needs you`)
    : m(msg`${{ count: String(count) }} need you`);
}

/** What a Bot's row says under its name, or nothing while it rests. */
function nukoMenuBarSublabel(bot: NukoMenuBarBot): string | undefined {
  if (bot.needsYou > 0) return needsYouLabel(bot.needsYou);
  if (bot.state === "attention")
    return m(msg({ context: "menu-bar Bot list: the Bot's run failed" })`Stopped`);
  if (bot.state === "working")
    return m(msg({ context: "menu-bar Bot list: the Bot is running" })`Working`);
  return undefined;
}

/**
 * The menu under the icon: one row per Bot, in the sidebar's order, then Open Nuko. `bots` is
 * null while no window reports them (macOS keeps running after its last window closes).
 */
export function nukoMenuBarMenuTemplate(
  bots: ReadonlyArray<NukoMenuBarBot> | null,
  handlers: {
    readonly openBot: (bot: NukoMenuBarBot) => void;
    readonly openApp: () => void;
    readonly icon: (dataUrl: string | null) => Electron.NativeImage | undefined;
  },
): Electron.MenuItemConstructorOptions[] {
  const rows: Electron.MenuItemConstructorOptions[] =
    bots === null
      ? [{ label: m(msg("Open Nuko to see your Bots")), enabled: false }]
      : bots.length === 0
        ? [{ label: m(msg("No Bots yet")), enabled: false }]
        : bots.map((bot) => {
            const sublabel = nukoMenuBarSublabel(bot);
            const icon = handlers.icon(bot.icon);
            return {
              // A single & marks a mnemonic in a menu label.
              label: bot.title.replaceAll("&", "&&"),
              ...(sublabel === undefined ? {} : { sublabel }),
              ...(icon === undefined ? {} : { icon }),
              click: () => handlers.openBot(bot),
            };
          });
  return [...rows, { type: "separator" }, { label: m(msg("Open Nuko")), click: handlers.openApp }];
}

const sameBots = (a: ReadonlyArray<NukoMenuBarBot>, b: ReadonlyArray<NukoMenuBarBot>) =>
  a.length === b.length &&
  a.every((bot, index) => {
    const other = b[index]!;
    return (
      bot.environmentId === other.environmentId &&
      bot.threadId === other.threadId &&
      bot.title === other.title &&
      bot.state === other.state &&
      bot.needsYou === other.needsYou &&
      bot.icon === other.icon
    );
  });

function toolTip(state: NukoMenuBarBotState): string {
  switch (state) {
    case "attention":
      return m(msg("Nuko: a Bot needs you"));
    case "working":
      return m(msg("Nuko: Bots are working"));
    default:
      return "Nuko";
  }
}

/**
 * Shows a Bot face in the macOS menu bar: idle, working while any Bot works, and with a dot while
 * any Bot needs the owner, who also sees the count beside it. Its menu lists the Bots the renderer
 * reports, and a click opens that Bot's chat in the main window.
 */
export const installNukoMenuBarTray = Effect.fn("nuko.menuBar.install")(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  if (!nukoMenuBarEnabled(platform, env)) return;
  const ipc = yield* DesktopIpc.DesktopIpc;
  const context = yield* Effect.context<DesktopWindow.DesktopWindow>();
  const runFork = Effect.runForkWith(context);
  const run = (
    action: string,
    effect: Effect.Effect<void, DesktopWindow.DesktopWindowError, DesktopWindow.DesktopWindow>,
  ) =>
    void runFork(
      effect.pipe(Effect.catchCause((cause) => logWarning(`menu-bar ${action} failed`, { cause }))),
    );

  const glyphs = new Map<NukoMenuBarBotState, Electron.NativeImage>();
  const glyph = (state: NukoMenuBarBotState) => {
    let image = glyphs.get(state);
    if (image === undefined) {
      image = glyphImage(state);
      glyphs.set(state, image);
    }
    return image;
  };
  const icon = makeAvatarImages();

  const tray = yield* Effect.try({
    try: () => new Electron.Tray(glyph("idle"), TRAY_GUID),
    catch: (cause) => new NukoMenuBarTrayError({ cause }),
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("menu-bar icon unavailable", { cause }).pipe(Effect.as(null)),
    ),
  );
  if (tray === null) return;

  let bots: ReadonlyArray<NukoMenuBarBot> | null = null;
  // The renderer that reports the Bots. When it goes away, so does what the icon knows.
  let reporter: number | null = null;
  const watchReporter = (id: number | undefined) => {
    if (id === undefined || id === reporter) return;
    reporter = id;
    Electron.webContents.fromId(id)?.once("destroyed", () => {
      if (reporter !== id) return;
      reporter = null;
      bots = null;
      render();
    });
  };
  const render = () => {
    if (tray.isDestroyed()) return;
    const state = nukoMenuBarOverallState(bots ?? []);
    const needsYou = (bots ?? []).reduce((sum, bot) => sum + bot.needsYou, 0);
    tray.setImage(glyph(state));
    tray.setToolTip(toolTip(state));
    if (platform === "darwin") {
      tray.setTitle(needsYou > 0 ? String(needsYou) : "", { fontType: "monospacedDigit" });
    }
    // Linux reads the menu once per setContextMenu, so it is set again on every change.
    tray.setContextMenu(
      Electron.Menu.buildFromTemplate(
        nukoMenuBarMenuTemplate(bots, {
          icon,
          openBot: (bot) =>
            run(
              "open Bot",
              Effect.flatMap(DesktopWindow.DesktopWindow, (window) =>
                window.dispatchMenuAction(nukoMenuBarOpenBotAction(bot)),
              ),
            ),
          openApp: () =>
            run(
              "open app",
              Effect.flatMap(DesktopWindow.DesktopWindow, (window) => window.activate),
            ),
        }),
      ),
    );
  };
  render();

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: NUKO_MENU_BAR_BOTS_CHANNEL,
      payload: NukoMenuBarBots,
      result: Schema.Void,
      handler: (next, event) =>
        Effect.sync(() => {
          watchReporter(event?.sender.id);
          if (bots !== null && sameBots(bots, next.bots)) return;
          bots = next.bots;
          render();
        }),
    }),
  );
  const stopLocale = onLocaleChange(render);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopLocale();
      if (!tray.isDestroyed()) tray.destroy();
    }),
  );
});
