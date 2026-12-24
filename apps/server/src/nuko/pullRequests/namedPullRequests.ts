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
const REFERENCE = String.raw`(?:(?:https?://)?(?:www\.)?github\.com/\S+?/pull/\d+\S*|(?:[\w.-]+/[\w.-]+)?(?:\s*PR\s*)?#?\d+)`;
const HOLDS_IT = new RegExp(
  String.raw`^\s*(?:please\s+)?(?:hold|pause|park|skip|don't\s+merge|do\s+not\s+merge)\s+(?:off\s+on\s+)?(?:PR\s*)?${REFERENCE}(?:\s*(?:,|and)\s*${REFERENCE})*(?:\s+(?:yet|for\s+now|today))?\s*$`,
  "iu",
);
const CLAUSES = /[.!?;,\n]+(?=\s|$)|\s(?:and|but|then)\s/iu;
const LEAVES_OUT =
  /\b(?:except|excluding|but\s+not|all\s+but|everything\s+but|without|instead\s+of|other\s+than|not|menos|excepto|salvo)\b/iu;
const SENTENCES = /[.!?\n]+(?=\s|$)/u;
const MERGES = /\b(?:merge|ship|publish|release|deploy)\b/iu;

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
  const holdsOthers = labels.length > 0 && labels.every((label) => HOLDS_IT.test(label));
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

export const yesNames = (said: SaidAbout, url: string): boolean => {
  const target = subjectOf(url);
  if (target === undefined) return false;
  const { question, labels, typed, inFull } = cardOf(said);
  const isLeftOut = [...question.split(SENTENCES), ...labels, ...typed.split(SENTENCES)].some(
    (text) => LEAVES_OUT.test(text) && mentions(text, target),
  );
  if (isLeftOut || ![question, ...labels, typed].some(speaksOfMerging)) return false;
  const sameNumber = new Set(inFull.filter((other) => numberOf(other) === numberOf(target)));
  const isClear = sameNumber.size === 1 && sameNumber.has(target);
  const selects = (text: string) =>
    namedInFull(text).includes(target) || (isClear && bareNumbers(text).includes(numberOf(target)));
  const picks = labels.filter(namesAny);
  const isPicked = picks.length > 0 ? picks.some(selects) : inFull.includes(target);
  if (!namesAny(typed)) return isPicked;
  return (
    (labels.length === 0 || isPicked) &&
    !ownerMessageWithholdsMerge(typed) &&
    typed.split(CLAUSES).some((clause) => MERGES.test(clause) && selects(clause))
  );
};

export const isNoToSomethingElse = (said: SaidAbout, urls: ReadonlyArray<string>): boolean => {
  if (urls.some((url) => refusalNames(said, url))) return false;
  const no = isNoWithoutMergeWords(said.text);
  return no === "nowhere" || (no === "in the card" && said.subject !== undefined);
};
