import { splitCardAnswer } from "../constitution/lineage.ts";

const PULL_REQUEST_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/iu;
const ANY_PULL_REQUEST = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|#\d+|\bPR\s*\d+/iu;

export const namesPullRequest = (text: string, url: string): boolean => {
  const [, repository, number] = PULL_REQUEST_URL.exec(url) ?? [];
  if (repository === undefined || number === undefined) return false;
  const name = repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?:github\\.com/${name}/pull/|(?<![\\w./-])(?:${name})?#|\\bPR\\s*)${number}(?!\\d)`,
    "iu",
  ).test(text);
};

export const cardAnswerNames = (text: string, url: string): boolean => {
  const { quotedQuestion, pickedOptions, replyText } = splitCardAnswer(text.trim());
  const answer = [...pickedOptions, replyText].join("\n");
  return namesPullRequest(ANY_PULL_REQUEST.test(answer) ? answer : quotedQuestion, url);
};
