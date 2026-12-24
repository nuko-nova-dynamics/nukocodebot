export interface PullRequestId {
  readonly repository: string;
  readonly number: number;
}

interface Named {
  readonly repository: string | null;
  readonly number: number;
}

const LINK = String.raw`(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)`;
const NAMED = new RegExp(
  [
    String.raw`${LINK}(?:\/[a-z]+)?(?:[?#][^\s)]*)?`,
    String.raw`(?<![\w./-])([a-z0-9-]+\/[\w.-]+)#(\d+)\b`,
    String.raw`(?<![\w/&])#(\d+)\b`,
    String.raw`\b(?:prs|pull requests)\s+((?:#?\d+(?:,\s*and\s+|,\s*|\s+and\s+|\s*&\s*))*#?\d+)\b`,
    String.raw`\b(?:pr|pull request)\s*(\d+)\b`,
  ].join("|"),
  "giu",
);

export const parsePullRequestId = (url: string): PullRequestId | null => {
  const match = new RegExp(`^${LINK}(?:[/?#].*)?$`, "iu").exec(url.trim());
  return match === null ? null : { repository: match[1]!.toLowerCase(), number: Number(match[2]) };
};

const QUOTED = " \u2039quoted\u203A ";
export const ownWords = (text: string): string =>
  text
    .replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'")
    .replace(/<assistant_citations>[\s\S]*$/u, "")
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/gu, QUOTED)
    .replace(/"[^"]*(?:"|$)|\u201C[^\u201D]*(?:\u201D|$)|\u00AB[^\u00BB]*(?:\u00BB|$)/gu, QUOTED)
    .replace(/(?<=^|[\s(:])'[^'\n]+'(?=[\s.,;:?!)]|$)/gmu, QUOTED)
    .replace(/\[assistant-quote-\d+\]/gu, " ")
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join("\n")
    .trim();

interface Sentence {
  readonly text: string;
  readonly introduced: boolean;
  readonly names: ReadonlyArray<Named>;
}

const NAME = String.raw`\u27E6\d+\u27E7`;
const namesOf = (match: RegExpMatchArray): ReadonlyArray<Named> => {
  const [, linkRepo, linkNumber, repo, number, bare, list, single] = match;
  if (list !== undefined)
    return [...list.matchAll(/\d+/gu)].map(([one]) => ({ repository: null, number: Number(one) }));
  return [
    {
      repository: (linkRepo ?? repo)?.toLowerCase() ?? null,
      number: Number(linkNumber ?? number ?? bare ?? single),
    },
  ];
};
const sentencesIn = (own: string): ReadonlyArray<Sentence> => {
  const names: Array<Named> = [];
  const marked = own.replace(NAMED, (...args) => {
    const found = namesOf(args as unknown as RegExpMatchArray);
    return found.map((name) => `\u27E6${names.push(name) - 1}\u27E7`).join(" and ");
  });
  return marked
    .split(/\n|(?<=[.!?])\s+/u)
    .map((text) => text.trim())
    .filter((text) => text !== "")
    .map((text, index, all) => ({
      text: text.toLowerCase(),
      introduced: all[index - 1]?.endsWith(":") === true,
      names: [...text.matchAll(/\u27E6(\d+)\u27E7/gu)].map(([, at]) => names[Number(at)]!),
    }));
};
const namedIn = (own: string) => sentencesIn(own).flatMap(({ names }) => names);

const FINISHED = String.raw`(?:finish(?:es|ed)?|done|ready|green|pass(?:es|ed)?|approve[sd]?(?:\s+(?:it|them))?|complete[sd]?)`;
const WHEN_FINISHED = String.raw`(?:as soon as|as|when|once|after|if)\s+(?:(?:they|it|each(?:\s+one)?|all|both|everything|(?:the\s+|all\s+)?(?:checks|tests)|ci|codex)(?:'s|'re|\s+is|\s+are|\s+has|\s+have)?\s+)?(?:all\s+)?${FINISHED}(?:\s+and\s+(?:codex\s+)?${FINISHED})*`;

const COUNTS: ReadonlyArray<string> = "two three four five six seven eight nine ten".split(" ");
const COUNT = `(?:${COUNTS.join("|")})`;
const VERB = "(?:merge|ship|land|release|deploy)";
const LEAD = String.raw`(?:(?:yes|yep|yeah|yup|sure|ok|okay|s[ií]|dale|please|now|so|then|and|go ahead|do it|can|could|may|should|shall|would|i|we|you|do|want|like|me|to)[\s,]+)*`;
const PULL = String.raw`(?:prs?|pull requests?)`;
const WORD = String.raw`(?!(?:for|to|of|on|about|in|into|that|which|who|from|with|without|and|or|but|before|after|by|at|as|if|when|once|than|not|no|instead)\b)[\p{L}\p{N}\u2039\u203A-]+`;
const DESCRIBED = String.raw`(?:(?:the|my|your)\s+${WORD}(?:\s+${WORD}){0,7}|\u2039quoted\u203A)`;
const ONE = String.raw`(?:(?:the\s+)?${PULL}\s+)?${NAME}(?:\s*\(${DESCRIBED}\))?`;
const LIST = String.raw`${ONE}(?:\s*(?:,\s*and|,|and|&|\+)\s*${ONE})*`;
const POINTS = String.raw`(?:it|this(?:\s+(?:one|${PULL}))?|that|them|these|those|both(?:\s+(?:of them|${PULL}))?|all(?:\s+of\s+(?:them|these))?|(?:(?:all|the|these|those|all\s+of\s+the|all\s+the)\s+)?${COUNT}(?:\s+${PULL})?|all\s+${PULL})`;
const LIKE_THEM = String.raw`(?:\s*,?\s*and\s+(?:any\s+)?later\s+ones\s+like\s+(?:them|these|it))?`;
const TAIL = String.raw`(?:\s*,?\s*(?:(?:in)?to\s+(?:main|master)|now|today|right away|please|thanks|(?:and|then|and then)\s+${VERB}(?:\s+(?:it|them))?))*`;

const REQUEST = new RegExp(
  String.raw`^${LEAD}(?<verb>${VERB})(?:\s+and\s+${VERB})?` +
    String.raw`(?:\s+(?:(?<listed>${LIST})|${DESCRIBED}[\s,]*\(?\s*(?<bracketed>${ONE})\s*\)?|(?<points>${POINTS})|(?<described>${DESCRIBED})))?` +
    String.raw`${LIKE_THEM}(?:\s*:\s*(?<after>${LIST}))?${TAIL}(?:\s*,?\s*(?<finishing>${WHEN_FINISHED}))?\s*[?.!]*$`,
  "u",
);
interface Request {
  readonly names: ReadonlyArray<Named>;
  readonly count: number | "any";
  readonly coversLater: boolean;
}

const countOf = (points: string | undefined): number | "any" => {
  if (points === undefined) return 1;
  const at = COUNTS.findIndex((count) => new RegExp(`\\b${count}\\b`, "u").test(points));
  if (at !== -1) return at + 2;
  if (/^both\b/u.test(points)) return 2;
  return /^(?:them|these|those|all)\b/u.test(points) ? "any" : 1;
};

const requestOf = ({ text, names, introduced }: Sentence): Request | undefined => {
  const match = introduced ? null : REQUEST.exec(text);
  if (match === null) return undefined;
  const { verb, listed, bracketed, points, described, after, finishing } = match.groups!;
  if (described !== undefined && verb !== "merge") return undefined;
  const direct = listed !== undefined || bracketed !== undefined || after !== undefined;
  return {
    names: direct ? names : [],
    count: countOf(points),
    coversLater: finishing !== undefined,
  };
};

const SETS_A_CONDITION =
  /\b(?:only|unless|until|before|after|wait|hold|first|later|if|once|when)\b/u;

const questionRequest = (question: string): Request | undefined => {
  const sentences = sentencesIn(question);
  const last = sentences.findLastIndex(({ text }) => text.endsWith("?"));
  const conditions = sentences
    .slice(last + 1)
    .map(({ text }) => text.replace(new RegExp(String.raw`\b${WHEN_FINISHED}`, "gu"), " "));
  if (last !== -1 && conditions.some((text) => SETS_A_CONDITION.test(text))) return undefined;
  if (last !== -1) return requestOf(sentences[last]!);
  const requests = sentences.flatMap((sentence) => requestOf(sentence) ?? []);
  return requests.length === 1 ? requests[0] : undefined;
};

const YES_WORDS = new Set(
  "yes yep yeah yup sure ok okay si sí dale please pls go ahead do it that this them these those all both of the two three four five six pr prs pull request requests approve approved proceed now sounds good great perfect thanks thank you lgtm recommended to and".split(
    " ",
  ),
);
const SAYS_YES =
  /\b(?:yes|yep|yeah|yup|sure|ok|okay|dale|go ahead|do it|approved?|lgtm|proceed)\b|(?:^|\s)s[ií](?:\s|$)/u;

interface Approval {
  readonly names: ReadonlyArray<Named>;
  readonly request: Request | undefined;
  readonly coversLater: boolean;
}

const approvalIn = (own: string): Approval | undefined => {
  const plainYes = own
    .replace(/[\u{1F44D}\u2705][\u{1F3FB}-\u{1F3FF}\uFE0F]?/gu, " yes ")
    .replace(/\(recommended\)/iu, "");
  const sentences = sentencesIn(plainYes);
  if (sentences.length === 0 || own.includes("?")) return undefined;
  const requests: Array<Request> = [];
  const names: Array<Named> = [];
  let says = false;
  let finishing = false;
  for (const sentence of sentences) {
    const request = requestOf(sentence);
    if (request !== undefined) {
      requests.push(request);
      names.push(...request.names);
      continue;
    }
    const rest = sentence.text.replace(new RegExp(String.raw`\b${WHEN_FINISHED}`, "gu"), " ");
    const waits = rest !== sentence.text;
    const words = rest
      .replace(new RegExp(NAME, "gu"), " ")
      .replace(/[^\p{L}\p{N}'\u2039\u203A]+/gu, " ")
      .trim();
    if (words !== "" && !words.split(" ").every((word) => YES_WORDS.has(word))) return undefined;
    if (waits && sentence.names.length > 0) return undefined;
    says ||= SAYS_YES.test(words);
    finishing ||= waits;
    names.push(...sentence.names);
  }
  if (!says && requests.length === 0) return undefined;
  const parts = sentences.filter((sentence) => sentence.names.length > 0).length;
  if (parts > 1 && (finishing || requests.some((request) => request.coversLater))) return undefined;
  return {
    names,
    request: requests[0],
    coversLater: requests.length > 0 ? requests.every((request) => request.coversLater) : finishing,
  };
};

const LEFT_OUT_WORDS = new Set(
  "all but except for not without besides other than hold wait waits with and or yet now please today the pr prs pull request requests merge".split(
    " ",
  ),
);
const splitLeftOut = (own: string) => {
  const match =
    /\b(all\s+(?:but|except)|except(?:\s+for)?|but(?:\s+not)?|not|without|besides|other\s+than|hold|wait\s+with)\b/iu.exec(
      own,
    );
  if (match === null) return { kept: own, leftOut: [] };
  const leftOut = namedIn(own.slice(match.index));
  if (leftOut.length === 0) return { kept: own, leftOut };
  const [rest] = sentencesIn(own.slice(match.index).replace(/\n|[.!?]\s/gu, " ; "));
  const others = rest!.text
    .replace(new RegExp(NAME, "gu"), " ")
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word !== "" && !LEFT_OUT_WORDS.has(word));
  if (others.length > 0) return { kept: own, leftOut };
  const before = own.slice(0, match.index).replace(/[\s,;:]+$/u, "");
  if (!/^all/iu.test(match[0])) return { kept: before, leftOut };
  return { kept: before === "" ? "yes, all" : `${before} all`, leftOut };
};

export const isClearYes = (text: string): boolean =>
  approvalIn(splitLeftOut(ownWords(text)).kept) !== undefined;

export const namesItsMerge = (text: string): boolean =>
  (approvalIn(splitLeftOut(ownWords(text)).kept)?.request?.names.length ?? 0) > 0;

export const asksForAnswer = (text: string): boolean =>
  sentencesIn(ownWords(text)).some(({ text: sentence }) =>
    /\?|\b(?:your\s+(?:yes|ok(?:ay)?|go(?:[- ]ahead)?|approval)|say\s+(?:yes|the\s+word|go))\b/u.test(
      sentence,
    ),
  );

const reposIn = (names: ReadonlyArray<Named>) =>
  new Set(names.flatMap(({ repository }) => (repository === null ? [] : [repository])));

const mentionsRepo = (text: string, repository: string) => {
  const name = repository.split("/")[1]!.replace(/[^\w]/gu, "\\$&");
  return new RegExp(String.raw`(?<![\w-])${name}(?![\w-])`, "iu").test(text);
};

type Naming = "full" | "bare" | undefined;

const naming = (
  names: ReadonlyArray<Named>,
  { repository, number }: PullRequestId,
  context: string,
): Naming => {
  const same = names.filter((name) => name.number === number);
  if (same.some((name) => name.repository === repository)) return "full";
  if (!same.some((name) => name.repository === null)) return undefined;
  const repos = reposIn(namedIn(context));
  if (repos.size > 0) return repos.size === 1 && repos.has(repository) ? "full" : undefined;
  return mentionsRepo(context, repository) ? "full" : "bare";
};

const distinct = (names: ReadonlyArray<Named>) => {
  const full = new Set(
    names.flatMap(({ repository, number }) =>
      repository === null ? [] : [`${repository}#${number}`],
    ),
  );
  const bare = new Set(
    names.flatMap(({ repository, number }) => (repository === null ? [number] : [])),
  );
  return [
    ...full,
    ...[...bare].filter((number) => ![...full].some((name) => name.endsWith(`#${number}`))),
  ];
};

const namedAnywhereIn = (text: string) =>
  sentencesIn(text.replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'")).flatMap(
    ({ names }) => names,
  );

const coveredBy = (
  request: Request,
  question: string,
  isSubject: boolean,
  pullRequest: PullRequestId,
  context: string,
): Naming => {
  if (request.names.length > 0) return naming(request.names, pullRequest, context);
  const named = namedAnywhereIn(question);
  const count = distinct(named).length;
  if (count === 0) return isSubject && request.count === 1 ? "full" : undefined;
  if (request.count !== "any" && request.count !== count) return undefined;
  return isSubject && count === 1 && naming(named, pullRequest, context) !== undefined
    ? "full"
    : naming(named, pullRequest, context);
};

export const pullRequestsAskedIn = (question: string) => {
  const own = ownWords(question);
  const request = questionRequest(own);
  if (request === undefined) return undefined;
  const inQuestion = namedAnywhereIn(question);
  const names =
    request.names.length > 0
      ? request.names
      : request.count === "any" || request.count === distinct(inQuestion).length
        ? inQuestion
        : [];
  const repos = [...reposIn(inQuestion)];
  return names.map(({ repository, number }) => ({
    repository: repository ?? (repos.length === 1 ? repos[0]! : null),
    number,
  }));
};

const NEGATIVE = /\b(?:no|not|don't|never|stop|wait|hold|cancel|close|drop|leave|revert)\b/iu;
const HOLDS_MERGING =
  /\b(?:don't|do\s+not|never|stop|hold(?:\s+off)?(?:\s+on)?|no|not|wait\s+(?:to|before|with))\s+(?:(?:the|any|to|you|auto)[\s-]+)*(?:merg|ship|deploy|releas)/iu;
const STOP_WORDS = new Set(
  "no nope stop wait hold on off it that this not yet now don't do please for a sec second minute moment bit later just then".split(
    " ",
  ),
);
const isBareStop = (own: string) => {
  const words = own
    .toLowerCase()
    .split(/[^\p{L}']+/u)
    .filter((word) => word !== "");
  return (
    words.some((word) => ["no", "nope", "stop", "wait", "hold", "not", "don't"].includes(word)) &&
    words.every((word) => STOP_WORDS.has(word))
  );
};

type Verdict = "yes" | "no";

export interface TextDecision {
  readonly verdict: Verdict;
  readonly coversLater: boolean;
  readonly bare: boolean;
}

const decided = (verdict: Verdict, named: Naming, coversLater = false): TextDecision | undefined =>
  named === undefined ? undefined : { verdict, coversLater, bare: named === "bare" };

export interface CardAnswer {
  readonly question: string;
  readonly labels: ReadonlyArray<string>;
  readonly picked: ReadonlyArray<string>;
  readonly typed: string;
  readonly withheld: boolean;
}

const ONLY_NAMES = new RegExp(String.raw`^(?:merge\s+)?${LIST}[.!]*$`, "u");
const WHICH = new RegExp(
  String.raw`^which(?:\s+(?:ones?|${PULL}|of (?:these|them)))?\s+(?:should|can|may)\s+(?:i|we)\s+${VERB}(?:\s+now)?\?$`,
  "u",
);

export const readCardAnswer = (
  card: CardAnswer,
  pullRequest: PullRequestId,
  isSubject: boolean,
): TextDecision | undefined => {
  const question = ownWords(card.question);
  const labels = card.labels.map(ownWords);
  const answers = [...card.picked, card.typed]
    .map(ownWords)
    .filter((answer) => answer !== "")
    .map(splitLeftOut);
  const context = [question, ...labels, ownWords(card.typed)].join("\n");
  const out = naming(
    answers.flatMap(({ leftOut }) => leftOut),
    pullRequest,
    context,
  );
  if (out !== undefined) return decided("no", out);

  const request = questionRequest(question);
  if (card.withheld) {
    if (!new RegExp(String.raw`\b${VERB}\b`, "iu").test(context)) return undefined;
    return decided("no", isSubject ? "full" : naming(namedIn(context), pullRequest, context));
  }
  const last = sentencesIn(question).findLast(({ text }) => text.endsWith("?"));
  const which = last !== undefined && WHICH.test(last.text);
  if (which) {
    const chosen = answers.flatMap(({ kept }) => sentencesIn(kept));
    return chosen.every(({ text }) => ONLY_NAMES.test(text))
      ? decided(
          "yes",
          naming(
            chosen.flatMap(({ names }) => names),
            pullRequest,
            context,
          ),
        )
      : undefined;
  }
  const approvals = answers.map(({ kept }) => approvalIn(kept));
  if (approvals.length === 0 || approvals.includes(undefined)) return undefined;
  const given = approvals as ReadonlyArray<Approval>;
  const asked = request ?? given.find((approval) => approval.request !== undefined)?.request;
  if (asked === undefined) return undefined;
  const chosen = given.flatMap(({ names }) => names);
  const named =
    chosen.length > 0
      ? naming(chosen, pullRequest, context)
      : coveredBy(asked, card.question, isSubject, pullRequest, context);
  return decided(
    "yes",
    named,
    request?.coversLater === true || given.every(({ coversLater }) => coversLater),
  );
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
  const own = ownWords(message);
  const { kept, leftOut } = splitLeftOut(own);
  const out = naming(leftOut, pullRequest, own);
  if (out !== undefined) return decided("no", out);
  const approval = approvalIn(kept);
  if (approval !== undefined) {
    if (approval.request !== undefined && approval.names.length > 0)
      return decided("yes", naming(approval.names, pullRequest, own), approval.coversLater);
    const asks = before.flatMap(({ text, isSubject }) => {
      const question = ownWords(text);
      const request = questionRequest(question);
      return request === undefined ? [] : [{ question, text, isSubject, request }];
    });
    const open = approval.request === undefined ? before.length : asks.length;
    const all = approval.request?.count === "any" || /\b(?:all|both|them)\b/iu.test(kept);
    if (open > 1 && !all) return undefined;
    for (const { question, text, isSubject, request } of asks) {
      const context = `${question}\n${own}`;
      const named = coveredBy(request, text, isSubject, pullRequest, context);
      const chosen =
        approval.names.length === 0 || naming(approval.names, pullRequest, context) !== undefined;
      if (named !== undefined && chosen)
        return decided("yes", named, request.coversLater || approval.coversLater);
    }
    return undefined;
  }
  const names = namedIn(own);
  if (names.length > 0)
    return NEGATIVE.test(own) ? decided("no", naming(names, pullRequest, own)) : undefined;
  if (HOLDS_MERGING.test(own)) return "hold";
  return isBareStop(own) ? "stop" : undefined;
};

export const asksAbout = ({ text, isSubject }: AskedText, pullRequest: PullRequestId): boolean =>
  isSubject || naming(namedIn(ownWords(text)), pullRequest, ownWords(text)) !== undefined;

export const effectsNamedIn = <Effect extends string>(
  text: string,
  effects: ReadonlyArray<Effect>,
  pullRequest: PullRequestId,
): ReadonlyArray<Effect> => {
  const own = ownWords(text);
  const several = distinct(namedAnywhereIn(text)).length > 1;
  const phrases = new Map(effects.map((effect) => [effect.replaceAll("_", " "), effect]));
  return sentencesIn(own).flatMap(({ text: sentence, names }) => {
    const about = /^(it|this|merging it|(?:pr\s+)?\u27E6\d+\u27E7)\s+(.*?)(?::.*)?[.!]?$/u.exec(
      sentence,
    );
    if (about === null) return [];
    const [first] = names;
    if (first === undefined ? several : naming([first], pullRequest, own) === undefined) return [];
    const stated = about[2]!.split(/\s*,\s*and\s+|\s*,\s*|\s+and\s+/u).map((part) => part.trim());
    const found = stated.flatMap((part) => phrases.get(part) ?? []);
    return found.length === stated.length ? found : [];
  });
};
