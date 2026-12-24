import { nukoSubjectKey, nukoSubjectOfKey } from "../botChat/askSource.ts";
import {
  isNoWithoutMergeWords,
  isPlainNo,
  ownerMessageWithholdsMerge,
  splitCardAnswer,
} from "../constitution/lineage.ts";

export interface SaidAbout {
  readonly text: string;
  readonly subject?: string | undefined;
}

const PULL_REQUEST_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/iu;
const ANY_PULL_REQUEST = /\/pull\/\d+|#\d+|\bPR\s*\d+/iu;
const CLAUSES = /[.!?;,\n]+(?=\s|$)|\s(?:and|but|then)\s/iu;
const MERGES = /\b(?:merge|ship|publish|release|deploy)\b/iu;
const WAITS = /\b(?:don't|dont|do\s+not|not|never|hold|wait|stop|keep)\b/iu;

const subjectOf = (url: string) => {
  const key = nukoSubjectKey(url);
  return key === null ? undefined : nukoSubjectOfKey(key);
};

const refersTo = (text: string, url: string, form: "in full" | "by number"): boolean => {
  const [, repository, number] = PULL_REQUEST_URL.exec(url) ?? [];
  if (repository === undefined || number === undefined) return false;
  const name = repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const start =
    form === "in full"
      ? `github\\.com/${name}/pull/|(?<![\\w./-])${name}(?:#|\\s+PR\\s*#?)`
      : `/pull/|#|\\bPR\\s*#?`;
  return new RegExp(`(?:${start})${number}(?!\\d)`, "iu").test(text);
};

const cardOf = ({ text, subject }: SaidAbout) => {
  const { isCardAnswer, quotedQuestion, choices, replyText } = splitCardAnswer(text.trim());
  const isAbout = (url: string, form: "in full" | "by number") =>
    (subject !== undefined && subject === subjectOf(url)) || refersTo(quotedQuestion, url, form);
  return {
    isCardAnswer,
    isAbout,
    labels: choices.map(({ label }) => label),
    details: choices.flatMap(({ details }) => details).join("\n"),
    replyText,
  };
};

export const refusalNames = (said: SaidAbout, url: string): boolean => {
  const { isAbout, labels, details, replyText } = cardOf(said);
  const picksOther = labels.some((label) => ANY_PULL_REQUEST.test(label) && !isPlainNo(label));
  return (
    (said.subject !== undefined && said.subject === subjectOf(url)) ||
    [replyText, details, ...labels].some((text) => refersTo(text, url, "by number")) ||
    (!picksOther && isAbout(url, "by number"))
  );
};

export const refusalIsAbout = (said: SaidAbout, url: string): boolean => {
  const { isCardAnswer, isAbout, labels, replyText } = cardOf(said);
  const picks = labels.filter((label) => ANY_PULL_REQUEST.test(label) && !isPlainNo(label));
  if (picks.length > 0) return picks.some((label) => refersTo(label, url, "by number"));
  if (labels.length > 0) return isAbout(url, "by number");
  return (
    replyText
      .split(CLAUSES)
      .some((clause) => WAITS.test(clause) && refersTo(clause, url, "by number")) ||
    (isCardAnswer && !ANY_PULL_REQUEST.test(replyText) && isAbout(url, "by number"))
  );
};

export const yesNames = (said: SaidAbout, url: string): boolean => {
  const { isAbout, labels, replyText } = cardOf(said);
  const allows = (text: string) =>
    refersTo(text, url, "in full") || (refersTo(text, url, "by number") && isAbout(url, "in full"));
  const picks = labels.filter((label) => ANY_PULL_REQUEST.test(label));
  if (picks.length > 0) return picks.some(allows);
  if (labels.length > 0 || !ANY_PULL_REQUEST.test(replyText)) return isAbout(url, "in full");
  return (
    !ownerMessageWithholdsMerge(replyText) &&
    replyText.split(CLAUSES).some((clause) => MERGES.test(clause) && allows(clause))
  );
};

export const isNoToSomethingElse = (said: SaidAbout, urls: ReadonlyArray<string>): boolean => {
  if (urls.some((url) => refusalNames(said, url))) return false;
  const no = isNoWithoutMergeWords(said.text);
  return no === "nowhere" || (no === "in the card" && said.subject !== undefined);
};
