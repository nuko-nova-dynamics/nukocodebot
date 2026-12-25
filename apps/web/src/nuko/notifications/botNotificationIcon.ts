import { botAvatarFor, botAvatarStillSvg } from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";

const ICON_SIZE = 128;
const icons = new Map<string, Promise<string | undefined>>();

/**
 * A Bot's avatar as a PNG data URL for a desktop notification's icon. Chromium does not decode an
 * SVG notification icon, so the still pose is drawn to a canvas once per avatar. Undefined when
 * the browser cannot draw it; the notification then shows without one.
 */
export function nukoBotNotificationIcon(
  threadId: string,
  choice: BotAvatarChoice | null | undefined,
): Promise<string | undefined> {
  const avatar = botAvatarFor(threadId, choice);
  const key = `${avatar.definition.id}:${avatar.color}`;
  let icon = icons.get(key);
  if (icon === undefined) {
    const svg = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botAvatarStillSvg(avatar, "idle", "neutral"))}`;
    icon = new Promise<string | undefined>((resolve) => {
      const image = new Image(ICON_SIZE, ICON_SIZE);
      image.addEventListener("load", () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = ICON_SIZE;
          canvas.height = ICON_SIZE;
          canvas.getContext("2d")?.drawImage(image, 0, 0, ICON_SIZE, ICON_SIZE);
          resolve(canvas.toDataURL("image/png"));
        } catch {
          resolve(undefined);
        }
      });
      image.addEventListener("error", () => resolve(undefined));
      image.src = svg;
    });
    icons.set(key, icon);
  }
  return icon;
}
