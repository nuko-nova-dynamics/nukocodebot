const FACES = 3;
export const FACE = 20;
export const GAP = 6;

export function facesBeside(half: number, label: number): number {
  const room = (half - label) / 2 - GAP;
  return Math.max(1, Math.min(FACES, Math.floor((room + 2) / (FACE + 2))));
}
