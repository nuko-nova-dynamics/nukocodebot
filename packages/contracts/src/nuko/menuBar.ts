import * as Schema from "effect/Schema";

/** A Bot on the menu bar: resting, working, or waiting on the owner (it asked, or it stopped). */
export const NukoMenuBarBotState = Schema.Literals(["idle", "working", "attention"]);
export type NukoMenuBarBotState = typeof NukoMenuBarBotState.Type;

const NUKO_MENU_BAR_MAX_BOTS = 200;
const NUKO_MENU_BAR_TITLE_MAX_CHARS = 200;
// A 64px avatar PNG with its dot stays well under this.
const NUKO_MENU_BAR_ICON_MAX_CHARS = 65_536;

export const NukoMenuBarBot = Schema.Struct({
  environmentId: Schema.String.check(Schema.isMaxLength(256)),
  threadId: Schema.String.check(Schema.isMaxLength(256)),
  title: Schema.String.check(Schema.isMaxLength(NUKO_MENU_BAR_TITLE_MAX_CHARS)),
  state: NukoMenuBarBotState,
  /** Requests waiting on the owner: the Bot's own and its workers'. */
  needsYou: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
  /** The avatar as a PNG data URL, with the needs-you dot drawn on; null until it is drawn. */
  icon: Schema.NullOr(
    Schema.String.check(
      Schema.isMaxLength(NUKO_MENU_BAR_ICON_MAX_CHARS),
      Schema.isPattern(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i),
    ),
  ),
});
export type NukoMenuBarBot = typeof NukoMenuBarBot.Type;

export const NukoMenuBarBots = Schema.Struct({
  bots: Schema.Array(NukoMenuBarBot).check(Schema.isMaxLength(NUKO_MENU_BAR_MAX_BOTS)),
});
export type NukoMenuBarBots = typeof NukoMenuBarBots.Type;

/** What the desktop preload adds to `window.desktopBridge` for the menu-bar icon. */
export interface NukoMenuBarBridge {
  readonly setBots: (bots: NukoMenuBarBots) => Promise<void>;
}

/** The icon's state: any Bot waiting on the owner, else any Bot working, else idle. */
export function nukoMenuBarOverallState(
  bots: ReadonlyArray<{ readonly state: NukoMenuBarBotState }>,
): NukoMenuBarBotState {
  if (bots.some((bot) => bot.state === "attention")) return "attention";
  if (bots.some((bot) => bot.state === "working")) return "working";
  return "idle";
}

// A click in the menu reaches the renderer as a desktop menu action, which also brings the
// main window forward (or opens it).
const OPEN_BOT_ACTION_PREFIX = "nuko-open-bot:";

export function nukoMenuBarOpenBotAction(bot: {
  readonly environmentId: string;
  readonly threadId: string;
}): string {
  return `${OPEN_BOT_ACTION_PREFIX}${encodeURIComponent(bot.environmentId)}/${encodeURIComponent(bot.threadId)}`;
}

/** The Bot a menu action opens, or null when the action is not one of these. */
export function nukoMenuBarParseOpenBotAction(
  action: string,
): { readonly environmentId: string; readonly threadId: string } | null {
  if (!action.startsWith(OPEN_BOT_ACTION_PREFIX)) return null;
  const parts = action.slice(OPEN_BOT_ACTION_PREFIX.length).split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return null;
  try {
    return {
      environmentId: decodeURIComponent(parts[0]!),
      threadId: decodeURIComponent(parts[1]!),
    };
  } catch {
    return null;
  }
}
