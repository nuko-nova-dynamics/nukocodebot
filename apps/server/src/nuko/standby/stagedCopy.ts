import type { CopyRequest } from "./peerCopy.ts";

type CopyChunk = Extract<CopyRequest, { readonly op: "chunk" }>;

export interface StagedCopy {
  readonly revision: number;
  readonly total: number;
  readonly chunks: Map<number, string>;
  readonly expiresAt: number;
}

export function stageChunk(
  current: StagedCopy | undefined,
  chunk: CopyChunk,
  now: number,
): StagedCopy | undefined {
  if (chunk.index >= chunk.total) return undefined;
  const active = current !== undefined && current.expiresAt > now ? current : undefined;
  if (active !== undefined && active.revision > chunk.revision) return undefined;
  const next =
    active?.revision === chunk.revision
      ? active
      : {
          revision: chunk.revision,
          total: chunk.total,
          chunks: new Map<number, string>(),
          expiresAt: now + 300_000,
        };
  if (next.total !== chunk.total) return undefined;
  const previous = next.chunks.get(chunk.index);
  if (previous !== undefined && previous !== chunk.text) return undefined;
  next.chunks.set(chunk.index, chunk.text);
  return next;
}

export function assembleCopy(
  staged: StagedCopy | undefined,
  revision: number,
  now: number,
): string | undefined {
  return staged === undefined ||
    staged.expiresAt <= now ||
    staged.revision !== revision ||
    staged.chunks.size !== staged.total
    ? undefined
    : Array.from({ length: staged.total }, (_, index) => staged.chunks.get(index)).join("");
}
