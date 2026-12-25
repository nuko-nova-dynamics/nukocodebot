import { nukoSubjectKey, nukoSubjectOfKey } from "../botChat/askSource.ts";
import {
  isNoWithoutMergeWords,
  ownerMessageWithholdsMerge,
  speaksOfMerging,
  splitCardAnswer,
} from "../constitution/lineage.ts";

export interface SaidAbout {
  readonly text: string;
  readonly subject?: string | undefined;
}

const FULL_REFERENCE =
  /(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)[^\s)]*|(?<![\w./-])([\w.-]+\/[\w.-]+?)(?:#|\s+(?:PR|pull\s+request)\s*#?)(\d+)/giu;
const NUMBER = /(?:\/pull\/|#|\b(?:PRs?|pull\s+requests?)\s*#?)(\d+)/giu;
const REFERENCE = String.raw`(?:(?:https?://)?(?:www\.)?github\.com/[\w.-]+/[\w.-]+/pull/\d+|(?:[\w.-]+/[\w.-]+(?:\s+PR)?\s*#?|PR\s*#?|#)\d+)`;
const REFERENCES = String.raw`${REFERENCE}(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)${REFERENCE})*`;
const HOLDS_IT = new RegExp(
  String.raw`^\s*(?:please\s+)?(?:hold|pause|park|skip|don't\s+merge|do\s+not\s+merge)\s+(?:off\s+on\s+)?${REFERENCES}(?:\s+(?:yet|for\s+now|today))?\s*$`,
  "iu",
);
const MERGE_VERB = String.raw`(?:merge|ship|publish|release|deploy)`;
const MERGES_IT = new RegExp(
  String.raw`^\s*(?:yes\s+|please\s+)?${MERGE_VERB}\s+${REFERENCES}(?:\s+(?:now|only|today|tonight|too))?\s*$`,
  "iu",
);
const ASKS_TO_MERGE = new RegExp(String.raw`\b${MERGE_VERB}\s+(${REFERENCES})`, "giu");
const ONLY_MENTIONS = new RegExp(
  String.raw`\b(?:after|once|until|before|when|needs?|requires?|depends\s+on|waits?\s+for|blocked\s+by|except|excluding|but\s+not|without|instead\s+of|hold|skip|(?:don't|dont|do\s+not|not|never)\s+${MERGE_VERB})\s+(?:[^\s.?!]+\s+){0,2}?(${REFERENCES})`,
  "giu",
);
const CLAUSES = new RegExp(
  String.raw`[.!?;,\n]+(?=\s|$)(?!\s*(?:and\s+)?${REFERENCE})|\s(?:and|but|then)\s(?!${REFERENCE})`,
  "iu",
);

const subjectOf = (url: string) => {
  const key = nukoSubjectKey(url);
  return key === null ? undefined : nukoSubjectOfKey(key);
};

const namedInFull = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(FULL_REFERENCE)].map(
    ([, linkedIn, linked, writtenIn, written]) =>
      `github.com/${(linkedIn ?? writtenIn)!.toLowerCase()}#${linked ?? written}`,
  );

const bareNumbers = (text: string): ReadonlyArray<string> =>
  [...text.replace(FULL_REFERENCE, " ").matchAll(NUMBER)].map(([, number]) => number!);

const repositoryOf = (subject: string) => subject.slice(0, subject.lastIndexOf("#"));

const numberOf = (subject: string) => subject.slice(subject.lastIndexOf("#") + 1);

const namesAny = (text: string) => namedInFull(text).length > 0 || bareNumbers(text).length > 0;

const mentions = (text: string, subject: string): boolean =>
  namedInFull(text).includes(subject) || bareNumbers(text).includes(numberOf(subject));

const cardOf = ({ text, subject }: SaidAbout) => {
  const { quotedQuestion, choices, replyText } = splitCardAnswer(text.trim());
  return {
    question: quotedQuestion,
    labels: choices.map(({ label }) => label),
    details: choices.flatMap(({ details }) => details),
    typed:
      choices.length > 0
        ? replyText.replace(/^[A-F](?:\s*,\s*[A-F])*(?:\r?\n|$)/u, "").trim()
        : replyText,
    inFull: [...(subject === undefined ? [] : [subject]), ...namedInFull(quotedQuestion)],
  };
};

export const refusalNames = (said: SaidAbout, url: string): boolean => {
  const target = subjectOf(url);
  if (target === undefined) return true;
  const { question, labels, details, typed, inFull } = cardOf(said);
  const holdsOthers =
    typed === "" && labels.length > 0 && labels.every((label) => HOLDS_IT.test(label));
  return (
    said.subject === target ||
    [typed, ...details, ...labels].some((text) => mentions(text, target)) ||
    (!holdsOthers && (inFull.includes(target) || mentions(question, target)))
  );
};

export const refusalIsAbout = (said: SaidAbout, url: string): boolean => {
  const target = subjectOf(url);
  if (target === undefined) return false;
  const { question, labels, typed, inFull } = cardOf(said);
  const holds = [...labels, ...typed.split(CLAUSES)].filter((text) => HOLDS_IT.test(text));
  return holds.length > 0
    ? holds.some((text) => mentions(text, target))
    : !namesAny(typed) && (inFull.includes(target) || mentions(question, target));
};

const asksToMerge = (
  question: string,
  subject: string | undefined,
  target: string,
  isClear: boolean,
): boolean => {
  const isIn = (pattern: RegExp) =>
    [...question.matchAll(pattern)].some(
      ([, references]) =>
        namedInFull(references!).includes(target) ||
        (isClear && bareNumbers(references!).includes(numberOf(target))),
    );
  const isOnlyMentioned = [...question.matchAll(ONLY_MENTIONS)].some(([, references]) =>
    mentions(references!, target),
  );
  if (isOnlyMentioned) return false;
  return subject === target || isIn(ASKS_TO_MERGE);
};

export const yesNames = (said: SaidAbout, url: string): boolean => {
  const target = subjectOf(url);
  if (target === undefined) return false;
  const { question, labels, typed, inFull } = cardOf(said);
  const sameNumber = new Set(inFull.filter((other) => numberOf(other) === numberOf(target)));
  const isClear =
    sameNumber.size === 0
      ? inFull.length > 0 && inFull.every((other) => repositoryOf(other) === repositoryOf(target))
      : sameNumber.size === 1 && sameNumber.has(target);
  const selects = (text: string) => {
    const clauses = text.split(CLAUSES).filter((clause) => mentions(clause, target));
    return (
      clauses.length > 0 &&
      clauses.every(
        (clause) =>
          MERGES_IT.test(clause) &&
          (namedInFull(clause).includes(target) ||
            (isClear && bareNumbers(clause).includes(numberOf(target)))),
      )
    );
  };
  const picks = labels.filter(namesAny);
  const isPicked =
    picks.length > 0 ? picks.some(selects) : asksToMerge(question, said.subject, target, isClear);
  if (!namesAny(typed)) return isPicked && [question, ...labels].some(speaksOfMerging);
  return (labels.length === 0 || isPicked) && !ownerMessageWithholdsMerge(typed) && selects(typed);
};

export const holdsByName = (said: SaidAbout, url: string): boolean => {
  const target = subjectOf(url);
  const { labels, details, typed } = cardOf(said);
  return (
    target !== undefined &&
    [...labels, ...details, typed]
      .flatMap((text) => text.split(CLAUSES))
      .some((clause) => HOLDS_IT.test(clause) && mentions(clause, target))
  );
};

export const leavesInDoubt = (said: SaidAbout, url: string): boolean => {
  const target = subjectOf(url);
  const { labels, typed } = cardOf(said);
  return (
    target !== undefined &&
    [...labels, typed]
      .flatMap((text) => text.split(CLAUSES))
      .some((clause) => mentions(clause, target) && !MERGES_IT.test(clause))
  );
};

export const isForAnother = (said: SaidAbout, urls: ReadonlyArray<string>): boolean => {
  const { question, labels, typed, inFull } = cardOf(said);
  return (
    (inFull.length > 0 || [question, ...labels, typed].some(namesAny)) &&
    !urls.some((url) => yesNames(said, url))
  );
};

export const isNoToSomethingElse = (said: SaidAbout, urls: ReadonlyArray<string>): boolean => {
  if (urls.some((url) => refusalNames(said, url))) return false;
  const no = isNoWithoutMergeWords(said.text);
  return no === "nowhere" || (no === "in the card" && said.subject !== undefined);
};
