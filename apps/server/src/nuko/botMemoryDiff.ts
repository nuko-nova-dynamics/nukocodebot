// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic section digest hashing.
import * as NodeCrypto from "node:crypto";

/**
 * Differential Bot Memory Reader (`sinceToken` delta protocol).
 * Computes section-level digests so repeat reads only transfer changed sections.
 */

export interface BotMemoryDiffResult<T extends Readonly<Record<string, unknown>>> {
  readonly syncToken: string;
  readonly changedSections: ReadonlyArray<string>;
  readonly unchangedSections: ReadonlyArray<string>;
  readonly delta: Partial<T>;
  readonly fullBytes: number;
  readonly deltaBytes: number;
  readonly savingsRatio: number;
}

const canonicalizeValue = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) {
      out[key] = canonicalizeValue(child);
    }
  }
  return out;
};

/** Deterministic short SHA-256 digest of a section payload, independent of key insertion order. */
export function computeSectionDigest(value: unknown): string {
  const canonical = JSON.stringify(canonicalizeValue(value));
  return NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** Encodes a section-digest map into an opaque base64url `syncToken`. */
function encodeBotMemorySyncToken(digests: Readonly<Record<string, string>>): string {
  const ordered: Record<string, string> = {};
  for (const key of Object.keys(digests).toSorted()) {
    const digest = digests[key];
    if (digest !== undefined) ordered[key] = digest;
  }
  const payload = JSON.stringify({ v: 1, d: ordered });
  return Buffer.from(payload, "utf8").toString("base64url");
}

/** Decodes a `syncToken` produced by `encodeBotMemorySyncToken`; returns `null` if invalid. */
export function decodeBotMemorySyncToken(
  token: string | undefined,
): Readonly<Record<string, string>> | null {
  if (token === undefined || token.trim() === "") return null;
  try {
    const decoded = JSON.parse(Buffer.from(token.trim(), "base64url").toString("utf8")) as unknown;
    if (
      typeof decoded !== "object" ||
      decoded === null ||
      (decoded as { v?: unknown }).v !== 1 ||
      typeof (decoded as { d?: unknown }).d !== "object" ||
      (decoded as { d?: unknown }).d === null ||
      Array.isArray((decoded as { d?: unknown }).d)
    ) {
      return null;
    }
    const rawMap = (decoded as { d: Record<string, unknown> }).d;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMap)) {
      if (typeof v === "string" && /^[0-9a-f]{8,64}$/u.test(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Compares a Bot memory snapshot against an optional previous `sinceToken` and returns only
 * sections whose content changed (plus the new `syncToken` and byte-savings metrics).
 */
export function diffBotMemorySnapshot<T extends Readonly<Record<string, unknown>>>(input: {
  readonly snapshot: T;
  readonly sinceToken?: string | undefined;
}): BotMemoryDiffResult<T> {
  const prevDigests = decodeBotMemorySyncToken(input.sinceToken);
  const nextDigests: Record<string, string> = {};
  const changedSections: string[] = [];
  const unchangedSections: string[] = [];
  const delta: Record<string, unknown> = {};

  for (const key of Object.keys(input.snapshot).toSorted()) {
    const value = input.snapshot[key];
    if (value === undefined) continue;
    const digest = computeSectionDigest(value);
    nextDigests[key] = digest;
    if (prevDigests !== null && prevDigests[key] === digest) {
      unchangedSections.push(key);
    } else {
      changedSections.push(key);
      delta[key] = value;
    }
  }

  const syncToken = encodeBotMemorySyncToken(nextDigests);
  const fullBytes = Buffer.byteLength(JSON.stringify(input.snapshot), "utf8");
  const deltaBytes = Buffer.byteLength(
    JSON.stringify({ syncToken, unchangedSections, delta }),
    "utf8",
  );
  const savingsRatio =
    fullBytes <= 0 ? 0 : Math.max(0, Math.min(1, (fullBytes - deltaBytes) / fullBytes));

  return {
    syncToken,
    changedSections,
    unchangedSections,
    delta: delta as Partial<T>,
    fullBytes,
    deltaBytes,
    savingsRatio,
  };
}
