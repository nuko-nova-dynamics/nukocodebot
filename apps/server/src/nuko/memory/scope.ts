import { knownMachineNames } from "../machineNames.ts";
import { cachedServiceAccountMappings, type ServiceAccountMapping } from "../serviceAccounts.ts";

export type MemorySensitivity = "public" | "internal" | "private_owner" | "restricted";

const VALID_SENSITIVITIES: ReadonlySet<string> = new Set<MemorySensitivity>([
  "public",
  "internal",
  "private_owner",
  "restricted",
]);

export interface MemoryScope {
  readonly service?: string | undefined;
  readonly account?: string | undefined;
  readonly machine?: string | undefined;
  readonly purpose?: string | undefined;
  /** Contextual Integrity sensitivity class (Meta CIMemories / PSIVal). */
  readonly sensitivity?: MemorySensitivity | undefined;
  /** Contextual Integrity audience tag (e.g. "owner_only", "project:<id>", "external_ok"). */
  readonly audience?: string | undefined;
}

export interface MemoryScopeMetadata {
  readonly scope?: MemoryScope | undefined;
  readonly source?: string | undefined;
}

export interface ParsedScopedMemory {
  readonly scope?: MemoryScope | undefined;
  readonly source?: string | undefined;
  readonly body: string;
  readonly hasStructuredHeader: boolean;
}

export type ScopeApplicability =
  | { readonly status: "unscoped" }
  | {
      readonly status: "in_scope" | "ambiguous";
      readonly scope: MemoryScope;
      readonly source?: string | undefined;
    }
  | {
      readonly status: "out_of_scope";
      readonly scope: MemoryScope;
      readonly source?: string | undefined;
      readonly mismatch: "service" | "account" | "machine" | "purpose";
    };

const SCOPE_HEADER_RE = /^\[(Scope:[^\]]+|Source:[^\]]+)\]\s*/u;
const DATE_SUFFIX = /\s*\((?:true from|true since|no longer true since|learned) [^)]*\)$/u;
const UNTIL_SUFFIX = /\s*\(until\s+\d{4}-\d{2}-\d{2}\)\.?\s*$/iu;

const sanitizeHeaderValue = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const cleaned = value
    .replace(/[\r\n]+/gu, " ")
    .replace(/[[\]|;]+/gu, ",")
    .replace(/\s+/gu, " ")
    .replace(/^,\s*|,\s*$/gu, "")
    .trim();
  return cleaned === "" ? undefined : cleaned;
};

const normalizeSensitivity = (value: string | undefined): MemorySensitivity | undefined => {
  const cleaned = sanitizeHeaderValue(value)?.toLowerCase();
  if (cleaned === undefined || !VALID_SENSITIVITIES.has(cleaned)) return undefined;
  return cleaned as MemorySensitivity;
};

export function normalizeMemoryScope(scope?: MemoryScope | undefined): MemoryScope | undefined {
  if (scope === undefined) return undefined;
  const service = sanitizeHeaderValue(scope.service);
  const account = sanitizeHeaderValue(scope.account);
  const machine = sanitizeHeaderValue(scope.machine);
  const purpose = sanitizeHeaderValue(scope.purpose);
  const sensitivity = normalizeSensitivity(scope.sensitivity);
  const audience = sanitizeHeaderValue(scope.audience);
  if (
    service === undefined &&
    account === undefined &&
    machine === undefined &&
    purpose === undefined &&
    sensitivity === undefined &&
    audience === undefined
  ) {
    return undefined;
  }
  return {
    ...(service === undefined ? {} : { service }),
    ...(account === undefined ? {} : { account }),
    ...(machine === undefined ? {} : { machine }),
    ...(purpose === undefined ? {} : { purpose }),
    ...(sensitivity === undefined ? {} : { sensitivity }),
    ...(audience === undefined ? {} : { audience }),
  };
}

/**
 * Formats a memory rule or procedure with its structured scope and source prefix so Hindsight,
 * Graphiti, and recall all preserve and display when the rule applies and who stated it.
 */
export function formatMemoryWithScope(text: string, meta?: MemoryScopeMetadata): string {
  const existing = parseScopedMemory(text);
  const mergedScope = normalizeMemoryScope({
    ...existing.scope,
    ...meta?.scope,
  });
  const mergedSource = sanitizeHeaderValue(meta?.source) ?? sanitizeHeaderValue(existing.source);
  if (mergedScope === undefined && mergedSource === undefined) return text;

  const scopeParts: string[] = [];
  if (mergedScope?.service !== undefined) scopeParts.push(`service=${mergedScope.service}`);
  if (mergedScope?.account !== undefined) scopeParts.push(`account=${mergedScope.account}`);
  if (mergedScope?.machine !== undefined) scopeParts.push(`machine=${mergedScope.machine}`);
  if (mergedScope?.purpose !== undefined) scopeParts.push(`purpose=${mergedScope.purpose}`);
  if (mergedScope?.sensitivity !== undefined) {
    scopeParts.push(`sensitivity=${mergedScope.sensitivity}`);
  }
  if (mergedScope?.audience !== undefined) scopeParts.push(`audience=${mergedScope.audience}`);

  const headerParts: string[] = [];
  if (scopeParts.length > 0) headerParts.push(`Scope: ${scopeParts.join("; ")}`);
  if (mergedSource !== undefined) headerParts.push(`Source: ${mergedSource}`);

  const body = existing.hasStructuredHeader ? existing.body : text.trim();
  return `[${headerParts.join(" | ")}] ${body}`;
}

/** Parses any leading `[Scope: ... | Source: ...]` header from a stored or recalled memory line. */
export function parseScopedMemory(text: string): ParsedScopedMemory {
  const trimmed = text.trim();
  const match = SCOPE_HEADER_RE.exec(trimmed);
  if (match === null) {
    return { body: trimmed, hasStructuredHeader: false };
  }
  const inner = match[1] ?? "";
  const body = trimmed.slice(match[0].length).trim();
  const segments = inner.split("|").map((part) => part.trim());
  const rawScope: {
    service?: string | undefined;
    account?: string | undefined;
    machine?: string | undefined;
    purpose?: string | undefined;
    sensitivity?: MemorySensitivity | undefined;
    audience?: string | undefined;
  } = {};
  let source: string | undefined;

  for (const segment of segments) {
    if (/^Scope:/iu.test(segment)) {
      const rest = segment.replace(/^Scope:\s*/iu, "");
      for (const pair of rest.split(";")) {
        const eq = pair.indexOf("=");
        if (eq === -1) continue;
        const key = pair.slice(0, eq).trim().toLowerCase();
        const val = pair.slice(eq + 1).trim();
        if (val === "") continue;
        if (key === "service" || key === "account" || key === "machine" || key === "purpose") {
          rawScope[key] = val;
        } else if (key === "sensitivity") {
          const parsedSensitivity = normalizeSensitivity(val);
          if (parsedSensitivity !== undefined) rawScope.sensitivity = parsedSensitivity;
        } else if (key === "audience") {
          rawScope.audience = val;
        }
      }
    } else if (/^Source:/iu.test(segment)) {
      source = sanitizeHeaderValue(segment.replace(/^Source:\s*/iu, ""));
    }
  }

  const scope = normalizeMemoryScope(rawScope);
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(source === undefined ? {} : { source }),
    body,
    hasStructuredHeader: true,
  };
}

/** Strips `[Scope: ...]` header and trailing date/until suffixes to obtain the core claim body. */
export function stripMemoryEnvelope(text: string): string {
  const parsed = parseScopedMemory(text);
  return parsed.body.replace(DATE_SUFFIX, "").replace(UNTIL_SUFFIX, "").trim();
}

const KNOWN_SERVICES: ReadonlyArray<string> = [
  "clerk",
  "google",
  "youtube",
  "gmail",
  "github",
  "gitlab",
  "stripe",
  "vercel",
  "railway",
  "cloudflare",
  "supabase",
  "resend",
  "posthog",
  "sentry",
  "slack",
  "linear",
  "notion",
  "figma",
  "aws",
  "gcp",
  "azure",
  "outlook",
  "apple",
  "app store",
  "app store connect",
  "google cloud",
  "google workspace",
  "youtube studio",
  "testflight",
  "twilio",
  "openai",
  "anthropic",
  "discord",
  "twitter",
  "instagram",
  "facebook",
  "meta",
  "linkedin",
  "shopify",
  "heroku",
  "render",
  "fly.io",
  "netlify",
  "convex",
  "planetscale",
  "neon",
  "datadog",
  "pagerduty",
  "jira",
  "zoom",
  "dropbox",
  "1password",
  "elevenlabs",
  "firecrawl",
  "revenuecat",
];

const DOMAIN_SERVICE_RE =
  /\b(?:dashboard|console|app|admin|portal|studio|mail|accounts)\.(?<host>[a-z0-9-]{2,32})\.(?:com|io|ai|dev|app|org|net)\b/giu;
const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/giu;
// Bare handle like `ops@` must NOT match the prefix of a full email like `ops@example.com`.
const BARE_HANDLE_AT_RE = /\b[a-z0-9._%+-]+@(?![a-z0-9.-]*[a-z0-9])/giu;

const PURPOSE_CATEGORIES: ReadonlyArray<{
  readonly category: string;
  readonly re: RegExp;
}> = [
  { category: "sms", re: /\b(?:sms|text\s+codes?|verification\s+codes?|otp|phone\s+delivery)\b/iu },
  {
    category: "billing",
    re: /\b(?:billing|invoices?|pricing|subscriptions?|plans?|payments?|charges?|refunds?)\b/iu,
  },
  { category: "deploy", re: /\b(?:deploy(?:s|ment|ing)?|releases?|rollouts?|ci\b|pipelines?)\b/iu },
  { category: "dns", re: /\b(?:dns|domains?|nameservers?|records?|ssl|certificates?)\b/iu },
  { category: "auth", re: /\b(?:oauth|sso|passkeys?|sign-?in\s+config|auth\s+settings)\b/iu },
  { category: "analytics", re: /\b(?:analytics|posthog|telemetry|funnels?|events?)\b/iu },
];

export function extractPurposeCategories(text: string): ReadonlyArray<string> {
  const found: string[] = [];
  for (const { category, re } of PURPOSE_CATEGORIES) {
    if (re.test(text)) found.push(category);
  }
  return found;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const hasWordMatch = (haystack: string, needle: string): boolean => {
  const clean = needle.trim().toLowerCase();
  if (clean.length < 2) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{N}])`, "iu").test(
    haystack,
  );
};

export const splitScopeList = (value: string): ReadonlyArray<string> =>
  value
    .split(/(?:,|\/|\band\b|&)/iu)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length >= 2);

const collectKnownServices = (
  mappings: ReadonlyArray<ServiceAccountMapping>,
): ReadonlySet<string> => {
  const set = new Set<string>(KNOWN_SERVICES);
  for (const row of mappings) {
    for (const service of row.services) {
      const normalized = service.trim().toLowerCase();
      if (normalized.length >= 2) set.add(normalized);
    }
  }
  return set;
};

const collectKnownMachines = (
  mappings: ReadonlyArray<ServiceAccountMapping>,
): ReadonlySet<string> => {
  const set = new Set<string>(knownMachineNames());
  for (const row of mappings) {
    const normalized = row.machine.trim().toLowerCase();
    if (normalized.length >= 2) set.add(normalized);
  }
  return set;
};

/** Extracts explicit service mentions from a query or text using known services + service domains. */
export function extractServiceMentions(
  text: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): ReadonlyArray<string> {
  const found = new Set<string>();
  const known = collectKnownServices(mappings);
  for (const service of known) {
    if (hasWordMatch(text, service)) found.add(service);
  }
  for (const match of text.matchAll(DOMAIN_SERVICE_RE)) {
    const host = match.groups?.host?.toLowerCase();
    if (host !== undefined && host.length >= 2) found.add(host);
  }
  return [...found];
}

/** Extracts explicit machine mentions from a query or text. */
export function extractMachineMentions(
  text: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const machine of collectKnownMachines(mappings)) {
    if (hasWordMatch(text, machine)) found.add(machine);
  }
  return [...found];
}

/** Extracts complete email addresses and standalone `handle@` tokens without slicing full emails. */
export function extractAccountTokens(text: string): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(EMAIL_RE)) found.add(match[0].toLowerCase());
  for (const match of text.matchAll(BARE_HANDLE_AT_RE)) found.add(match[0].toLowerCase());
  return [...found];
}

const isFullEmail = (token: string): boolean => token.includes("@") && !token.endsWith("@");

const accountTokenMatches = (left: string, right: string): boolean => {
  if (left === right) return true;
  // Two complete email addresses must match exactly; never treat `ops@example.com` as `ops@example.org`.
  if (isFullEmail(left) && isFullEmail(right)) return false;
  if (left.endsWith("@") && isFullEmail(right)) return right.startsWith(left);
  if (right.endsWith("@") && isFullEmail(left)) return left.startsWith(right);
  return false;
};

// "Name (ALIAS)" or "ALIAS (Name)" in a shared-map cell.
const PARENTHESIZED_RE = /([^()]+?)\s*\(([^()]+)\)/gu;

const nameWords = (phrase: string): ReadonlyArray<string> => phrase.match(/[\p{L}\p{N}]+/gu) ?? [];

const initialsOf = (phrase: string): string =>
  nameWords(phrase)
    .map((word) => word[0] ?? "")
    .join("")
    .toLowerCase();

interface AccountAlias {
  readonly long: string;
  readonly short: string;
}

/**
 * Alias pairs the owner wrote in the shared service-accounts map: an account cell such as
 * "Acme Labs (AL)", or an acronym spelled out in any cell, such as "AL app (Acme Labs)".
 */
const accountAliasesFrom = (
  mappings: ReadonlyArray<ServiceAccountMapping>,
): ReadonlyArray<AccountAlias> => {
  const aliases: AccountAlias[] = [];
  const add = (long: string, short: string) => {
    const l = long.trim().toLowerCase();
    const s = short.trim().toLowerCase();
    if (l.length >= 2 && s.length >= 2 && l !== s) aliases.push({ long: l, short: s });
  };
  for (const row of mappings) {
    for (const cell of [row.account, row.service, row.machine, row.browser, row.notes]) {
      for (const match of cell.matchAll(PARENTHESIZED_RE)) {
        const outside = match[1] ?? "";
        const inside = match[2] ?? "";
        if (cell === row.account && !cell.includes("@")) {
          const [long, short] =
            nameWords(outside).length >= nameWords(inside).length
              ? [outside, inside]
              : [inside, outside];
          add(long, short);
          continue;
        }
        const insideInitials = initialsOf(inside);
        const acronym = nameWords(outside).find(
          (word) => word.length >= 2 && word.toLowerCase() === insideInitials,
        );
        if (nameWords(inside).length >= 2 && acronym !== undefined) add(inside, acronym);
        else if (nameWords(inside).length === 1 && initialsOf(outside) === inside.toLowerCase()) {
          add(outside, inside);
        }
      }
    }
  }
  return aliases.toSorted((a, b) => b.long.length - a.long.length);
};

/** Named accounts in the shared map, with each alias of a "Name (ALIAS)" account cell. */
const namedAccountsFrom = (
  mappings: ReadonlyArray<ServiceAccountMapping>,
): ReadonlyMap<string, string> => {
  const known = new Map<string, string>();
  const add = (display: string) => {
    const clean = display.trim();
    const key = clean.toLowerCase();
    if (key.length >= 2 && !key.includes("@") && !known.has(key)) known.set(key, clean);
  };
  for (const row of mappings) {
    for (const match of row.account.matchAll(PARENTHESIZED_RE)) {
      add(match[2] ?? "");
      add(match[1] ?? "");
    }
    add(row.account);
  }
  return known;
};

/**
 * The form a correction records for a named account: the whole map cell for its long name
 * ("Acme Labs" becomes "Acme Labs (AL)"), the map's spelling for its alias.
 */
export function canonicalAccountName(
  found: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): string {
  const key = found.trim().toLowerCase();
  for (const row of mappings) {
    for (const match of row.account.matchAll(PARENTHESIZED_RE)) {
      if ((match[1] ?? "").trim().toLowerCase() === key) return row.account.trim();
      if ((match[2] ?? "").trim().toLowerCase() === key) return (match[2] ?? "").trim();
    }
  }
  return found;
}

/** Compares two account strings (email, bare handle, or a named account from the shared map). */
export function accountsMatch(
  left: string,
  right: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): boolean {
  const leftTokens = extractAccountTokens(left);
  const rightTokens = extractAccountTokens(right);
  if (leftTokens.length > 0 && rightTokens.length > 0) {
    return leftTokens.some((lt) => rightTokens.some((rt) => accountTokenMatches(lt, rt)));
  }
  const aliases = accountAliasesFrom(mappings);
  const normalizeAcct = (s: string) =>
    aliases
      .reduce(
        (text, { long, short }) =>
          text.replace(
            new RegExp(
              `(?<![\\p{L}\\p{N}])${nameWords(long).map(escapeRegExp).join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`,
              "giu",
            ),
            short,
          ),
        s.toLowerCase(),
      )
      .replace(/[^a-z0-9@._-]+/gu, " ")
      .trim();
  const a = normalizeAcct(left);
  const b = normalizeAcct(right);
  if (a === "" || b === "") return true;
  if (a === b) return true;
  const aWords = new Set(a.split(/\s+/u).filter((w) => w.length >= 2 && w !== "account"));
  const bWords = new Set(b.split(/\s+/u).filter((w) => w.length >= 2 && w !== "account"));
  for (const w of aWords) {
    if (bWords.has(w)) return true;
  }
  return false;
}

const accountsOverlap = (
  queryAccounts: ReadonlyArray<string>,
  scopeAccount: string,
  mappings: ReadonlyArray<ServiceAccountMapping>,
): boolean => {
  const scopeTokens = extractAccountTokens(scopeAccount);
  if (scopeTokens.length > 0) {
    return queryAccounts.some((qt) => scopeTokens.some((st) => accountTokenMatches(qt, st)));
  }
  return queryAccounts.some((qt) => accountsMatch(qt, scopeAccount, mappings));
};

// Leading or trailing prose service restrictions, e.g. "For Gmail work, ..." or "... for Gmail and YouTube."
const LEADING_FOR_SCOPE_RE =
  /^for\s+([^,.;:\n]{2,100}?)(?:\s+(?:work|tasks?|actions?|browser|dashboard|logins?|accounts?))?\s*(?:as\s+([^\s,.;:\n]+))?\s*(?:on\s+(?:the\s+)?([a-z0-9_-]+))?[,:]/iu;
const INLINE_FOR_SERVICES_RE =
  /\b(?:only\s+)?for\s+([a-z0-9._\s,&/-]{2,80}?)(?:\s+(?:work|tasks?|actions?|browser|dashboard|logins?|accounts?))?(?=[.;,!?\n]|$)/giu;
const BLANKET_BROWSER_RE =
  /\b(?:before\s+(?:any\s+)?browser\s+actions?|for\s+(?:all|every)\s+browser\b)/iu;

/** Infers explicit service/account/machine scope written in ordinary prose without a `[Scope: ...]` header. */
export function inferNaturalScope(
  body: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): MemoryScope | undefined {
  if (BLANKET_BROWSER_RE.test(body)) return undefined;
  const knownMachines = collectKnownMachines(mappings);
  const leading = LEADING_FOR_SCOPE_RE.exec(body);
  if (leading !== null) {
    const services = extractServiceMentions(leading[1] ?? "", mappings);
    if (services.length > 0) {
      const account = sanitizeHeaderValue(leading[2]);
      const machineCandidate = leading[3]?.toLowerCase();
      const machine =
        machineCandidate !== undefined && knownMachines.has(machineCandidate)
          ? leading[3]
          : undefined;
      const purposes = extractPurposeCategories(leading[1] ?? "");
      return normalizeMemoryScope({
        service: services.join(", "),
        account,
        machine,
        ...(purposes.length === 1 ? { purpose: purposes[0] } : {}),
      });
    }
  }
  const inlineServices = new Set<string>();
  for (const match of body.matchAll(INLINE_FOR_SERVICES_RE)) {
    for (const service of extractServiceMentions(match[1] ?? "", mappings)) {
      inlineServices.add(service);
    }
  }
  if (inlineServices.size > 0) {
    const machines = extractMachineMentions(body, mappings);
    const purposes = extractPurposeCategories(body);
    return normalizeMemoryScope({
      service: [...inlineServices].join(", "),
      ...(machines.length === 1 ? { machine: machines[0] } : {}),
      ...(purposes.length === 1 ? { purpose: purposes[0] } : {}),
    });
  }
  return undefined;
}

/** Converts scope/source metadata into flat string keys suitable for Hindsight metadata persistence. */
export function scopeToEngineMetadata(
  scope?: MemoryScope | undefined,
  source?: string | undefined,
): Record<string, string> {
  const normalized = normalizeMemoryScope(scope);
  const cleanSource = sanitizeHeaderValue(source);
  const out: Record<string, string> = {};
  if (normalized?.service !== undefined) out.nuko_scope_service = normalized.service;
  if (normalized?.account !== undefined) out.nuko_scope_account = normalized.account;
  if (normalized?.machine !== undefined) out.nuko_scope_machine = normalized.machine;
  if (normalized?.purpose !== undefined) out.nuko_scope_purpose = normalized.purpose;
  if (normalized?.sensitivity !== undefined) out.nuko_scope_sensitivity = normalized.sensitivity;
  if (normalized?.audience !== undefined) out.nuko_scope_audience = normalized.audience;
  if (cleanSource !== undefined) out.nuko_source = cleanSource;
  return out;
}

/** Reads scope/source from Hindsight metadata record if present. */
export function scopeFromEngineMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): MemoryScopeMetadata {
  if (metadata == null) return {};
  const str = (key: string) => (typeof metadata[key] === "string" ? metadata[key] : undefined);
  const scope = normalizeMemoryScope({
    service: str("nuko_scope_service"),
    account: str("nuko_scope_account"),
    machine: str("nuko_scope_machine"),
    purpose: str("nuko_scope_purpose"),
    sensitivity: str("nuko_scope_sensitivity") as MemorySensitivity | undefined,
    audience: str("nuko_scope_audience"),
  });
  const source = sanitizeHeaderValue(str("nuko_source"));
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(source === undefined ? {} : { source }),
  };
}

const NAMED_ACCOUNT_PREP_RE =
  /\b(?:in|for|on|under|using)\s+(?:the\s+)?([a-z0-9._-]{2,24})\s+(?:(?:clerk|google|gmail|youtube|github|stripe|aws)\s+)?(?:account|workspace)\b/giu;
const NAMED_ACCOUNT_BARE_RE = /\b([a-z0-9._-]{2,24})\s+(?:account|workspace)\b/giu;

const ACCOUNT_NON_NAMES = new Set([
  "the",
  "this",
  "that",
  "your",
  "my",
  "our",
  "their",
  "his",
  "her",
  "its",
  "an",
  "any",
  "each",
  "every",
  "new",
  "old",
  "same",
  "other",
  "wrong",
  "right",
  "correct",
  "main",
  "primary",
  "default",
  "current",
  "active",
  "existing",
  "previous",
  "personal",
  "business",
  "company",
  "team",
  "shared",
  "admin",
  "owner",
  "user",
  "client",
  "customer",
  "live",
  "prod",
  "production",
  "staging",
  "dev",
  "local",
  "test",
  "check",
  "open",
  "view",
  "see",
  "show",
  "get",
  "set",
  "list",
  "find",
  "use",
  "select",
  "update",
  "edit",
  "fix",
  "change",
  "switch",
  "manage",
  "verify",
  "inspect",
  "access",
  "configure",
  "create",
  "delete",
  "remove",
  "reset",
  "login",
  "signin",
  "read",
  "write",
  "send",
  "run",
  "start",
  "stop",
  "debug",
  "audit",
  "review",
  "sync",
  "pull",
  "push",
  "deploy",
  "build",
  "fetch",
  "load",
  "save",
  "add",
  "clear",
  "close",
  "billing",
  "sms",
  "auth",
  "oauth",
  "email",
  "mail",
  "delivery",
  "analytics",
  "dashboard",
  "settings",
  "profile",
  "browser",
]);

/** Extracts named workspace/account identifiers when explicitly framed as an account or matching a shared-map account. */
export function extractNamedAccountMentions(
  text: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): ReadonlyArray<string> {
  const found = new Map<string, string>();
  const serviceNames = new Set(KNOWN_SERVICES);
  for (const row of mappings) {
    for (const svc of row.services) serviceNames.add(svc.trim().toLowerCase());
  }
  const multiWordServices = [...serviceNames].filter((svc) => svc.includes(" "));
  const addIfAccountName = (raw: string | undefined, fullMatch: string, index: number) => {
    const trimmed = raw?.trim();
    if (trimmed === undefined || trimmed.length < 2) return;
    const key = trimmed.toLowerCase();
    if (ACCOUNT_NON_NAMES.has(key) || serviceNames.has(key)) return;
    // Skip trailing words of multi-word service names such as "App Store Connect account".
    const beforeAccount = text
      .slice(0, index + fullMatch.length)
      .replace(/\s+(?:account|workspace)$/iu, "")
      .trim()
      .toLowerCase();
    if (
      multiWordServices.some((svc) => beforeAccount === svc || beforeAccount.endsWith(` ${svc}`))
    ) {
      return;
    }
    if (!found.has(key)) found.set(key, trimmed);
  };
  for (const match of text.matchAll(NAMED_ACCOUNT_PREP_RE)) {
    addIfAccountName(match[1], match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(NAMED_ACCOUNT_BARE_RE)) {
    addIfAccountName(match[1], match[0], match.index ?? 0);
  }
  for (const [key, display] of namedAccountsFrom(mappings)) {
    if (hasWordMatch(text, key) && !found.has(key)) found.set(key, display);
  }
  return [...found.values()];
}

/** Merges recovered engine scope/source metadata into a recalled line without overwriting explicit text headers. */
export function mergeRecoveredScope(
  text: string,
  recovered: MemoryScopeMetadata,
): {
  readonly text: string;
  readonly scope?: MemoryScope | undefined;
  readonly source?: string | undefined;
} {
  const parsed = parseScopedMemory(text);
  const mergedScope = normalizeMemoryScope({
    ...recovered.scope,
    ...parsed.scope,
  });
  const mergedSource = parsed.source ?? sanitizeHeaderValue(recovered.source);
  const needsRewrite =
    (mergedScope !== undefined && !scopesEqualForRetire(mergedScope, parsed.scope)) ||
    (mergedSource !== undefined && mergedSource !== parsed.source);
  const displayText = needsRewrite
    ? formatMemoryWithScope(parsed.body, { scope: mergedScope, source: mergedSource })
    : text;
  return {
    text: displayText,
    ...(mergedScope === undefined ? {} : { scope: mergedScope }),
    ...(mergedSource === undefined ? {} : { source: mergedSource }),
  };
}

/**
 * The line a forget quote names, with the scope header it stands for. A Bot often quotes a recalled
 * line without its `[Scope: …]` header. Such a quote names the unscoped memories that say the same;
 * when there are none, it names the scoped ones that do, if they all share one scope. Scoped ones
 * under different scopes are `ambiguous`: the Bot must quote the header too.
 */
export function resolveForgetQuote(
  quote: string,
  stored: ReadonlyArray<{ readonly scope: MemoryScope | undefined; readonly sameWords: boolean }>,
): { readonly kind: "quote"; readonly text: string } | { readonly kind: "ambiguous" } {
  if (parseScopedMemory(quote).scope !== undefined) return { kind: "quote", text: quote };
  const saying = stored.filter(({ sameWords }) => sameWords);
  if (saying.some(({ scope }) => normalizeMemoryScope(scope) === undefined)) {
    return { kind: "quote", text: quote };
  }
  const scopes: MemoryScope[] = [];
  for (const { scope } of saying) {
    if (scope !== undefined && !scopes.some((seen) => scopesEqualForRetire(seen, scope))) {
      scopes.push(scope);
    }
  }
  const [scope, ...others] = scopes;
  if (scope === undefined) return { kind: "quote", text: quote };
  if (others.length > 0) return { kind: "ambiguous" };
  return { kind: "quote", text: formatMemoryWithScope(quote, { scope }) };
}

/** Symmetric scope equality for retirement: unscoped only matches unscoped; scoped only matches the same scope. */
export function scopesEqualForRetire(
  left: MemoryScope | undefined,
  right: MemoryScope | undefined,
): boolean {
  const a = normalizeMemoryScope(left);
  const b = normalizeMemoryScope(right);
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return (
    (a.service?.toLowerCase() ?? "") === (b.service?.toLowerCase() ?? "") &&
    (a.account?.toLowerCase() ?? "") === (b.account?.toLowerCase() ?? "") &&
    (a.machine?.toLowerCase() ?? "") === (b.machine?.toLowerCase() ?? "") &&
    (a.purpose?.toLowerCase() ?? "") === (b.purpose?.toLowerCase() ?? "")
  );
}

/**
 * True when an observation source fact's scope is covered by the retirement target's scope:
 * unscoped targets only match unscoped sources; scoped targets require a scoped source matching
 * every dimension constrained by the target (never invalidating broader or unscoped sources).
 */
export function sourceScopeCoveredByTarget(
  sourceScope: MemoryScope | undefined,
  targetScope: MemoryScope | undefined,
): boolean {
  const src = normalizeMemoryScope(sourceScope);
  const tgt = normalizeMemoryScope(targetScope);
  if (tgt === undefined) return src === undefined;
  if (src === undefined) return false;
  if (tgt.service !== undefined) {
    if (src.service === undefined) return false;
    const srcServices = splitScopeList(src.service);
    const tgtServices = splitScopeList(tgt.service);
    if (
      srcServices.length === 0 ||
      !srcServices.every((ss) => tgtServices.some((ts) => ss === ts))
    ) {
      return false;
    }
  }
  if (tgt.account !== undefined) {
    if (src.account === undefined || !accountsMatch(src.account, tgt.account)) return false;
  }
  if (tgt.machine !== undefined) {
    if (src.machine === undefined) return false;
    const srcMachines = splitScopeList(src.machine);
    const tgtMachines = splitScopeList(tgt.machine);
    if (srcMachines.length === 0 || !srcMachines.every((sm) => tgtMachines.includes(sm))) {
      return false;
    }
  }
  if (tgt.purpose !== undefined) {
    if (src.purpose === undefined) return false;
    const srcPurposes = extractPurposeCategories(src.purpose);
    const tgtPurposes = extractPurposeCategories(tgt.purpose);
    if (srcPurposes.length === 0 || !srcPurposes.every((sp) => tgtPurposes.includes(sp))) {
      return false;
    }
  }
  return true;
}

/**
 * Computes a per-field consensus scope across supporting records:
 * - `service`: kept if every record specifies `service` (uniting distinct services so a multi-service summary stays bounded).
 * - `account`, `machine`, `purpose`: kept when every record specifies the same normalized value.
 * - `sensitivity`, `audience`: the most restrictive any record states.
 */
export function consensusScope(
  scopes: ReadonlyArray<MemoryScope | undefined>,
): MemoryScope | undefined {
  if (scopes.length === 0) return undefined;
  const normalized = scopes.map((s) => normalizeMemoryScope(s));
  if (normalized.some((s) => s === undefined)) return undefined;
  const present = normalized as ReadonlyArray<MemoryScope>;

  let service: string | undefined;
  if (present.every((s) => s.service !== undefined)) {
    const seen = new Map<string, string>();
    for (const s of present) {
      for (const part of s.service!.split(/(?:,|\/|\band\b|&)/iu)) {
        const trimmed = part.trim();
        const key = trimmed.toLowerCase();
        if (key.length >= 2 && !seen.has(key)) seen.set(key, trimmed);
      }
    }
    if (seen.size > 0) service = [...seen.values()].join(", ");
  }

  const agreedField = (pick: (s: MemoryScope) => string | undefined): string | undefined => {
    const first = pick(present[0]!);
    if (first === undefined) return undefined;
    const normFirst = first.toLowerCase();
    return present.every((s) => pick(s)?.toLowerCase() === normFirst) ? first : undefined;
  };

  const sensitivity = present
    .map((s) => s.sensitivity)
    .filter((value): value is MemorySensitivity => value !== undefined)
    .reduce<MemorySensitivity | undefined>(
      (most, value) =>
        most === undefined || SENSITIVITY_RANK[value] > SENSITIVITY_RANK[most] ? value : most,
      undefined,
    );
  const audiences = [
    ...new Set(present.flatMap((s) => (s.audience === undefined ? [] : [s.audience]))),
  ];
  const audience =
    audiences.length === 0 ? undefined : audiences.length === 1 ? audiences[0] : "owner_only";

  return normalizeMemoryScope({
    service,
    account: agreedField((s) => s.account),
    machine: agreedField((s) => s.machine),
    purpose: agreedField((s) => s.purpose),
    sensitivity,
    audience,
  });
}

const SENSITIVITY_RANK: Readonly<Record<MemorySensitivity, number>> = {
  public: 0,
  internal: 1,
  private_owner: 2,
  restricted: 3,
};

/**
 * `existing` with the stricter sensitivity and audience of the two claims' headers, so saving a
 * fact again with tighter privacy never leaves the looser copy in force.
 */
export function withStricterPrivacy(existing: string, incoming: string): string {
  const current = parseScopedMemory(existing).scope;
  const next = parseScopedMemory(incoming).scope;
  const sensitivity =
    next?.sensitivity !== undefined &&
    (current?.sensitivity === undefined ||
      SENSITIVITY_RANK[next.sensitivity] > SENSITIVITY_RANK[current.sensitivity])
      ? next.sensitivity
      : current?.sensitivity;
  const audience =
    next?.audience === undefined || next.audience === current?.audience
      ? current?.audience
      : current?.audience === undefined
        ? next.audience
        : "owner_only";
  if (sensitivity === current?.sensitivity && audience === current?.audience) return existing;
  return formatMemoryWithScope(existing, {
    scope: {
      ...current,
      ...(sensitivity === undefined ? {} : { sensitivity }),
      ...(audience === undefined ? {} : { audience }),
    },
  });
}

/**
 * Evaluates whether a recalled memory's declared scope applies to `query`: returns `out_of_scope`
 * only when the memory scopes service/account/machine/purpose and `query` explicitly names a different one.
 */
export function evaluateMemoryScope(
  memoryText: string,
  query: string,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): ScopeApplicability {
  const parsed = parseScopedMemory(memoryText);
  const scope = parsed.scope ?? inferNaturalScope(parsed.body, mappings);
  if (scope === undefined) return { status: "unscoped" };

  let matchedAny = false;

  if (scope.service !== undefined) {
    const scopeServices = splitScopeList(scope.service);
    const queryServices = extractServiceMentions(query, mappings);
    if (scopeServices.length > 0 && queryServices.length > 0) {
      const overlaps = queryServices.some((qs) =>
        scopeServices.some((ss) => ss === qs || ss.includes(qs) || qs.includes(ss)),
      );
      if (!overlaps) {
        return {
          status: "out_of_scope",
          scope,
          ...(parsed.source === undefined ? {} : { source: parsed.source }),
          mismatch: "service",
        };
      }
      matchedAny = true;
    }
  }

  if (scope.account !== undefined) {
    const queryAccounts = [
      ...extractAccountTokens(query),
      ...extractNamedAccountMentions(query, mappings),
    ];
    if (queryAccounts.length > 0) {
      if (!accountsOverlap(queryAccounts, scope.account, mappings)) {
        return {
          status: "out_of_scope",
          scope,
          ...(parsed.source === undefined ? {} : { source: parsed.source }),
          mismatch: "account",
        };
      }
      matchedAny = true;
    } else if (hasWordMatch(query, scope.account)) {
      matchedAny = true;
    }
  }

  if (scope.machine !== undefined) {
    const scopeMachines = splitScopeList(scope.machine);
    const queryMachines = extractMachineMentions(query, mappings);
    if (scopeMachines.length > 0 && queryMachines.length > 0) {
      const overlaps = queryMachines.some((qm) => scopeMachines.includes(qm));
      if (!overlaps) {
        return {
          status: "out_of_scope",
          scope,
          ...(parsed.source === undefined ? {} : { source: parsed.source }),
          mismatch: "machine",
        };
      }
      matchedAny = true;
    }
  }

  if (scope.purpose !== undefined) {
    const scopePurposes = extractPurposeCategories(scope.purpose);
    const queryPurposes = extractPurposeCategories(query);
    if (scopePurposes.length > 0 && queryPurposes.length > 0) {
      const overlaps = queryPurposes.some((qp) => scopePurposes.includes(qp));
      if (!overlaps) {
        return {
          status: "out_of_scope",
          scope,
          ...(parsed.source === undefined ? {} : { source: parsed.source }),
          mismatch: "purpose",
        };
      }
      matchedAny = true;
    }
  }

  return {
    status: matchedAny ? "in_scope" : "ambiguous",
    scope,
    ...(parsed.source === undefined ? {} : { source: parsed.source }),
  };
}
