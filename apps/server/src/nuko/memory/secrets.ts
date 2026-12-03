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
 * Text that shows a secret's value. Text that only names a credential file or command holds
 * none, so what Julio reads (a preview, an alert, a progress line) and the quote of his words a
 * worker receives are judged by this, not by `holdsSecret`.
 */
export function holdsSecretValue(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text));
}

const SECRET_MASK = "[secret withheld]";

// A private key's whole block, not only the header line the shape above finds.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;
const GLOBAL_SHAPES = SECRET_SHAPES.map((shape) => new RegExp(shape.source, `${shape.flags}g`));

type Span = readonly [start: number, end: number];

/**
 * Where `text` holds a secret value: one the shapes above find, or a private key's block. A line
 * that only names a credential file or command (`~/.ssh`, `cat .env`) holds no value and stays:
 * what a Bot reads back from a file or a command must still say which files and commands it means.
 */
const secretSpans = (text: string): ReadonlyArray<Span> => {
  const spans: Array<Span> = [];
  for (const shape of [PRIVATE_KEY_BLOCK, ...GLOBAL_SHAPES])
    for (const match of text.matchAll(shape))
      spans.push([match.index, match.index + match[0].length]);
  return spans;
};

/** Whether `text` shows the start of a private key, whose body no shape recognizes line by line. */
export const startsPrivateKey = (text: string): boolean =>
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(text);

/**
 * `text` from `from` to `to`, with each secret found in the whole of `text` replaced by
 * `SECRET_MASK`, so text around the range decides what inside it is a secret.
 */
export const maskSecretsIn = (text: string, from = 0, to = text.length) => {
  const clipped = secretSpans(text)
    .map(([start, end]): Span => [Math.max(start, from), Math.min(end, to)])
    .filter(([start, end]) => start < end)
    .toSorted((left, right) => left[0] - right[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of clipped) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let masked = "";
  let at = from;
  for (const [start, end] of merged) {
    masked += text.slice(at, start) + SECRET_MASK;
    at = end;
  }
  return { text: masked + text.slice(at, to), masked: merged.length };
};
