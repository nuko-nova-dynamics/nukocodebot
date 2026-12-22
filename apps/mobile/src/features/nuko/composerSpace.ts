export function nukoComposerSpace(input: {
  readonly overlayHeight: number;
  readonly rowHeight: number | null;
  readonly animatedRowHeight: number;
}): number {
  "worklet";
  const { overlayHeight, rowHeight, animatedRowHeight } = input;
  if (rowHeight === null || animatedRowHeight <= 0) return overlayHeight;
  return overlayHeight + animatedRowHeight - rowHeight;
}
