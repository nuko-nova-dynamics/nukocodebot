import type { NukoMenuBarBotState } from "@t3tools/contracts/nuko/menuBar";

// The glyph is drawn on a 16-unit grid and scaled to the pixel size asked for.
const GRID = 16;
const SAMPLES = 4;

const HEAD = { left: 2, top: 4.5, right: 14, bottom: 14.5, radius: 3.2 };
const OUTLINE = 1.4;
const EYE_RADIUS = 1.35;
const EYES = [
  [5.7, 9.4],
  [10.3, 9.4],
] as const;
const ANTENNA = { x: 8, top: 1.9, bottom: 4.5, halfWidth: 0.6, ball: 1.25 };
const DOT = { x: 12.9, y: 4.1, radius: 2.7, clearance: 1.2 };

function roundedRectDistance(x: number, y: number): number {
  const cx = (HEAD.left + HEAD.right) / 2;
  const cy = (HEAD.top + HEAD.bottom) / 2;
  const hx = (HEAD.right - HEAD.left) / 2 - HEAD.radius;
  const hy = (HEAD.bottom - HEAD.top) / 2 - HEAD.radius;
  const dx = Math.abs(x - cx) - hx;
  const dy = Math.abs(y - cy) - hy;
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  return outside + Math.min(Math.max(dx, dy), 0) - HEAD.radius;
}

const inCircle = (x: number, y: number, cx: number, cy: number, r: number) =>
  (x - cx) ** 2 + (y - cy) ** 2 <= r * r;

function covered(state: NukoMenuBarBotState, x: number, y: number): boolean {
  const head = roundedRectDistance(x, y);
  const eye = EYES.some(([ex, ey]) => inCircle(x, y, ex, ey, EYE_RADIUS));
  const antenna =
    inCircle(x, y, ANTENNA.x, ANTENNA.top, ANTENNA.ball) ||
    (Math.abs(x - ANTENNA.x) <= ANTENNA.halfWidth && y >= ANTENNA.top && y <= ANTENNA.bottom);
  // Working fills the face and leaves the eyes open; idle and attention draw its outline.
  const face = state === "working" ? head <= 0 && !eye : (head <= 0 && head >= -OUTLINE) || eye;
  if (state !== "attention") return face || antenna;
  // Attention adds a solid dot at the top right, with a gap around it so it reads at 16px.
  if (inCircle(x, y, DOT.x, DOT.y, DOT.radius)) return true;
  if (inCircle(x, y, DOT.x, DOT.y, DOT.radius + DOT.clearance)) return false;
  return face || antenna;
}

/**
 * The menu-bar Bot face for `state` as a `size`×`size` bitmap: black with coverage in the alpha
 * channel, which is what a macOS template image is. Black is 0 in every channel, so the bytes
 * read the same as RGBA or BGRA, premultiplied or not.
 */
export function nukoMenuBarGlyph(state: NukoMenuBarBotState, size: number): Uint8Array {
  const pixels = new Uint8Array(size * size * 4);
  const scale = GRID / size;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const x = (px + (sx + 0.5) / SAMPLES) * scale;
          const y = (py + (sy + 0.5) / SAMPLES) * scale;
          if (covered(state, x, y)) hits += 1;
        }
      }
      pixels[(py * size + px) * 4 + 3] = Math.round((hits / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return pixels;
}
