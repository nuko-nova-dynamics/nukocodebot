import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";

// Personal contact patterns masked before snippets leave a source host.
const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const PHONE_PATTERN = /\+?\d[\d ().-]{7,}\d/gu;
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/gu;
// Standard 17-character vehicle identification numbers (no I, O, Q; mixed letters and digits, not hex).
const VIN_PATTERN = /(?<![A-Za-z0-9])[A-HJ-NPR-Za-hj-npr-z0-9]{17}(?![A-Za-z0-9])/gu;
const PURE_HEX_PATTERN = /^[0-9A-Fa-f]{17}$/u;
const HOME_PATH_PATTERN = /(?:\/(?:Users|home)\/|C:\\Users\\)[^\s/\\"'<>|,;)]+/giu;
const PO_BOX_PATTERN = /\bP\.?\s*O\.?\s*Box\s+\d+(?:-[\dA-Z]+)?\b/giu;
const UNIT_PART =
  "(?:(?:Apt|Apartment|Suite|Ste|Unit|Fl|Floor)\\b\\.?\\s*#?\\s*[\\p{L}\\p{N}-]+|#\\s*[\\p{L}\\p{N}-]+)";
const STREET_ADDRESS_PATTERN = new RegExp(
  `\\b\\d{1,6}[A-Za-z]?(?:-\\d{1,4})?\\s+(?:(?:N|S|E|W|NE|NW|SE|SW)\\.?\\s+)?(?:[\\p{L}\\p{N}'\\u2019.-]+\\s+){1,4}(?:Street|St|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Road|Rd|Lane|Ln|Court|Ct|Way|Place|Pl|Parkway|Pkwy|Circle|Cir|Terrace|Ter|Trail|Trl|Highway|Hwy|Broadway|Plaza|Plz|Alley|Square|Sq)\\b\\.?(?:\\s+(?:N|S|E|W|NE|NW|SE|SW)\\b\\.?)?(?:\\s*,?\\s*${UNIT_PART})?(?:\\s*,\\s*[\\p{L} '\\u2019.-]{2,40},\\s*[\\p{L}]{2}\\b(?:\\s+\\d{5}(?:-\\d{4})?)?)?`,
  "giu",
);
// Disjoint whitespace-delimited tokens avoid backtracking on long unspaced strings (e.g. filenames).
const CITY_STATE_ZIP_ADDRESS_PATTERN = new RegExp(
  `\\b\\d{1,6}[A-Za-z]?(?:-\\d{1,4})?(?:\\s+[\\p{L}\\p{N}'\\u2019.-]+){1,5}(?:\\s*,?\\s*${UNIT_PART})?,\\s*[\\p{L} '\\u2019.-]{2,40},\\s*[\\p{L}]{2}\\s+\\d{5}(?:-\\d{4})?\\b`,
  "giu",
);
// Assistant citations embed URL-encoded quoted text and comments in query params; drop URLs before masking.
const CITATION_LINK_PATTERN = /\[[^\]\n]*\]\(t3-citation:\/\/[^)\s]*\)/gu;
const CONTEXT_LINK_PATTERN = /\[([^\]\n]*)\]\(t3-context:\/\/[^)\s]*\)/gu;

const AUTOMATED_TITLES = new Set([
  "heartbeat",
  "morning brief",
  "nuko nightly catch-up",
  "inspect local thread",
]);

const AUTOMATED_PROMPT_PREFIXES = [
  "[t3 code:",
  "context handoff",
  "reply with exactly:",
  "watch update.",
  "review only.",
  "act as the review sub-agent",
  "use codex's chrome/browser plugin",
] as const;

const stripCitationUrls = (text: string): string =>
  text.replace(CITATION_LINK_PATTERN, "[quote]").replace(CONTEXT_LINK_PATTERN, "$1");

const maskPersonalContacts = (text: string): string =>
  text
    .normalize("NFC")
    .replace(HOME_PATH_PATTERN, "~")
    .replace(EMAIL_PATTERN, "[email]")
    .replace(SSN_PATTERN, "[ssn]")
    .replace(VIN_PATTERN, (match) => {
      if (PURE_HEX_PATTERN.test(match)) return match;
      const upper = match.toUpperCase();
      const digits = upper.replace(/[^0-9]/gu, "").length;
      const letters = upper.replace(/[^A-Z]/gu, "").length;
      return digits >= 4 && letters >= 3 ? "[vin]" : match;
    })
    .replace(PO_BOX_PATTERN, "[address]")
    .replace(CITY_STATE_ZIP_ADDRESS_PATTERN, "[address]")
    .replace(STREET_ADDRESS_PATTERN, "[address]")
    .replace(PHONE_PATTERN, (match) => (match.replace(/\D/gu, "").length >= 9 ? "[phone]" : match));

/**
 * Strips query parameters, fragments, and embedded credentials from PR URLs before masking.
 */
export const sanitizePullRequestUrl = (raw: string | null | undefined): string | null => {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const clean = `${parsed.origin}${parsed.pathname}`;
    return maskActivityField(clean, 260);
  } catch {
    return null;
  }
};

/**
 * Strips citation URLs that carry URL-encoded text, withholds detected secrets whole, masks
 * email addresses, SSNs, postal addresses, and phone numbers, collapses whitespace, and caps length.
 */
export const maskActivityText = (raw: string | null | undefined, maxChars: number): string => {
  if (raw === null || raw === undefined) return "";
  const stripped = stripCitationUrls(raw).trim();
  if (stripped === "" || maxChars <= 0) return "";
  if (holdsSecret(stripped)) return "[withheld: secret]";
  const cleaned = maskPersonalContacts(maskSecretsIn(stripped).text).replace(/\s+/gu, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
};

export const maskActivityField = (
  raw: string | null | undefined,
  maxChars = 160,
): string | null => {
  if (raw === null || raw === undefined) return null;
  const stripped = stripCitationUrls(raw).trim();
  if (stripped === "" || holdsSecret(stripped)) return null;
  const masked = maskActivityText(stripped, maxChars);
  return masked === "" ? null : masked;
};

/**
 * Filters out automated wakes, health pings, code reviews, and routine titles that can appear
 * with `createdBy: "user"` or in standalone CLI session logs.
 */
export const isAutomatedActivity = (title: string, firstUser: string): boolean => {
  const normTitle = title.trim().toLowerCase();
  if (AUTOMATED_TITLES.has(normTitle)) return true;
  const normFirst = firstUser.trim().toLowerCase();
  return AUTOMATED_PROMPT_PREFIXES.some((prefix) => normFirst.startsWith(prefix));
};
