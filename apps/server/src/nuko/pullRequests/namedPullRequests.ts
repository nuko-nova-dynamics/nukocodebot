import { ownerMessageWithholdsMerge, splitCardAnswer } from "../constitution/lineage.ts";

const PULL_REQUEST_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/iu;
const ANY_PULL_REQUEST = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|#\d+|\bPR\s*\d+/iu;
const NAMED_REPOSITORY =
  /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+|(?<![\w./-])([\w.-]+\/[\w.-]+)#\d+/giu;
const SAYS_YES = /\b(?:yes|ok(?:ay)?|merge|ship|publish|go\s+ahead|do\s+it)\b/iu;

const partsOf = (url: string) => {
  const [, repository, number] = PULL_REQUEST_URL.exec(url) ?? [];
  return repository === undefined || number === undefined
    ? undefined
    : { repository: repository.toLowerCase(), number };
};

const names = (text: string, url: string, countsBareNumber: boolean): boolean => {
  const pullRequest = partsOf(url);
  if (pullRequest === undefined) return false;
  const name = pullRequest.repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const bare = countsBareNumber ? "|(?<![\\w./-])#|\\bPR\\s*#?" : "";
  return new RegExp(
    `(?:github\\.com/${name}/pull/|(?<![\\w./-])${name}#${bare})${pullRequest.number}(?!\\d)`,
    "iu",
  ).test(text);
};

const isOnlyRepositoryIn = (text: string, url: string): boolean =>
  [...text.matchAll(NAMED_REPOSITORY)].every(
    ([, linked, written]) => (linked ?? written)?.toLowerCase() === partsOf(url)?.repository,
  );

export const refusalNames = (text: string, url: string): boolean => {
  const { isCardAnswer, quotedQuestion, pickedOptions, replyText } = splitCardAnswer(text.trim());
  const picked = pickedOptions.join("\n");
  return (
    names(replyText, url, true) ||
    (isCardAnswer && names(ANY_PULL_REQUEST.test(picked) ? picked : quotedQuestion, url, true))
  );
};

export const cardAnswerNames = (text: string, url: string): boolean => {
  const { quotedQuestion, pickedOptions, replyText } = splitCardAnswer(text.trim());
  const picked = pickedOptions.join("\n");
  const countsBareNumber = isOnlyRepositoryIn(text, url);
  if (ANY_PULL_REQUEST.test(picked)) return names(picked, url, countsBareNumber);
  if (pickedOptions.length > 0 || !ANY_PULL_REQUEST.test(replyText))
    return names(quotedQuestion, url, countsBareNumber);
  return (
    SAYS_YES.test(replyText) &&
    !ownerMessageWithholdsMerge(replyText) &&
    names(replyText, url, countsBareNumber)
  );
};
