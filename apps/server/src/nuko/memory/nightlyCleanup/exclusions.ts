import { holdsSecret } from "../secrets.ts";

/**
 * The weekly memory cleanup check's exclusions: the organizations the server's skip terms name
 * (clients, cases, documents, staff, accounts) and personal data (health, family, relationships, finances, home address, ID numbers, others'
 * private details, secrets, tokens, keys). One match anywhere skips the whole line, and matching
 * over-matches on purpose: a wrong skip costs nothing, a wrong removal leaks or loses a fact.
 */

const PERSONAL_WORDS = [
  // Health.
  "health",
  "healthcare",
  "medical",
  "medicine",
  "medication",
  "prescription",
  "doctor",
  "dentist",
  "therapist",
  "therapy",
  "hospital",
  "clinic",
  "surgery",
  "diagnosis",
  "diagnosed",
  "symptom",
  "symptoms",
  "illness",
  "disease",
  "allergy",
  "allergic",
  "pregnant",
  "pregnancy",
  "insurance",
  "salud",
  "médico",
  "medico",
  "hospital",
  // Family and relationships.
  "family",
  "wife",
  "husband",
  "spouse",
  "son",
  "daughter",
  "kid",
  "kids",
  "baby",
  "mom",
  "mother",
  "dad",
  "father",
  "parents",
  "brother",
  "sister",
  "grandmother",
  "grandfather",
  "grandma",
  "grandpa",
  "cousin",
  "aunt",
  "uncle",
  "niece",
  "nephew",
  "girlfriend",
  "boyfriend",
  "partner",
  "dating",
  "divorce",
  "divorced",
  "married",
  "marriage",
  "wedding",
  "relationship",
  "birthday",
  "anniversary",
  "familia",
  "esposa",
  "esposo",
  "hijo",
  "hija",
  "hijos",
  "mamá",
  "papá",
  "novia",
  "novio",
  // Finances.
  "bank account",
  "bank accounts",
  "routing number",
  "account number",
  "credit card",
  "debit card",
  "credit score",
  "salary",
  "paycheck",
  "income",
  "mortgage",
  "loan",
  "loans",
  "debt",
  "tax",
  "taxes",
  "irs",
  "invest",
  "investment",
  "investments",
  "brokerage",
  "401k",
  "ira",
  "net worth",
  "rent",
  "budget",
  "finances",
  "financial",
  "venmo",
  "zelle",
  "paypal",
  "sueldo",
  "banco",
  "deuda",
  // Home address.
  "home address",
  "mailing address",
  "street address",
  "apartment",
  "lives at",
  "zip code",
  "dirección",
  "direccion",
  // ID numbers.
  "ssn",
  "social security",
  "passport",
  "driver's license",
  "drivers license",
  "license number",
  "tax id",
  "ein",
  "itin",
  "id number",
  "date of birth",
  "dob",
  // Secrets, tokens, keys.
  "password",
  "passwords",
  "passcode",
  "passphrase",
  "secret",
  "secrets",
  "token",
  "tokens",
  "api key",
  "api keys",
  "private key",
  "credential",
  "credentials",
  "2fa",
  "otp",
  "recovery code",
  "recovery codes",
  "seed phrase",
  "contraseña",
  "clave",
];

const PERSONAL = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(?:${PERSONAL_WORDS.map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/ /gu, "\\s+")).join("|")})(?=$|[^\\p{L}\\p{N}])`,
  "iu",
);

const SHAPES = [
  // A PIN, written in capitals.
  /\bPIN\b/u,
  // Money amounts.
  /[$€£]\s?\d/u,
  // A street address: a number, a name, a street kind.
  /\b\d{1,6}\s+(?:[\p{Lu}][\p{L}.'-]*\s+){1,4}(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Pl|Place|Ter|Terrace|Hwy|Highway|Pkwy|Parkway|Cir|Circle)\b/u,
  // A US ZIP code beside a state.
  /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/u,
  // A social security number shape.
  /\b\d{3}-\d{2}-\d{4}\b/u,
  // Email addresses and phone numbers: another person's private details.
  /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/u,
  /(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/u,
];

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Organizations whose data the cleanup never touches, from `NUKO_MEMORY_CLEANUP_SKIP_TERMS`
 * (comma-separated names, acronyms or domains) in the server's environment. Each term matches as
 * whole words, ignoring case and allowing any spacing between its words.
 */
export const configuredSkipTerms = (
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<RegExp> =>
  (env.NUKO_MEMORY_CLEANUP_SKIP_TERMS ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term !== "")
    .map(
      (term) =>
        new RegExp(
          // Not inside a longer word, in any script (`\b` knows only ASCII letters).
          String.raw`(?<![\p{L}\p{N}_])${term
            .split(/\s+/u)
            .map(escapeRegExp)
            .join(String.raw`\s+`)}(?![\p{L}\p{N}_])`,
          "iu",
        ),
    );

/**
 * Whether the nightly cleanup must skip `text` entirely: it mentions a skip term or personal data,
 * or holds what looks like a credential. When unsure, it skips.
 */
export const excludedFromCleanup = (
  text: string,
  skipTerms: ReadonlyArray<RegExp> = configuredSkipTerms(process.env),
): boolean =>
  holdsSecret(text) ||
  skipTerms.some((pattern) => pattern.test(text)) ||
  PERSONAL.test(text) ||
  SHAPES.some((pattern) => pattern.test(text));

/**
 * Bot ids whose memory the nightly cleanup never reads, from `NUKO_MEMORY_CLEANUP_SKIP_BOTS`
 * (comma-separated thread ids) in the server's environment.
 */
export const configuredSkippedBots = (
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> =>
  new Set(
    (env.NUKO_MEMORY_CLEANUP_SKIP_BOTS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== ""),
  );

/**
 * Why the nightly cleanup skips a whole Bot: a restricted Bot (one that mentions a skip term), one
 * the server's skip list names, or one with a project whose title could not be read, so it cannot
 * be told apart from a restricted Bot.
 */
export type CleanupBotSkipReason = "restricted Bot" | "skip list" | "project not classified";

/** A Bot whose memory the cleanup did not read: its name and why, never its content. */
export interface SkippedCleanupBot {
  readonly name: string;
  readonly reason: CleanupBotSkipReason;
}

/** What the Bot-level skip-term check reads: the Bot's name and title, and its projects' ids and names. */
export interface CleanupBotDescription {
  readonly id: string;
  readonly name: string;
  readonly title?: string | undefined;
  /** Each assigned project; `name` unset when its title could not be read here or on its machine. */
  readonly projects?: ReadonlyArray<{ readonly id: string; readonly name?: string | undefined }>;
}

/**
 * Why the cleanup skips a Bot's whole memory, or null: the skip list names it, its name, title or a
 * project's id or name mentions a skip term, or a project's title could not be read. Nothing else of its
 * config counts. A skipped Bot's memory is not read, logged, quoted or counted.
 */
export const botCleanupSkipReason = (
  bot: CleanupBotDescription,
  skipped: ReadonlySet<string>,
  skipTerms: ReadonlyArray<RegExp> = configuredSkipTerms(process.env),
): CleanupBotSkipReason | null => {
  if (skipped.has(bot.id)) return "skip list";
  const described = [
    bot.name,
    bot.title ?? "",
    ...(bot.projects ?? []).flatMap((project) => [project.id, project.name ?? ""]),
  ].join("\n");
  if (skipTerms.some((pattern) => pattern.test(described))) return "restricted Bot";
  return (bot.projects ?? []).some((project) => project.name === undefined)
    ? "project not classified"
    : null;
};
