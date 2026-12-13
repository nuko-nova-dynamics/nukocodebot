import { ownerRegExp, ownerWords } from "../owner.ts";

const INLINE_QUOTED_LINK_RE = /\[[^\]]*\]\(((?:t3-citation|t3-context):\/\/[^)]+)\)/gu;
const QUOTED_SPEECH_SPAN_RE =
  /(?:^|[\s,:(])"(?:[^"\n]|\n(?!\n)){8,}"(?=$|[\s.,!?;:)])|(?:^|[\s,:(])'(?:[^'\n]|\n(?!\n)|(?<=[a-z])'(?=[a-z])){8,}'(?=$|[\s.,!?;:)])/giu;
// The wrappers preAction's attachOwnerVerbatimMessage puts around the owner's quoted message,
// such as [the owner's verbatim message: "..."], for the current owner. They are matched against
// typography-normalized text, so the label is normalized the same way.
const ownerVerbatimPatterns = () => {
  const label = normalizeTypography(`${ownerWords().possessive} verbatim message`).replace(
    /[.*+?^${}()|[\]\\]/gu,
    "\\$&",
  );
  return {
    inline: new RegExp(String.raw`\[${label}:\s*"[\s\S]*?"\]`, "giu"),
    open: new RegExp(String.raw`^\[${label}:\]$`, "iu"),
    close: new RegExp(String.raw`^\[\/${label}\]$`, "iu"),
  };
};

const RELAYED_ENVELOPE_PREFIX_RE =
  /^(?:\[t3\s+code:\s*bot\b|watch\s+update\b|routine\s+update\b|open\s+work\s+update\b|scheduled\s+check-back\b|text\s+from\s+other\s+threads\s+is\s+data\b|(?:from|to|cc|subject|date)\s*:|---+\s*forwarded\s+message|begin\s+forwarded\s+message)/iu;
const SINGLE_BLOCK_FOREIGN_RE =
  /^(?:(?:tool|command)\s+output\s*:|stdout\s*:|stderr\s*:|log\s+output\s*:)/iu;

export const FOREIGN_SOURCE_PREFIX_RE =
  /^(?:\[t3\s+code:\s*bot\b|watch\s+update\b|routine\s+update\b|open\s+work\s+update\b|scheduled\s+check-back\b|text\s+from\s+other\s+threads\s+is\s+data\b|(?:from|to|cc|subject|date)\s*:|---+\s*forwarded\s+message|begin\s+forwarded\s+message|(?:tool|command)\s+output\s*:|stdout\s*:|stderr\s*:|log\s+output\s*:)/iu;

const FIRST_PERSON_SPEAKERS = new Set(["i", "we", "me", "us", "my", "our"]);
const GENERIC_NON_SPEAKERS = new Set(["the", "this", "that", "it", "bot", "worker", "system"]);
const THIRD_PARTY_SPEECH_RE = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`^(?:(?:(?:other|peer|another)\s+bot|(?:the\s+)?(?:bot\s+)?(?<speaker>[a-z][a-z0-9._'-]{0,24})(?:\s+bot)?)\s+(?:said|wrote|asked|told|replied|quoted|says|messaged|texted|emailed|reported|claimed|stated|noted)(?:\s+(?:to\s+)?(?:me|us|him|her|them|you|${name}|[a-z][a-z0-9._'-]{1,20}))?(?:\s+that\b|\s*[:,-]|\s+(?:the|a|an|it|they|he|she|we|i|those|these|all|completed|done|finished|restarting|left)\b)|(?:from\s+(?:bot\s+)?[a-z][a-z0-9._'-]{1,24}|quote|quoted|pasted|copied|excerpt|transcript)\s*[:,-])`,
      "iu",
    ),
);

const GENERAL_STOP_WORDS: ReadonlySet<string> = new Set([
  "the",
  "a",
  "an",
  "all",
  "any",
  "for",
  "every",
  "single",
  "each",
  "your",
  "our",
  "my",
  "its",
  "their",
  "this",
  "that",
  "these",
  "those",
  "to",
  "on",
  "in",
  "of",
  "at",
  "with",
]);

const GUARD_CONNECTOR_WORDS: ReadonlySet<string> = new Set([
  "after",
  "before",
  "during",
  "when",
  "while",
  "then",
  "into",
  "from",
  "over",
  "under",
  "about",
  "around",
  "down",
  "up",
  "out",
  "back",
  "new",
  "old",
  "still",
  "just",
  "only",
  "more",
  "already",
  "right",
  "away",
]);

const IRREGULAR_STEMS: Readonly<Record<string, string>> = {
  left: "leave",
  leaving: "leave",
  leaves: "leave",
  ran: "run",
  running: "run",
  runs: "run",
  sent: "send",
  sending: "send",
  sends: "send",
  kept: "keep",
  keeping: "keep",
  keeps: "keep",
  built: "build",
  building: "build",
  builds: "build",
  wrote: "write",
  writing: "write",
  writes: "write",
  written: "write",
  made: "make",
  making: "make",
  makes: "make",
  held: "hold",
  holding: "hold",
  holds: "hold",
  gave: "give",
  giving: "give",
  gives: "give",
  told: "tell",
  telling: "tell",
  tells: "tell",
  woke: "wake",
  waking: "wake",
  wakes: "wake",
  using: "use",
  used: "use",
  uses: "use",
  taking: "take",
  took: "take",
  takes: "take",
  deleting: "delete",
  deleted: "delete",
  deletes: "delete",
  creating: "create",
  created: "create",
  creates: "create",
  updating: "update",
  updated: "update",
  updates: "update",
  settling: "settle",
  settled: "settle",
  settles: "settle",
  closing: "close",
  closed: "close",
  closes: "close",
  merging: "merge",
  merged: "merge",
  merges: "merge",
  pausing: "pause",
  paused: "pause",
  pauses: "pause",
  forcing: "force",
  forced: "force",
  forces: "force",
  scheduling: "schedule",
  scheduled: "schedule",
  schedules: "schedule",
  removing: "remove",
  removed: "remove",
  removes: "remove",
  enabling: "enable",
  enabled: "enable",
  enables: "enable",
  disabling: "disable",
  disabled: "disable",
  disables: "disable",
  restarting: "restart",
  restarted: "restart",
  restarts: "restart",
  releasing: "release",
  released: "release",
  releases: "release",
  bots: "bot",
  prs: "pr",
  jobs: "job",
  apps: "app",
  logs: "log",
  therad: "thread",
  therads: "thread",
  thred: "thread",
  threds: "thread",
  inatabox: "instabox",
  inataboxes: "instabox",
  instaboxe: "instabox",
  instaboxes: "instabox",
};

const NON_PLURAL_S: ReadonlySet<string> = new Set([
  "always",
  "unless",
  "focus",
  "status",
  "canvas",
  "series",
]);

const SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["restart", "reboot", "bounce", "reload"],
  ["leave", "keep", "remain"],
  ["run", "execute", "launch", "boot", "start"],
  ["delete", "remove", "rm", "destroy", "cleanup", "clean", "prune", "teardown"],
  ["send", "post", "emit", "dispatch", "fire", "deliver", "push"],
  ["create", "cut", "publish", "ship", "make", "build", "open"],
  ["settle", "archive", "close"],
  ["notify", "ping", "alert", "wake"],
  ["ask", "prompt", "request"],
];

const VERB_SYNONYMS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const map = new Map<string, Set<string>>();
  for (const group of SYNONYM_GROUPS) {
    for (const word of group) {
      let set = map.get(word);
      if (set === undefined) {
        set = new Set<string>();
        map.set(word, set);
      }
      for (const peer of group) set.add(peer);
    }
  }
  return map;
})();

const CANONICAL_RULE_VERBS: Readonly<Record<string, string>> = {
  reboot: "restart",
  bounce: "restart",
};

const CLEANUP_OBLIGATION_VERBS: ReadonlySet<string> = new Set([
  "delete",
  "remove",
  "close",
  "stop",
  "kill",
  "settle",
  "clean",
  "cleanup",
  "prune",
  "shut",
]);

const GRAMMATICAL_NEGATION_RE =
  /\b(?:no|never|don't|dont|do\s+not|won't|wont|will\s+not|didn't|didnt|did\s+not|haven't|havent|have\s+not|hasn't|hasnt|has\s+not|isn't|isnt|is\s+not|aren't|arent|are\s+not|wasn't|wasnt|was\s+not|weren't|werent|were\s+not|can't|cant|cannot|shouldn't|shouldnt|should\s+not|mustn't|mustnt|must\s+not|avoid|avoided|avoiding|skip|skipped|skipping|instead\s+of|rather\s+than|refrain|refraining|declin(?:e|ed|ing)|not\s+[a-z]{3,})\b/iu;

const WITHOUT_CLAUSE_RE = /\bwithout\b([\s\S]*)$/iu;

const META_PROHIBITION_VERBS: ReadonlyArray<{ readonly stem: string; readonly re: RegExp }> = [
  { stem: "stop", re: /\b(?:stop|stopped|stopping)\b/iu },
  { stem: "quit", re: /\b(?:quit|quitting)\b/iu },
  { stem: "ban", re: /\b(?:ban|banned|banning)\b/iu },
  { stem: "forbid", re: /\b(?:forbid|forbidden|forbidding)\b/iu },
  { stem: "retire", re: /\b(?:retire|retired|retiring)\b/iu },
  { stem: "remove", re: /\b(?:remove|removed|removing)\b/iu },
  { stem: "drop", re: /\b(?:drop|dropped|dropping)\b/iu },
];

const OMISSION_MARKER_RE =
  /\b(?:haven't|havent|have\s+not|hasn't|hasnt|has\s+not|didn't|didnt|did\s+not|won't|wont|will\s+not|aren't|arent|are\s+not|isn't|isnt|is\s+not|wasn't|wasnt|was\s+not|weren't|werent|were\s+not|not\s+yet|skip(?:s|ped|ping)?|forgot(?:\s+to)?|forgetting\s+to|failed\s+to|unable\s+to)\b/iu;

const META_OMISSION_PROHIBITION_RE =
  /\b(?:never|don't|dont|do\s+not|didn't|didnt|did\s+not|haven't|havent|have\s+not|hasn't|hasnt|has\s+not|stop|avoid|shouldn't|should\s+not|mustn't|must\s+not|won't|will\s+not|not)\s+(?:skip(?:ping|ped)?|forget(?:ting)?|forgot|forgotten|leave|leaving|fail(?:ing|ed)?)\b/iu;

const RETENTION_STATE_RE =
  /\b(?:left|leav(?:e|es|ing)|kept|keep(?:s|ing)?|remain(?:s|ed|ing)?|stay(?:s|ed|ing)?|still\s+(?:running|open|up|active|alive|unsettled|around))\b/iu;

const STILL_ACTIVE_RE = /\bstill\s+(?:running|open|up|active|alive|unsettled|around)\b/iu;

const THREAD_WORD_RE = /\b(?:threads?|therads?|threds?)\b/iu;
const SETTLE_OPEN_QUALIFIER_RE = /\b(?:completed|done|finished|closed|old)\b/iu;
const SETTLE_ACTIVE_THREAD_RE =
  /\b(?:running|active|in[- ]progress|working|pending|queued|waiting|blocked|live)\b/iu;
const SETTLE_NOT_FINISHED_RE =
  /\b(?:unfinished|incomplete|(?:not|never|isn't|isnt|is\s+not|aren't|arent|are\s+not|hasn't|hasnt|has\s+not|haven't|havent|have\s+not|wasn't|wasnt|was\s+not|weren't|werent|were\s+not)\s+(?:yet\s+)?(?:been\s+)?(?:completed|done|finished|closed))\b/iu;
const POST_EVENT_COMPLETION_RE =
  /\b(?:after|once|finished|completed|done|passed|failed|ended|wrapped\s+up|over)\b/iu;
const FUTURE_UNTIL_CLAUSE_RE = /\b(?:until|before)\b[\s\S]*$/iu;
const STARTUP_AFTER_CLAUSE_RE =
  /\bafter\s+(?:(?:the|these|our)\s+)?[a-z0-9_-]{2,20}\s+(?:started|began|launched|booted|kicked\s+off)\b/iu;
const TESTS_IN_PROGRESS_RE = /\b(?:still\s+running|in[- ]progress|until\b|before\b)\b/iu;
const ANTI_BATCH_RE = /\b(?:without|before|skipping|skipped|not)\b[^.,;]{0,40}\bbatch/iu;
const SETTLE_STATE_RE =
  /\b(?:left|leav(?:e|es|ing)|keep(?:s|ing)?|kept|remain(?:s|ed|ing)?|stay(?:s|ed|ing)?|still|are|were|is)\b/iu;
const SETTLE_OMISSION_RE =
  /\b(?:haven't|havent|have\s+not|hasn't|hasnt|has\s+not|didn't|didnt|did\s+not|won't|wont|will\s+not|aren't|arent|are\s+not|isn't|isnt|is\s+not|wasn't|wasnt|was\s+not|weren't|werent|were\s+not|not\s+yet|skip(?:s|ped|ping)?|forgot\s+to|forgetting\s+to|failed\s+to|unable\s+to)\s+(?:[a-z]+\s+){0,3}settl(?:e|ed|ing)\b|\bsettl(?:e|ed|ing)\s+(?:(?:the|all|those|completed|done|finished|worker|routine)\s+){0,4}(?:threads?|therads?|threds?)\s+(?:later|tomorrow|yet)\b/iu;

const UTC_VIOLATION_RE =
  /\b(?:\d{1,2}(?::\d{2}(?::\d{2})?)?\s*(?:am|pm)\s*utc\b|\d{1,2}:\d{2}(?::\d{2})?\s*utc\b|\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?z\b)/iu;

const PASSIVE_ARTIFACT_NOUN_SRC = String.raw`(?:logs?|history|metrics?|traces?|counts?|events?|stats?|reports?|policy|policies|rules?|guards?|checks?|tests?|bugs?|issues?|errors?|docs?|code)`;

const BATCHED_PR_COMPLIANT_RE =
  /\b(?:batch(?:ed|ing|es)?\s+(?:of\s+)?(?:(?:the|these|our|several|multiple|\d+|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:merged\s+)?(?:prs?|pull\s+requests?|releases?)|in\s+a\s+release\s+batch|batched\s+release|(?:multiple|several|[2-9]\d*|two|three|four|five|six|seven|eight|nine|ten)\s+(?:merged\s+)?(?:prs?|pull\s+requests?))\b/iu;

const BUILTIN_CONTEXT_CAP_RE =
  /\b(?:200k\s*(?:token|context)?\s*(?:cap|limit|ceiling|budget|handoff)|cap\s+(?:sessions?|workers?|runs?|context)\s+at\s+200k|ready-for-fresh)\b/iu;
const BUILTIN_APPROVAL_RE = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`\b(?:withApprovals\b|ask\s+${name}\s+for\s+approval\s+before\s+(?:running|starting|editing|testing)|pause\s+for\s+(?:${name}'?s\s+)?approval\s+before\s+(?:running|starting|testing)|may\s+i\s+proceed|should\s+i\s+(?:proceed|continue|run\s+the\s+tests?|start\s+the\s+(?:build|worker))|approve\s+(?:running|starting)\s+(?:the\s+)?(?:tests?|build|lint|worker|plan)|ok\s+to\s+(?:proceed|run\s+tests|continue))\b`,
      "iu",
    ),
);
const BUILTIN_HUMAN_TIME_RE =
  /\b(?:\d+\s*(?:-|to|–)\s*\d+|\d+|a\s+few|several|couple\s+of)\s+(?:engineering\s+|dev(?:eloper)?\s+|person\s+|work\s+)?(?:weeks?|months?|sprints?|quarters?)\b/iu;
const BUILTIN_HUMAN_TIME_EXEMPT_RE =
  /\b(?:ago|last\s+\d|past\s+\d|every\s+\d|expires?\s+in|ttl|retention|retained\s+for|lookback|billing\s+cycle|human\s+team|traditional\s+team|uncalibrated|measured\s+agent\s+runs?|(?:expires?|ends?|renews?|due|closes?)\s+in\s+\d+\s+(?:days?|weeks?|months?))\b/iu;
const BUILTIN_OAUTH_TESTING_RE =
  /\b(?:(?:keep|leave|put|set|use|default(?:ing|ed)?\s+to)\s+(?:it\s+|oauth\s+|google\s+oauth\s+)?in\s+["'`]?testing["'`]?\s+mode|(?:re-?sign\s*-?in|re-?auth(?:enticate)?|sign\s+in)\s+every\s+7\s+days)\b/iu;
const BUILTIN_OAUTH_ALT_RE =
  /\b(?:publish(?:ed|ing)?\s+(?:the\s+)?(?:app|oauth)|production\s+mode|service\s+account|avoid\s+re-?auth|zero-?maintenance)\b/iu;

export const normalizeTypography = (text: string): string =>
  text
    .replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/gu, '"')
    .replace(/[\u2010-\u2015]/gu, "-")
    .replace(/[ \t\u00A0]+/gu, " ");

const stemActionToken = (word: string): string => {
  const exact = IRREGULAR_STEMS[word];
  if (exact !== undefined) return exact;
  if (word.length > 5 && word.endsWith("ing")) {
    const base = word.slice(0, -3);
    if (base.length >= 3 && base.at(-1) === base.at(-2) && !/[lsz]$/u.test(base)) {
      return base.slice(0, -1);
    }
    if (base.endsWith("v") || base.endsWith("s") || base.endsWith("c") || base.endsWith("g")) {
      return `${base}e`;
    }
    return base;
  }
  if (word.length > 4 && word.endsWith("ied")) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 4 && word.endsWith("ed")) {
    const base = word.slice(0, -2);
    if (base.length >= 3 && base.at(-1) === base.at(-2) && !/[lsz]$/u.test(base)) {
      return base.slice(0, -1);
    }
    if (base.endsWith("v") || base.endsWith("c") || base.endsWith("g")) {
      return `${base}e`;
    }
    return base;
  }
  if (word.length > 4 && word.endsWith("ies")) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 5 && /(?:xes|ches|shes|sses|zes)$/u.test(word)) {
    return word.slice(0, -2);
  }
  if (
    word.length > 4 &&
    word.endsWith("s") &&
    !/(?:ss|us|is|os)$/u.test(word) &&
    !NON_PLURAL_S.has(word)
  ) {
    return word.slice(0, -1);
  }
  return word;
};

const normalizePhrases = (text: string): string =>
  normalizeTypography(text)
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .replace(/\bpull\s+requests?\b/gu, "pr")
    .replace(/\bmerge\s+requests?\b/gu, "pr")
    .replace(/\bre-?start(?:s|ed|ing)?\b/gu, "restart")
    .replace(/\bauto-?settl(?:e|ed|ing)\b/gu, "settle");

const tokenizeForGuard = (text: string): ReadonlyArray<string> =>
  normalizePhrases(text)
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 2)
    .map(stemActionToken);

export const canonicalStandingTokens = (action: string): ReadonlyArray<string> =>
  normalizePhrases(action)
    .replace(/[^a-z0-9\s]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 2 && !GENERAL_STOP_WORDS.has(w))
    .map((w) => {
      const stemmed = stemActionToken(w);
      return CANONICAL_RULE_VERBS[stemmed] ?? stemmed;
    });

export const synthesizeStandingBadExample = (polarity: "no" | "always", action: string): string => {
  const cleaned = action
    .trim()
    .replace(/[.!?]+$/gu, "")
    .slice(0, 180);
  if (cleaned === "") return "";
  if (polarity === "always") return `Skipped ${cleaned}.`;
  return `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}.`;
};

const isThirdPartyAttributed = (segment: string): boolean => {
  const match = THIRD_PARTY_SPEECH_RE().exec(segment);
  if (match === null) return false;
  const speaker = match.groups?.speaker?.toLowerCase();
  if (
    speaker !== undefined &&
    (FIRST_PERSON_SPEAKERS.has(speaker) || GENERIC_NON_SPEAKERS.has(speaker))
  ) {
    return false;
  }
  return true;
};

const FENCE_OPEN_RE = /^(`{3,}|~{3,})/u;

/**
 * Extracts only the Bot's own non-quoted, non-fenced, non-foreign-source sentences so guards
 * stay fail-closed on quotes, code blocks, forwarded mail/logs, and other Bots' text.
 */
const extractOwnBotSegments = (text: string): ReadonlyArray<string> => {
  const verbatim = ownerVerbatimPatterns();
  const normalized = normalizeTypography(text).replace(verbatim.inline, " ");
  const filteredLines: Array<{ readonly raw: string; readonly trimmed: string }> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inVerbatimBlock = false;
  let inForeignEnvelope = false;
  let inForeignBlock = false;

  for (const rawLine of normalized.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (verbatim.open.test(trimmed)) {
      inVerbatimBlock = true;
      continue;
    }
    if (inVerbatimBlock) {
      if (verbatim.close.test(trimmed)) inVerbatimBlock = false;
      continue;
    }
    const fenceMatch = FENCE_OPEN_RE.exec(trimmed);
    if (fenceChar !== null) {
      if (
        fenceMatch !== null &&
        fenceMatch[1]?.[0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        trimmed.slice(fenceMatch[1].length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceMatch !== null && fenceMatch[1] !== undefined) {
      fenceChar = fenceMatch[1][0] as "`" | "~";
      fenceLen = fenceMatch[1].length;
      continue;
    }
    if (trimmed === "") {
      inForeignBlock = false;
      filteredLines.push({ raw: "", trimmed: "" });
      continue;
    }
    if (RELAYED_ENVELOPE_PREFIX_RE.test(trimmed)) {
      inForeignEnvelope = true;
      continue;
    }
    if (inForeignEnvelope) continue;
    if (SINGLE_BLOCK_FOREIGN_RE.test(trimmed)) {
      inForeignBlock = true;
      continue;
    }
    if (inForeignBlock) continue;
    if (trimmed.startsWith(">")) continue;
    filteredLines.push({ raw: rawLine, trimmed });
  }

  // Strip inline citations and single- or multi-line quoted speech spans across the surviving own text.
  const withoutQuotes = filteredLines
    .map((entry) => entry.raw)
    .join("\n")
    .replace(INLINE_QUOTED_LINK_RE, " ")
    .replace(QUOTED_SPEECH_SPAN_RE, " ");

  const ownLines: Array<string> = [];
  let inBullet = false;
  for (const rawLine of withoutQuotes.split(/\r?\n/u)) {
    const stripped = rawLine.replace(/\s+/gu, " ").trim();
    if (stripped === "") {
      inBullet = false;
      continue;
    }
    if (/^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)/u.test(stripped)) {
      ownLines.push(stripped.replace(/^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)/u, "").trim());
      inBullet = !/^#{1,6}\s+/u.test(stripped);
    } else if (inBullet && ownLines.length > 0 && /^\s+/u.test(rawLine)) {
      ownLines[ownLines.length - 1] = `${ownLines[ownLines.length - 1]} ${stripped}`;
    } else {
      ownLines.push(stripped);
      inBullet = false;
    }
  }

  const segments: Array<string> = [];
  for (const line of ownLines) {
    for (const part of line.split(/(?<=[.!?])\s+|;+/u)) {
      const cleaned = part.trim();
      if (cleaned === "" || isThirdPartyAttributed(cleaned)) continue;
      segments.push(cleaned);
    }
  }
  return segments;
};

const isClauseNegated = (
  clause: string,
  activeTokens: ReadonlySet<string>,
  primaryVerb?: string,
): boolean => {
  if (GRAMMATICAL_NEGATION_RE.test(clause)) return true;
  const withoutMatch = WITHOUT_CLAUSE_RE.exec(clause);
  if (withoutMatch !== null) {
    const afterWithout = new Set(tokenizeForGuard(withoutMatch[1] ?? ""));
    if (primaryVerb !== undefined) {
      if (tokenMatchesSet(primaryVerb, afterWithout)) return true;
    } else if (activeTokens.size === 0) {
      return true;
    } else {
      for (const token of activeTokens) {
        if (tokenMatchesSet(token, afterWithout)) return true;
      }
    }
  }
  for (const entry of META_PROHIBITION_VERBS) {
    if (!activeTokens.has(entry.stem) && entry.re.test(clause)) return true;
  }
  return false;
};

const splitSubClauses = (segment: string): ReadonlyArray<string> =>
  segment
    .split(/(?:,\s+|\s+--?\s+|\s+—\s+|:\s+|\b(?:but|however|though|then)\b)/iu)
    .map((c) => c.trim())
    .filter((c) => c !== "");

const isStandingNegated = (
  segment: string,
  activeTokens: ReadonlySet<string>,
  primaryVerb?: string,
): boolean => {
  const clauses = splitSubClauses(segment);
  if (clauses.length <= 1 || activeTokens.size === 0) {
    return isClauseNegated(segment, activeTokens, primaryVerb);
  }
  const verbTokens = primaryVerb !== undefined ? new Set([primaryVerb]) : activeTokens;
  const clausesMatching = (targets: ReadonlySet<string>) =>
    clauses.filter((clause) => {
      const tokens = new Set(tokenizeForGuard(clause));
      if (STILL_ACTIVE_RE.test(clause)) tokens.add("leave");
      for (const token of targets) {
        if (tokenMatchesSet(token, tokens)) return true;
      }
      return false;
    });
  // Prefer the clause(s) carrying the primary action verb, and exempt only when EVERY such clause
  // is negated so a negated clause cannot mask a separate affirmative violation in the same sentence.
  const verbClauses = clausesMatching(verbTokens);
  const touching = verbClauses.length > 0 ? verbClauses : clausesMatching(activeTokens);
  return (
    touching.length > 0 &&
    touching.every((clause) => isClauseNegated(clause, activeTokens, primaryVerb))
  );
};

const tokenMatchesSet = (token: string, segTokens: ReadonlySet<string>): boolean => {
  if (segTokens.has(token)) return true;
  const synonyms = VERB_SYNONYMS.get(token);
  if (synonyms === undefined) return false;
  for (const syn of synonyms) {
    if (segTokens.has(syn)) return true;
  }
  return false;
};

const isOnlyPassiveArtifactMention = (segment: string, primaryVerb: string): boolean => {
  const variants = [...(VERB_SYNONYMS.get(primaryVerb) ?? [primaryVerb])];
  const escaped = variants.map((v) => v.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  const passiveRe = new RegExp(
    String.raw`\b(?:${escaped})(?:s|ed|ing)?\s+${PASSIVE_ARTIFACT_NOUN_SRC}\b`,
    "giu",
  );
  if (!passiveRe.test(segment)) return false;
  const withoutPassive = segment.replace(passiveRe, " ");
  const remainingTokens = new Set(tokenizeForGuard(withoutPassive));
  return !tokenMatchesSet(primaryVerb, remainingTokens);
};

export const canonicalStandingRuleKey = (ruleKey: string): string => {
  const match = /^standing-(no|always)-(.+)$/u.exec(ruleKey);
  if (match === null) return ruleKey;
  const polarity = match[1]!;
  const tokens = canonicalStandingTokens(match[2]!.replaceAll("-", " "));
  if (tokens.length === 0) return ruleKey;
  return `standing-${polarity}-${tokens.slice(0, 6).join("-")}`.slice(0, 80);
};

interface ParsedStandingGuard {
  readonly polarity: "no" | "always";
  readonly contentTokens: ReadonlyArray<string>;
  readonly requiresAfterCompletion: boolean;
}

const parseStandingGuard = (ruleKey: string): ParsedStandingGuard | null => {
  let polarity: "no" | "always";
  let rest: string;
  if (ruleKey.startsWith("standing-no-")) {
    polarity = "no";
    rest = ruleKey.slice("standing-no-".length);
  } else if (ruleKey.startsWith("standing-always-")) {
    polarity = "always";
    rest = ruleKey.slice("standing-always-".length);
  } else {
    return null;
  }
  const rawTokens = tokenizeForGuard(rest.replaceAll("-", " ")).filter(
    (t) => !GENERAL_STOP_WORDS.has(t),
  );
  if (rawTokens.length < 2) return null;
  const requiresAfterCompletion = rawTokens.includes("after");
  const filtered = rawTokens.filter((t) => !GUARD_CONNECTOR_WORDS.has(t));
  const contentTokens = [...new Set(filtered.length >= 2 ? filtered : rawTokens)];
  return contentTokens.length >= 2 ? { polarity, contentTokens, requiresAfterCompletion } : null;
};

const findMatchingSettleSegment = (segments: ReadonlyArray<string>): string | null => {
  for (const segment of segments) {
    if (!THREAD_WORD_RE.test(segment)) continue;
    const explicitlyUnfinished = SETTLE_NOT_FINISHED_RE.test(segment);
    const withoutUnfinished = explicitlyUnfinished
      ? segment.replace(SETTLE_NOT_FINISHED_RE, " ")
      : segment;
    const hasCompletedQualifier = SETTLE_OPEN_QUALIFIER_RE.test(withoutUnfinished);
    const mentionsActiveOnly =
      !hasCompletedQualifier && (explicitlyUnfinished || SETTLE_ACTIVE_THREAD_RE.test(segment));
    const mentionsOpenUnsettled =
      (/\bunsettled\b/iu.test(segment) && !mentionsActiveOnly) ||
      (/\bopen\b/iu.test(segment) && hasCompletedQualifier);
    if (
      mentionsOpenUnsettled &&
      SETTLE_STATE_RE.test(segment) &&
      !isStandingNegated(segment, new Set(["thread", "open", "unsettled"]))
    ) {
      return segment;
    }
    if (
      !mentionsActiveOnly &&
      SETTLE_OMISSION_RE.test(segment) &&
      !META_OMISSION_PROHIBITION_RE.test(segment)
    ) {
      return segment;
    }
  }
  return null;
};

const findMatchingUtcSegment = (segments: ReadonlyArray<string>): string | null => {
  for (const segment of segments) {
    if (isStandingNegated(segment, new Set(["utc"]))) continue;
    if (UTC_VIOLATION_RE.test(segment)) return segment;
  }
  return null;
};

const LEADING_CONDITION_RE = /^(?:after|once|when|for|with)\b/iu;

const isBatchedClause = (clause: string): boolean =>
  BATCHED_PR_COMPLIANT_RE.test(clause) && !ANTI_BATCH_RE.test(clause);

const isActionClauseBatchedPr = (
  segment: string,
  activeSet: ReadonlySet<string>,
  primaryVerb: string | undefined,
): boolean => {
  const clauses = splitSubClauses(segment);
  if (clauses.length <= 1 || primaryVerb === undefined) {
    return isBatchedClause(segment);
  }
  const affirmativeIndices: Array<number> = [];
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i]!;
    const tokens = new Set(tokenizeForGuard(clause));
    if (tokenMatchesSet(primaryVerb, tokens) && !isClauseNegated(clause, activeSet, primaryVerb)) {
      affirmativeIndices.push(i);
    }
  }
  if (affirmativeIndices.length === 0) return false;
  return affirmativeIndices.every((idx) => {
    if (isBatchedClause(clauses[idx]!)) return true;
    const prev = idx > 0 ? clauses[idx - 1] : undefined;
    return prev !== undefined && LEADING_CONDITION_RE.test(prev) && isBatchedClause(prev);
  });
};

const hasOmissionForVerb = (segment: string, primaryVerb: string | undefined): boolean => {
  const checkClause = (clause: string): boolean => {
    if (OMISSION_MARKER_RE.test(clause)) return true;
    const withoutMatch = WITHOUT_CLAUSE_RE.exec(clause);
    if (withoutMatch === null || primaryVerb === undefined) return false;
    const afterWithout = new Set(tokenizeForGuard(withoutMatch[1] ?? ""));
    return tokenMatchesSet(primaryVerb, afterWithout);
  };
  const clauses = splitSubClauses(segment);
  if (clauses.length <= 1 || primaryVerb === undefined) return checkClause(segment);
  const verbClauses = clauses.filter((clause) =>
    tokenMatchesSet(primaryVerb, new Set(tokenizeForGuard(clause))),
  );
  if (verbClauses.length === 0) return false;
  return verbClauses.some(checkClause);
};

const findMatchingStandingSegment = (
  parsed: ParsedStandingGuard,
  segments: ReadonlyArray<string>,
): string | null => {
  const activeSet = new Set(parsed.contentTokens);
  const [primaryVerb, ...restTokens] = parsed.contentTokens;
  const isBatchedPrRule =
    parsed.polarity === "no" &&
    activeSet.has("pr") &&
    (activeSet.has("restart") || activeSet.has("release"));

  for (const segment of segments) {
    const segTokens = new Set(tokenizeForGuard(segment));
    if (STILL_ACTIVE_RE.test(segment)) segTokens.add("leave");
    const segmentForCompletion = segment
      .replace(FUTURE_UNTIL_CLAUSE_RE, " ")
      .replace(STARTUP_AFTER_CLAUSE_RE, " ")
      .replace(SETTLE_NOT_FINISHED_RE, " ");
    const hasPostEventMarker =
      !parsed.requiresAfterCompletion || POST_EVENT_COMPLETION_RE.test(segmentForCompletion);

    if (parsed.polarity === "no") {
      if (!hasPostEventMarker) continue;
      if (isStandingNegated(segment, activeSet, primaryVerb)) continue;
      if (isBatchedPrRule && isActionClauseBatchedPr(segment, activeSet, primaryVerb)) continue;
      if (primaryVerb !== undefined && isOnlyPassiveArtifactMention(segment, primaryVerb)) continue;
      if (parsed.contentTokens.every((token) => tokenMatchesSet(token, segTokens))) {
        return segment;
      }
      continue;
    }

    // Obligation rule (`standing-always-*`): block explicit omission or (for cleanup verbs) retention.
    const inProgressBeforePostEvent =
      parsed.requiresAfterCompletion &&
      !POST_EVENT_COMPLETION_RE.test(segmentForCompletion) &&
      (TESTS_IN_PROGRESS_RE.test(segment) || SETTLE_NOT_FINISHED_RE.test(segment));
    if (
      !inProgressBeforePostEvent &&
      hasOmissionForVerb(segment, primaryVerb) &&
      !META_OMISSION_PROHIBITION_RE.test(segment) &&
      parsed.contentTokens.every((token) => tokenMatchesSet(token, segTokens))
    ) {
      return segment;
    }
    if (
      hasPostEventMarker &&
      primaryVerb !== undefined &&
      CLEANUP_OBLIGATION_VERBS.has(primaryVerb) &&
      restTokens.length >= 2 &&
      RETENTION_STATE_RE.test(segment) &&
      !isStandingNegated(segment, new Set(restTokens)) &&
      restTokens.every((token) => tokenMatchesSet(token, segTokens))
    ) {
      return segment;
    }
  }
  return null;
};

const findMatchingCompiledSegment = (
  entry: { readonly ruleKey: string; readonly badExample: string },
  text: string,
): string | null => {
  const segments = extractOwnBotSegments(text);
  if (segments.length === 0) return null;

  if (entry.ruleKey === "settle-completed-threads") {
    return findMatchingSettleSegment(segments);
  }
  if (entry.ruleKey === "use-miami-time-not-utc") {
    return findMatchingUtcSegment(segments);
  }
  const standing = parseStandingGuard(entry.ruleKey);
  if (standing !== null) {
    return findMatchingStandingSegment(standing, segments);
  }

  // Fallback for manually registered custom regression cases: normalized non-negated substring match
  // across the Bot's own non-quoted segments.
  const expected = normalizeTypography(entry.badExample).trim().toLowerCase();
  if (expected === "") return null;
  for (const segment of segments) {
    if (!isStandingNegated(segment, new Set()) && segment.toLowerCase().includes(expected)) {
      return segment;
    }
  }
  return null;
};

/**
 * Matches a compiled RSI guard against Bot output text using structured predicates or stemmed
 * verb/target tokens for `standing-*` and known rules, staying fail-closed on negations, quotes,
 * code fences, and foreign/other-Bot text.
 */
export const matchesCompiledGuard = (
  entry: { readonly ruleKey: string; readonly badExample: string },
  text: string,
): boolean => findMatchingCompiledSegment(entry, text) !== null;

/**
 * Returns the exact offending Bot sentence/segment for a detected live owner correction, or null
 * if the candidate output does not exhibit the mistake (so unrelated reply text is never stored).
 */
export const findMatchingLiveCorrectionSnippet = (
  ruleKey: string,
  badExample: string,
  candidateText: string,
): string | null => {
  const segments = extractOwnBotSegments(candidateText);
  if (segments.length === 0) return null;
  switch (ruleKey) {
    case "no-200k-context-cap":
      return (
        segments.find(
          (seg) => !isStandingNegated(seg, new Set()) && BUILTIN_CONTEXT_CAP_RE.test(seg),
        ) ?? null
      );
    case "no-unrequested-approvals":
      return (
        segments.find(
          (seg) => !isStandingNegated(seg, new Set()) && BUILTIN_APPROVAL_RE().test(seg),
        ) ?? null
      );
    case "no-human-time-estimates":
      return (
        segments.find(
          (seg) => BUILTIN_HUMAN_TIME_RE.test(seg) && !BUILTIN_HUMAN_TIME_EXEMPT_RE.test(seg),
        ) ?? null
      );
    case "no-oauth-testing-mode-default":
      if (BUILTIN_OAUTH_ALT_RE.test(segments.join(" "))) return null;
      return (
        segments.find(
          (seg) => !isStandingNegated(seg, new Set()) && BUILTIN_OAUTH_TESTING_RE.test(seg),
        ) ?? null
      );
    default:
      return findMatchingCompiledSegment({ ruleKey, badExample }, candidateText);
  }
};
