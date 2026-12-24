export interface PullRequestId {
  readonly repository: string;
  readonly number: number;
}

interface Named {
  readonly repository: string | null;
  readonly number: number;
  readonly at: number;
}

const LINK = String.raw`(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)`;
const NAMED = new RegExp(
  [
    String.raw`${LINK}(?:\/[a-z]+)?`,
    String.raw`(?<![\w./-])([a-z0-9-]+\/[\w.-]+)#(\d+)\b`,
    String.raw`(?<![\w/&])#(\d+)\b`,
    String.raw`\b(?:prs|pull requests)\s+((?:#?\d+(?:,\s*and\s+|,\s*|\s+and\s+|\s*&\s*))*#?\d+)\b`,
    String.raw`\b(?:pr|pull request)\s*(\d+)\b`,
  ].join("|"),
  "giu",
);

const namedIn = (text: string): ReadonlyArray<Named> =>
  [...text.matchAll(NAMED)].flatMap((match): ReadonlyArray<Named> => {
    const [, linkRepo, linkNumber, repo, number, bare, list, single] = match;
    const at = match.index;
    if (linkRepo !== undefined)
      return [{ repository: linkRepo.toLowerCase(), number: Number(linkNumber), at }];
    if (repo !== undefined) return [{ repository: repo.toLowerCase(), number: Number(number), at }];
    if (list !== undefined)
      return [...list.matchAll(/\d+/gu)].map(([one]) => ({
        repository: null,
        number: Number(one),
        at,
      }));
    return [{ repository: null, number: Number(bare ?? single), at }];
  });

const withoutNames = (text: string) => text.replace(NAMED, " ");

export const parsePullRequestId = (url: string): PullRequestId | null => {
  const match = new RegExp(`^${LINK}(?:[/?#].*)?$`, "iu").exec(url.trim());
  return match === null ? null : { repository: match[1]!.toLowerCase(), number: Number(match[2]) };
};

const plain = (text: string) => text.replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'");

const QUOTED = " (quoted) ";

export const ownWords = (text: string): string =>
  plain(text)
    .replace(/<assistant_citations>[\s\S]*$/u, "")
    .replace(
      /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"]*"|\u201C[^\u201D]*\u201D|\u00AB[^\u00BB]*\u00BB/gu,
      QUOTED,
    )
    .replace(/\[assistant-quote-\d+\]/gu, " ")
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join("\n")
    .trim();

const FINISHED = String.raw`(?:finish(?:es|ed)?|done|ready|green|pass(?:es|ed)?|approve[sd]?(?:\s+(?:it|them))?|complete[sd]?)`;
const WHEN_FINISHED = new RegExp(
  String.raw`\b(?:as soon as|as|when|once|after|if)\s+(?:(?:they|it|each(?:\s+one)?|all|both|everything|(?:the\s+|all\s+)?(?:checks|tests)|ci|codex)(?:'s|'re|\s+is|\s+are|\s+has|\s+have)?\s+)?(?:all\s+)?${FINISHED}(?:\s+and\s+(?:codex\s+)?${FINISHED})*\b`,
  "giu",
);
const coversFinishing = (text: string) => plain(text).search(WHEN_FINISHED) !== -1;
const withoutFinishing = (text: string) => plain(text).replace(WHEN_FINISHED, " ");

const MERGE_VERB = /\b(?:merge|ship|land|release|deploy|approve)\b/iu;
const VERB = new RegExp(MERGE_VERB.source, "giu");
const LEADS_TO_VERB =
  /(?:^|[,:;(]|\b(?:yes|ok(?:ay)?|now|please|then|and|(?:should|shall|may|can|could)\s+(?:i|we)|(?:want|like)\s+me\s+to|(?:ok(?:ay)?|fine|safe|ready)\s+to))\s*$/iu;
const REFUSES =
  /\b(?:not|never|without|wait|hold|stop|before|until|instead|rather|unless)\b|n't\b/iu;
const OBJECT_ENDS =
  /[;?!]|\.(?:\s|$)|,(?!\s*(?:and\s+)?(?:#|\d|pr\b|https?:|[\w-]+\/[\w.-]+#))|\b(?:but|or|then|while|so|because|which|that\s+\w+s|who|after|before|when|once|as|if|into|with|without|instead|except)\b|\band\b(?!\s*(?:#|\d|prs?\b|pull\b|https?:|[\w-]+\/[\w.-]+#))/iu;
const STARTS_OBJECT =
  /^\s*(?:$|[?.!]|now\b|it\b|this\b|that\b|them\b|these\b|those\b|all\b|both\b|the\b|my\b|your\b|its\b|prs?\b|pull\s+requests?\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|#|https?:|(?:www\.)?github\.com|[\w-]+\/[\w.-]+#)/iu;

const DESCRIBES =
  /^\s*(?:the|my|your|its)\b(?!\s+(?:two|three|four|five|six|seven|eight|nine|ten|prs?|pull\s+requests?)\b)/iu;
const NAMED_IN_BRACKETS = /\(\s*(?:prs?\s*)?(?:#|https?:|[\w-]+\/[\w.-]+#)/iu;

interface Request {
  readonly object: string;
  readonly coversLater: boolean;
}

const requestsIn = (sentence: string): ReadonlyArray<Request> =>
  [...sentence.matchAll(VERB)].flatMap((verb) => {
    const lead = sentence.slice(0, verb.index);
    const rest = sentence.slice(verb.index + verb[0].length);
    if (!LEADS_TO_VERB.test(lead) || REFUSES.test(lead) || !STARTS_OBJECT.test(rest)) return [];
    const end = OBJECT_ENDS.exec(rest)?.index ?? rest.length;
    const after = rest.slice(end);
    const object = rest.slice(0, end);
    if (!/^merge$/iu.test(verb[0]) && DESCRIBES.test(object) && !NAMED_IN_BRACKETS.test(object))
      return [];
    return [
      {
        object,
        coversLater:
          after.search(WHEN_FINISHED) === 0 &&
          !/\bnow\b/iu.test(rest) &&
          namedIn(after).length === 0,
      },
    ];
  });
const asksTo = (sentence: string) => requestsIn(sentence).length > 0;
const REQUEST =
  /\?|\b(?:your\s+(?:yes|ok(?:ay)?|go(?:[- ]ahead)?|approval)|say\s+(?:yes|the\s+word|go)|want\s+me\s+to|shall\s+i|should\s+i|may\s+i|can\s+i)\b/iu;

const sentencesOf = (text: string) =>
  plain(text)
    .split(/\r?\n|(?<=[.!?])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");

export const asksForAnswer = (text: string): boolean =>
  sentencesOf(text).some((sentence) => REQUEST.test(sentence));

const ONLY_REFERS =
  /\b(?:after|before|follow(?:s|ing)?|since|like|unlike|from|for|to|of|on|about|fixes|to\s+fix|closes?|supersedes?|replaces?|contains?|includes?|based\s+on|on\s+top\s+of|behind|blocked\s+by|depends\s+on|needs|see|merged|not|except|without|than|until|than\s+in|as\s+in)\s+(?:the\s+|of\s+)?(?:pr\s+|prs\s+|pull\s+requests?\s+)?$/iu;
const asked = (text: string): ReadonlyArray<Named> =>
  namedIn(text).filter(
    ({ at }) =>
      !ONLY_REFERS.test(text.slice(0, at)) &&
      !/^(?:pr\s*)?\S+'s\b/iu.test(text.slice(at)) &&
      !/^\S+\s+(?:(?:is|was|has|have|are|were|been|already)\s+)*(?:merged|closed|live)\b/iu.test(
        text.slice(at),
      ),
  );

const COUNTS: Readonly<Record<string, number>> = {
  both: 2,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};
const countIn = (object: string): number | "any" => {
  const words = withoutNames(object)
    .toLowerCase()
    .split(/[^a-z0-9]+/u);
  for (const word of words) if (COUNTS[word] !== undefined) return COUNTS[word];
  return words.some((word) => ["them", "these", "those", "all", "prs", "requests"].includes(word))
    ? "any"
    : 1;
};

const keyOf = ({ repository, number }: Named) => `${repository ?? ""}#${number}`;
const distinct = (names: ReadonlyArray<Named>) => [
  ...new Map(names.map((name) => [keyOf(name), name])).values(),
];

interface Asked {
  readonly names: ReadonlyArray<Named>;
  readonly subject: boolean;
  readonly coversLater: boolean;
}

const askedToMerge = (question: string, picked: string): Asked | null => {
  const sentences = sentencesOf(question);
  const asking = sentences.filter(asksTo);
  const questions = asking.filter((sentence) => REQUEST.test(sentence));
  const inQuestion = (questions.length > 0 ? questions : asking).flatMap(requestsIn);
  const requests = inQuestion.length > 0 ? inQuestion : sentencesOf(picked).flatMap(requestsIn);
  if (requests.length === 0) return null;
  const coversLater = requests.every((request) => request.coversLater);
  const direct = distinct(requests.flatMap(({ object }) => asked(object)));
  if (direct.length > 0) return { names: direct, subject: false, coversLater };
  if (requests.some(({ object }) => namedIn(object).length > 0))
    return { names: [], subject: false, coversLater };
  const all = distinct(sentences.flatMap(asked));
  const [count] = requests.map(({ object }) => countIn(object));
  return {
    names: count === "any" || count === all.length ? all : [],
    subject: count === 1 || count === "any",
    coversLater,
  };
};

export const pullRequestsAskedIn = (question: string) =>
  askedToMerge(plain(question), "")?.names.map(({ repository, number }) => ({
    repository: repository ?? (reposIn(question).size === 1 ? [...reposIn(question)][0]! : null),
    number,
  })) ?? [];

const splitLeftOut = (text: string) => {
  const match =
    /\b(all\s+(?:but|except)|except(?:\s+for)?|but(?:\s+not)?|not|without|besides|other\s+than|hold|wait\s+with)\b/iu.exec(
      text,
    );
  if (match === null) return { kept: text, leftOut: [] };
  const leftOut = namedIn(text.slice(match.index));
  if (leftOut.length === 0) return { kept: text, leftOut };
  const all = /^all/iu.test(match[0]) ? " all" : "";
  return { kept: `${text.slice(0, match.index)}${all}`.replace(/[\s,;:]+$/u, ""), leftOut };
};

const PICKED_YES =
  /^\W*(?:yes|yep|yeah|sure|ok(?:ay)?|s[ií]|go\s+ahead|go\s+for\s+it|do\s+it|merge|ship|land|release|deploy|approved?|proceed|all|both|only|just)\b/iu;
const PICKED_LIMITS =
  /\b(?:no|not|never|without|but|except|unless|until|after|before|first|second|third|last|wait|hold|later|tonight|tomorrow|instead|draft|test|testing|review|check|ask|show|if|when|once|maybe|rather|close|part|half|some|one|former|latter)\b|n't\b|\?/iu;

const pickedYes = (label: string) => {
  const names = namedIn(label);
  const text = withoutNames(withoutFinishing(label));
  if (!PICKED_YES.test(text) || PICKED_LIMITS.test(text)) return false;
  return !/^\W*(?:only|just)\b/iu.test(text) || names.length > 0;
};

const TYPED_WORDS = new Set(
  "yes yep yeah yup sure ok okay si sí dale please pls go ahead do it that this them these those all both ones of and the two three four five six pr prs pull request requests merge ship land release deploy approve approved proceed now sounds good great perfect thanks thank you lgtm can i too as well".split(
    " ",
  ),
);
const TYPED_YES =
  /\b(?:yes|yep|yeah|yup|sure|ok|okay|dale|merge|ship|deploy|go ahead|do it|approved?|lgtm|proceed)\b|(?:^|\s)s[ií](?:\s|$)/u;

const typedYes = (text: string) => {
  if (text.includes("?") || text.length > 400) return false;
  const words = withoutNames(withoutFinishing(text))
    .toLowerCase()
    .replace(/[\u{1F44D}\u2705][\u{1F3FB}-\u{1F3FF}\uFE0F]?/gu, " yes ")
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim();
  return TYPED_YES.test(words) && words.split(" ").every((word) => TYPED_WORDS.has(word));
};

export const isClearYes = (text: string): boolean => typedYes(splitLeftOut(ownWords(text)).kept);

export const namesItsMerge = (text: string): boolean => {
  const { kept } = splitLeftOut(ownWords(text));
  return namedIn(kept).length > 0 && MERGE_VERB.test(withoutNames(kept));
};

const STOP_WORDS = new Set(
  "no nope stop wait hold on off it that this not yet now don't do please for a sec second minute moment bit later just then".split(
    " ",
  ),
);
const isBareStop = (text: string) => {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}']+/u)
    .filter((word) => word !== "");
  return (
    /\b(?:no|nope|stop|wait|hold|not|don't)\b/iu.test(text) &&
    words.every((word) => STOP_WORDS.has(word))
  );
};
const HOLDS_MERGING =
  /\b(?:don't|do\s+not|never|stop|hold(?:\s+off)?(?:\s+on)?|no|not|wait\s+(?:to|before|with))\s+(?:(?:the|any|to|you|auto)[\s-]+)*(?:merg|ship|deploy|releas)/iu;
const NEGATIVE = /\b(?:no|not|don't|never|stop|wait|hold|cancel|close|drop|leave|revert)\b/iu;

export type Verdict = "yes" | "no";

export interface TextDecision {
  readonly verdict: Verdict;
  readonly coversLater: boolean;
  readonly bare: boolean;
}

interface Target {
  readonly pullRequest: PullRequestId;
  readonly isSubject?: boolean;
}

const reposIn = (text: string) =>
  new Set(namedIn(text).flatMap(({ repository }) => (repository === null ? [] : [repository])));

const mentionsRepo = (text: string, repository: string) => {
  const name = repository.split("/")[1]!.replace(/[^\w]/gu, "\\$&");
  return new RegExp(String.raw`(?<![\w-])${name}(?![\w-])`, "iu").test(text);
};

const naming = (
  names: ReadonlyArray<Named>,
  { repository, number }: PullRequestId,
  context: string,
): "full" | "bare" | undefined => {
  const same = names.filter((name) => name.number === number);
  if (same.some((name) => name.repository === repository)) return "full";
  if (!same.some((name) => name.repository === null)) return undefined;
  const repos = reposIn(context);
  if (repos.size > 0) return repos.size === 1 && repos.has(repository) ? "full" : undefined;
  return mentionsRepo(context, repository) ? "full" : "bare";
};

export interface CardAnswer {
  readonly question: string;
  readonly labels: ReadonlyArray<string>;
  readonly picked: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }>;
  readonly typed: string;
  readonly withheld: boolean;
}

export const readCardAnswer = (card: CardAnswer, target: Target): TextDecision | undefined => {
  const question = plain(card.question);
  const labels = card.picked.map(({ label }) => splitLeftOut(plain(label)));
  const typed = splitLeftOut(plain(card.typed));
  const context = [question, ...card.labels, card.typed].join("\n");
  const how = (names: ReadonlyArray<Named>) => naming(names, target.pullRequest, context);
  const answer = [...labels.map(({ kept }) => kept), typed.kept].join("\n");
  const request = askedToMerge(question, answer);
  const decide = (verdict: Verdict, named: "full" | "bare"): TextDecision => ({
    verdict,
    coversLater: request?.coversLater === true || coversFinishing(answer),
    bare: named === "bare",
  });
  const out = how([...labels.flatMap(({ leftOut }) => leftOut), ...typed.leftOut]);
  if (out !== undefined) return decide("no", out);

  const kept = labels.map((label) => label.kept).join("\n");
  if (card.withheld) {
    const asks = request !== null || card.labels.some(asksTo) || HOLDS_MERGING.test(card.typed);
    const named = target.isSubject === true ? "full" : how(namedIn(context));
    return asks && named !== undefined ? decide("no", named) : undefined;
  }
  if (request === null) return undefined;
  const which = /\bwh(?:ich|at)\b/iu.test(question);
  const saysYes =
    labels.length > 0
      ? labels.every(
          (label) => pickedYes(label.kept) || (which && namedIn(label.kept).length > 0),
        ) &&
        (typed.kept === "" || typedYes(typed.kept))
      : typedYes(typed.kept);
  if (!saysYes) return undefined;
  const chosen = namedIn([kept, typed.kept].join("\n"));
  if (chosen.length > 0) {
    const named = how(chosen);
    return named === undefined ? undefined : decide("yes", named);
  }
  const plainYes = !MERGE_VERB.test([kept, typed.kept].join("\n"));
  if (plainYes && sentencesOf(question).some((one) => asksTo(one) && /\bor\b/iu.test(one)))
    return undefined;
  if (which) return undefined;
  const named = target.isSubject === true && request.subject ? "full" : how(request.names);
  return named === undefined ? undefined : decide("yes", named);
};

export interface AskedText {
  readonly text: string;
  readonly isSubject: boolean;
}

export const readTypedAnswer = (
  message: string,
  before: ReadonlyArray<AskedText>,
  pullRequest: PullRequestId,
): TextDecision | "hold" | "stop" | undefined => {
  const words = ownWords(message);
  const { kept, leftOut } = splitLeftOut(words);
  const how = (names: ReadonlyArray<Named>, context: string) => naming(names, pullRequest, context);
  const decide = (
    verdict: Verdict,
    named: "full" | "bare",
    coversLater = coversFinishing(kept),
  ): TextDecision => ({ verdict, coversLater, bare: named === "bare" });
  const out = how(leftOut, words);
  if (out !== undefined) return decide("no", out);
  const own = namedIn(kept);
  if (typedYes(kept)) {
    if (own.length > 0) {
      const named = how(own, words);
      if (named === undefined) return undefined;
      if (MERGE_VERB.test(withoutNames(kept))) return decide("yes", named);
    }
    const all = /\b(?:all|them|both|these|those)\b/iu.test(kept);
    const asks = before.flatMap(({ text, isSubject }) => {
      const request = askedToMerge(text, kept);
      return request === null ? [] : [{ text, isSubject, request }];
    });
    const open = MERGE_VERB.test(withoutNames(kept)) ? asks.length : before.length;
    if (asks.length === 0 || (open > 1 && !all)) return undefined;
    for (const { text, isSubject, request } of asks) {
      if (sentencesOf(text).some((one) => asksTo(one) && /\bor\b/iu.test(one))) continue;
      const context = `${text}\n${words}`;
      const named = isSubject && request.subject ? "full" : how(request.names, context);
      if (named !== undefined && (own.length === 0 || how(own, context) !== undefined))
        return decide("yes", named, request.coversLater || coversFinishing(kept));
    }
    return undefined;
  }
  const named = how(namedIn(words), words);
  if (named !== undefined)
    return NEGATIVE.test(withoutNames(words)) ? decide("no", named) : undefined;
  if (namedIn(words).length > 0) return undefined;
  if (HOLDS_MERGING.test(words)) return "hold";
  return isBareStop(words) ? "stop" : undefined;
};

export const asksAbout = (text: string, pullRequest: PullRequestId): boolean =>
  naming(namedIn(text), pullRequest, text) !== undefined;

export const effectsNamedIn = <Effect extends string>(
  text: string,
  effects: ReadonlyArray<Effect>,
): ReadonlyArray<Effect> => {
  const stated = sentencesOf(text.toLowerCase()).filter(
    (sentence) => !/\b(?:no|not|never|without|none|nothing|neither|nor|if)\b|n't\b/u.test(sentence),
  );
  return effects.filter((effect) =>
    stated.some((sentence) => sentence.includes(effect.replaceAll("_", " "))),
  );
};
