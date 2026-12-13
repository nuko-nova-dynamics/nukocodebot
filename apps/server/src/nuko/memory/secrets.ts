import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";

import { credentialFloorMatch } from "../credentialFloor.ts";

// Values shaped like secrets: provider tokens, JWTs, URLs with credentials, private keys, and
// assignments to a name that says it holds a secret.
const SECRET_SHAPES = [
  /\b(?:sk-|sk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|xapp-|npm_|hf_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/u,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\b[\w-]*(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"']{6,}/iu,
];

const holdsSecretValuePlain = (text: string): boolean =>
  SECRET_SHAPES.some((shape) => shape.test(text));

// Bounded base64/base64url token scan (including URL percent-encoded +, /, =) so trivially
// encoded credentials are caught and masked in prose, assignments, and URL query parameters.
const BASE64_CANDIDATE =
  /(?<![A-Za-z0-9+/_-])(?:[A-Za-z0-9+/_-]|%2[bBfF]){16,65536}(?:=|%3[dD]){0,2}(?![A-Za-z0-9+/=_-]|%2[bBfF]|%3[dD])/gu;
const OVERLONG_BASE64_CANDIDATE =
  /(?<![A-Za-z0-9+/_-])(?:[A-Za-z0-9+/_-]|%2[bBfF]){65537,}(?:=|%3[dD]){0,2}(?![A-Za-z0-9+/=_-]|%2[bBfF]|%3[dD])/gu;
const MAX_BASE64_CANDIDATES = 64;

const decodeBase64Candidate = (token: string): string | undefined => {
  const unescaped = token.replace(/%2b/giu, "+").replace(/%2f/giu, "/").replace(/%3d/giu, "=");
  const normalized = unescaped.replace(/-/gu, "+").replace(/_/gu, "/");
  if (normalized.length % 4 === 1) return undefined;
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  const decoded = Buffer.from(padded, "base64").toString("utf8");
  if (decoded.length < 10 || decoded.includes("\uFFFD") || /[\x00-\x08\x0E-\x1F]/u.test(decoded)) {
    return undefined;
  }
  return decoded;
};

const BASE64_CONTINUATION_LINE =
  /^[ \t]*\r?\n[ \t]*([A-Za-z0-9+/_-]{2,65536}={0,2})(?=[ \t]*(?:\r?\n|$))/u;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/u;
const MAX_WRAPPED_BASE64_LINES = 128;

/**
 * Extends a base64 token across consecutive newline-wrapped base64 lines (e.g. `base64` CLI
 * output for a PEM private key) so the entire wrapped block is checked and masked together.
 */
const readWrappedBase64 = (
  text: string,
  token: string,
  endIndex: number,
): { readonly joined: string; readonly end: number } => {
  let end = endIndex;
  let joined = token;
  if (token.endsWith("=")) return { joined, end };
  const initialDecoded = decodeBase64Candidate(joined);
  if (initialDecoded !== undefined && PRIVATE_KEY_END.test(initialDecoded)) {
    return { joined, end };
  }
  for (let lines = 0; lines < MAX_WRAPPED_BASE64_LINES; lines += 1) {
    const next = BASE64_CONTINUATION_LINE.exec(text.slice(end));
    if (next === null) break;
    const part = next[1] ?? "";
    joined += part;
    end += next[0].length;
    if (part.endsWith("=") || joined.length > 65_536) break;
    const decoded = decodeBase64Candidate(joined);
    if (decoded !== undefined && PRIVATE_KEY_END.test(decoded)) break;
  }
  return { joined, end };
};

const base64SecretSpansWithStatus = (
  text: string,
  maxCandidates = MAX_BASE64_CANDIDATES,
): { readonly spans: ReadonlyArray<Span>; readonly exhaustedAt: number | null } => {
  const spans: Array<Span> = [];
  let checked = 0;
  let coveredUntil = 0;
  for (const match of text.matchAll(BASE64_CANDIDATE)) {
    if (match.index < coveredUntil) continue;
    if (checked >= maxCandidates) {
      return { spans, exhaustedAt: match.index };
    }
    checked += 1;
    const token = match[0];
    // Already caught by plain patterns (e.g. raw `sk_live_...` or JWTs) without decoding.
    if (holdsSecretValuePlain(token)) continue;
    const decoded = decodeBase64Candidate(token);
    if (decoded !== undefined && holdsSecretValuePlain(decoded)) {
      let spanEnd = match.index + token.length;
      if (startsPrivateKey(decoded)) {
        spanEnd = readWrappedBase64(text, token, spanEnd).end;
        coveredUntil = spanEnd;
      }
      spans.push([match.index, spanEnd]);
      continue;
    }
    // Narrow line-wrapping can split a PEM header across lines 1 and 2 of a wrapped base64 block.
    if (decoded !== undefined && decoded.includes("-----BEGIN ")) {
      const wrapped = readWrappedBase64(text, token, match.index + token.length);
      if (wrapped.end > match.index + token.length) {
        const joinedDecoded = decodeBase64Candidate(wrapped.joined);
        if (joinedDecoded !== undefined && holdsSecretValuePlain(joinedDecoded)) {
          coveredUntil = wrapped.end;
          spans.push([match.index, wrapped.end]);
        }
      }
    }
  }
  return { spans, exhaustedAt: null };
};

const base64SecretSpans = (text: string): ReadonlyArray<Span> =>
  base64SecretSpansWithStatus(text).spans;

const holdsSecretPlain = (text: string): boolean =>
  holdsSecretValue(text) || credentialFloorMatch([text]) !== undefined;

/**
 * Text a memory engine must not learn from or be queried with: a secret value, or a command or
 * path the credential check flags, in the text or in a quote it carries.
 */
export const holdsSecret = (text: string): boolean =>
  holdsSecretPlain(text) || quotesHoldSecret(text);

/**
 * A quote carries its words and the text around them percent-encoded in its citation link, so
 * they are checked decoded. Quoting only a value leaves its name in the prefix, so the three are
 * read as one text.
 */
export const quotesHoldSecret = (text: string): boolean =>
  collectAssistantCitations(text).some(
    ({ citation }) =>
      holdsSecretPlain(`${citation.prefix}${citation.text}${citation.suffix}`) ||
      (citation.comment !== undefined && holdsSecretPlain(citation.comment)),
  );

/**
 * Like `quotesHoldSecret`, but checks only for secret values (`holdsSecretValue`), so previews
 * catch opaque credentials quoted without their key label while keeping benign file/path mentions.
 */
export const quotesHoldSecretValue = (text: string): boolean =>
  collectAssistantCitations(text).some(
    ({ citation }) =>
      holdsSecretValue(`${citation.prefix}${citation.text}${citation.suffix}`) ||
      (citation.comment !== undefined && holdsSecretValue(citation.comment)),
  );

/**
 * Text that shows a secret's value. Text that only names a credential file or command holds
 * none, so what the owner reads (a preview, an alert, a progress line) and the quote of his words a
 * worker receives are judged by this, not by `holdsSecret`.
 */
export function holdsSecretValue(text: string): boolean {
  return holdsSecretValuePlain(text) || base64SecretSpans(text).length > 0;
}

const SECRET_MASK = "[secret withheld]";

// A private key's whole block, not only the header line the shape above finds.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;
const GLOBAL_SHAPES = SECRET_SHAPES.map((shape) => new RegExp(shape.source, `${shape.flags}g`));

export type Span = readonly [start: number, end: number];

/**
 * Where `text` holds a secret value: one the shapes above find, a private key's block, or a
 * base64-encoded secret value. A line that only names a credential file or command (`~/.ssh`,
 * `cat .env`) holds no value and stays: what a Bot reads back from a file or a command must still
 * say which files and commands it means.
 */
export const secretSpans = (text: string): ReadonlyArray<Span> => {
  const spans: Array<Span> = [];
  for (const shape of [PRIVATE_KEY_BLOCK, ...GLOBAL_SHAPES])
    for (const match of text.matchAll(shape))
      spans.push([match.index, match.index + match[0].length]);
  spans.push(...base64SecretSpans(text));
  return spans;
};

/** Whether `text` shows the start of a private key, whose body no shape recognizes line by line. */
export const startsPrivateKey = (text: string): boolean =>
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(text);

const mergeSpansInRange = (
  spans: ReadonlyArray<Span>,
  from: number,
  to: number,
): ReadonlyArray<Span> => {
  const clipped = spans
    .map(([start, end]): Span => [Math.max(start, from), Math.min(end, to)])
    .filter(([start, end]) => start < end)
    .toSorted((left, right) => left[0] - right[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of clipped) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
};

const countNewlines = (slice: string): number => {
  let count = 0;
  for (let i = 0; i < slice.length; i += 1) {
    if (slice.charCodeAt(i) === 0x0a) count += 1;
  }
  return count;
};

const applyMaskedSpans = (
  text: string,
  from: number,
  to: number,
  merged: ReadonlyArray<Span>,
  preserveNewlines: boolean,
) => {
  let masked = "";
  let at = from;
  for (const [start, end] of merged) {
    const replacement = preserveNewlines
      ? SECRET_MASK + "\n".repeat(countNewlines(text.slice(start, end)))
      : SECRET_MASK;
    masked += text.slice(at, start) + replacement;
    at = end;
  }
  return { text: masked + text.slice(at, to), masked: merged.length };
};

/**
 * `text` from `from` to `to`, with each secret found in the whole of `text` replaced by
 * `SECRET_MASK`, so text around the range decides what inside it is a secret.
 */
export const maskSecretsIn = (text: string, from = 0, to = text.length) => {
  const merged = mergeSpansInRange(secretSpans(text), from, to);
  return applyMaskedSpans(text, from, to, merged, false);
};

const MAX_WINDOWED_BASE64_CANDIDATES = 2_048;

const isBase64CharCode = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) || // A-Z
  (code >= 0x61 && code <= 0x7a) || // a-z
  (code >= 0x30 && code <= 0x39) || // 0-9
  code === 0x2b || // +
  code === 0x2f || // /
  code === 0x5f || // _
  code === 0x2d; // -

const isEncodedB64EscapeAt = (text: string, index: number): boolean => {
  if (index < 0 || index + 2 >= text.length || text.charCodeAt(index) !== 0x25) return false;
  const h1 = text.charCodeAt(index + 1);
  const h2 = text.charCodeAt(index + 2);
  return h1 === 0x32 && (h2 === 0x62 || h2 === 0x42 || h2 === 0x66 || h2 === 0x46); // %2b/%2f
};

const isEncodedEqualsAt = (text: string, index: number): boolean => {
  if (index < 0 || index + 2 >= text.length || text.charCodeAt(index) !== 0x25) return false;
  const h1 = text.charCodeAt(index + 1);
  const h2 = text.charCodeAt(index + 2);
  return h1 === 0x33 && (h2 === 0x64 || h2 === 0x44); // %3d
};

/** Linear-time scan of a contiguous base64/percent-escaped run starting at index 0. */
const leadingEdgeBase64End = (text: string): number => {
  let i = 0;
  let units = 0;
  while (i < text.length) {
    if (isBase64CharCode(text.charCodeAt(i))) {
      i += 1;
      units += 1;
    } else if (isEncodedB64EscapeAt(text, i)) {
      i += 3;
      units += 1;
    } else {
      break;
    }
  }
  for (let pad = 0; pad < 2 && i < text.length; pad += 1) {
    if (text.charCodeAt(i) === 0x3d) i += 1;
    else if (isEncodedEqualsAt(text, i)) i += 3;
    else break;
  }
  return units >= 16 ? i : 0;
};

/** Linear-time scan of a contiguous base64/percent-escaped run ending at `text.length`. */
const trailingEdgeBase64Start = (text: string): number => {
  let i = text.length;
  // Allow a partial percent escape at the exact cut edge (`%`, `%2`, `%3`).
  if (
    i >= 2 &&
    text.charCodeAt(i - 2) === 0x25 &&
    (text.charCodeAt(i - 1) === 0x32 || text.charCodeAt(i - 1) === 0x33)
  ) {
    i -= 2;
  } else if (i >= 1 && text.charCodeAt(i - 1) === 0x25) {
    i -= 1;
  }
  for (let pad = 0; pad < 2 && i > 0; pad += 1) {
    if (text.charCodeAt(i - 1) === 0x3d) i -= 1;
    else if (i >= 3 && isEncodedEqualsAt(text, i - 3)) i -= 3;
    else break;
  }
  let units = 0;
  while (i > 0) {
    if (i >= 3 && isEncodedB64EscapeAt(text, i - 3)) {
      i -= 3;
      units += 1;
    } else if (isBase64CharCode(text.charCodeAt(i - 1))) {
      i -= 1;
      units += 1;
    } else {
      break;
    }
  }
  return units >= 16 ? i : text.length;
};

/**
 * Whole-buffer fail-closed secret masking: withholds overlong (>64 KB) or edge-cut base64 runs
 * and any tail past the 2,048-candidate cap, optionally preserving line numbers across redactions.
 */
export const maskSecretsInWindowed = (
  text: string,
  from = 0,
  to = text.length,
  options?: {
    readonly preserveNewlines?: boolean | undefined;
    readonly cutAtStart?: boolean | undefined;
    readonly cutAtEnd?: boolean | undefined;
  },
) => {
  const spans: Array<Span> = [];
  for (const shape of [PRIVATE_KEY_BLOCK, ...GLOBAL_SHAPES, OVERLONG_BASE64_CANDIDATE]) {
    for (const match of text.matchAll(shape)) {
      spans.push([match.index, match.index + match[0].length]);
    }
  }
  // Fail closed on any contiguous base64 run truncated by the read buffer edge in linear O(k) time.
  if (options?.cutAtStart === true) {
    const leadEnd = leadingEdgeBase64End(text);
    if (leadEnd > from) {
      spans.push([0, leadEnd]);
    }
  }
  if (options?.cutAtEnd === true) {
    const tailStart = trailingEdgeBase64Start(text);
    if (tailStart < to) {
      spans.push([tailStart, text.length]);
    }
  }
  const { spans: b64Spans, exhaustedAt } = base64SecretSpansWithStatus(
    text,
    MAX_WINDOWED_BASE64_CANDIDATES,
  );
  for (const span of b64Spans) spans.push(span);
  if (exhaustedAt !== null) {
    spans.push([exhaustedAt, text.length]);
  }
  const merged = mergeSpansInRange(spans, from, to);
  return applyMaskedSpans(text, from, to, merged, options?.preserveNewlines === true);
};

const holdsSecretValueFailClosed = (text: string): boolean => {
  if (holdsSecretValuePlain(text)) return true;
  if (OVERLONG_BASE64_CANDIDATE.test(text)) {
    OVERLONG_BASE64_CANDIDATE.lastIndex = 0;
    return true;
  }
  const { spans, exhaustedAt } = base64SecretSpansWithStatus(text, MAX_WINDOWED_BASE64_CANDIDATES);
  return spans.length > 0 || exhaustedAt !== null;
};

const MAX_CITATION_DEPTH = 4;

const citationTextHoldsSecret = (text: string, depth = 0): boolean => {
  if (holdsSecretValueFailClosed(text)) return true;
  const nested = collectAssistantCitations(text);
  if (nested.length === 0) return false;
  // Fail closed if nested citations exceed the recursion cap.
  if (depth >= MAX_CITATION_DEPTH) return true;
  return nested.some(
    ({ citation }) =>
      citationTextHoldsSecret(`${citation.prefix}${citation.text}${citation.suffix}`, depth + 1) ||
      (citation.comment !== undefined && citationTextHoldsSecret(citation.comment, depth + 1)),
  );
};

/**
 * Masks secrets in plain text and redacts entire assistant citation links whose decoded
 * prefix+text+suffix or comment (including nested citations) holds a secret value.
 */
export const maskSecretsIncludingCitations = (text: string) => {
  let redacted = text;
  let citationMasks = 0;
  for (const { citation, source } of collectAssistantCitations(text)) {
    const combined = `${citation.prefix}${citation.text}${citation.suffix}`;
    if (
      citationTextHoldsSecret(combined, 1) ||
      (citation.comment !== undefined && citationTextHoldsSecret(citation.comment, 1))
    ) {
      redacted = redacted.replaceAll(source, SECRET_MASK);
      citationMasks += 1;
    }
  }
  const plain = maskSecretsIn(redacted);
  return { text: plain.text, masked: plain.masked + citationMasks };
};
