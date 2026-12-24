import type { NukoBotQuestionAnswer, NukoBotQuestionOption } from "@t3tools/contracts";

import { nukoClip } from "./clip.ts";

const PULL_REQUEST =
  /(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z0-9-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w/.-])([a-z0-9-]+\/[\w.-]+)#(\d+)/giu;
const NUMBER_WITHOUT_REPOSITORY =
  /^(?:(?:(?:.*[\s_-])?(?:pr|pull[\s_-]?request)[\s_:#-]*|#)(\d+)(?!\d)|(\d{1,6})$)/iu;
const MESSAGE_ID = /^thr_|^whatsapp:|whatsapp[\s_-]\d{4}-\d\d-\d\d|@|^[0-9a-f]{16,}$/iu;
const GITHUB_KEY = /^subject:github\.com\/[^#]+#\d+$/u;

const pullRequestsIn = (texts: ReadonlyArray<string>) =>
  new Set(
    texts.flatMap((text) =>
      [...text.matchAll(PULL_REQUEST)].map(
        ([, urlRepository, urlNumber, repository, number]) =>
          `subject:github.com/${(urlRepository ?? repository)!.toLowerCase()}#${urlNumber ?? number}`,
      ),
    ),
  );

export type CardSubject =
  | { readonly key: string | undefined }
  | { readonly numberWithoutRepository: string };

export const nukoCardSubject = (card: {
  readonly key: string | undefined;
  readonly subject: string | undefined;
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
}): CardSubject => {
  const subject = card.subject?.trim() ?? "";
  if (card.key !== undefined && (GITHUB_KEY.test(card.key) || MESSAGE_ID.test(subject)))
    return { key: card.key };
  const [pullRequest, another] = pullRequestsIn([
    subject,
    card.question,
    ...card.options.flatMap(({ label, detail }) => [label, detail ?? ""]),
  ]);
  if (another !== undefined) return { key: card.key };
  if (pullRequest !== undefined) return { key: pullRequest };
  const found = NUMBER_WITHOUT_REPOSITORY.exec(subject);
  const number = found?.[1] ?? found?.[2];
  return number === undefined ? { key: card.key } : { numberWithoutRepository: number };
};

const answerOf = (
  options: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer | null | undefined,
) => {
  if (answer === null || answer === undefined) return "";
  const picked = "option" in answer ? [answer.option] : "options" in answer ? answer.options : [];
  const typed = "text" in answer ? (answer.text ?? "") : "";
  return [...picked.map((index) => options[index]?.label ?? ""), typed]
    .filter((part) => part !== "")
    .join("; ");
};

export const nukoEarlierCardText = (card: {
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly answer?: NukoBotQuestionAnswer | null | undefined;
}) => {
  const question = JSON.stringify(nukoClip(card.question, 300));
  const said =
    card.answer == null
      ? `That card asks ${question}.`
      : `That card asked ${question} and the answer was ${JSON.stringify(nukoClip(answerOf(card.options, card.answer), 300))}.`;
  return ` ${said} If yours is a different question, call t3_bot_ask again with the same words and overrideAlreadyHandled: true.`;
};
