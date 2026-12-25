// The iPhone's notification service extension draws a Bot's avatar without JavaScript, so each
// shape's still pose is rendered here into two bundled PNGs: a white body the extension tints with
// the Bot's color, and the eyes drawn over it.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { BotAvatarShape } from "@t3tools/contracts/bots";
import { botAvatarFor, botAvatarStillSvg } from "@t3tools/client-runtime/state/bot-avatar";

const appDirectory = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);
const outputDirectory = NodePath.join(appDirectory, "plugins/nuko-bot-notifications/avatars");
const sharp = NodeModule.createRequire(
  NodePath.resolve(appDirectory, "../../scripts/package.json"),
)("sharp");

const SIZE = 192;
const MARKER = "#123456";
const EYES = /<rect\b[^>]*\bfill="#151515"[^>]*\/>/gu;

function layers(shape: BotAvatarShape): { readonly body: string; readonly eyes: string } {
  const svg = botAvatarStillSvg(
    botAvatarFor("notification-avatar", { shape, color: MARKER }),
    "idle",
    "neutral",
  );
  const fills = svg.split(`fill="${MARKER}"`).length - 1;
  const eyes = svg.match(EYES)?.length ?? 0;
  if (fills !== 1 || eyes === 0) {
    throw new Error(`The ${shape} avatar no longer has one body fill and rect eyes.`);
  }
  return {
    body: svg.replace(EYES, "").replace(`fill="${MARKER}"`, 'fill="#ffffff"'),
    eyes: svg.replace(`fill="${MARKER}"`, 'fill="none"'),
  };
}

async function render(svg: string, file: string) {
  await sharp(Buffer.from(svg), { density: 72 * 4 })
    .resize(SIZE, SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toFile(NodePath.join(outputDirectory, file));
}

NodeFS.rmSync(outputDirectory, { recursive: true, force: true });
NodeFS.mkdirSync(outputDirectory, { recursive: true });
for (const shape of BotAvatarShape.literals) {
  const { body, eyes } = layers(shape);
  await render(body, `${shape}-body.png`);
  await render(eyes, `${shape}-eyes.png`);
}
