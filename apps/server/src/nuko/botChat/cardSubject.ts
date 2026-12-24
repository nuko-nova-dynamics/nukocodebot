import type { NukoBotQuestionAnswer, NukoBotQuestionOption } from "@t3tools/contracts";

import { nukoClip } from "./clip.ts";

const PULL_REQUEST =
  /(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z0-9-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w/.-])([a-z0-9-]+\/[\w.-]+)#(\d+)/giu;
const NUMBER_WITHOUT_REPOSITORY =
  /^(?:(?:.*[\s_-])?(?:pr|pull[\s_-]?request)[\s_#-]*|#)(\d+)(?!\d)/iu;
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
  if (card.key !== undefined && GITHUB_KEY.test(card.key)) return { key: card.key };
  const [pullRequest, another] = pullRequestsIn([
    card.subject ?? "",
    card.question,
    ...card.options.flatMap(({ label, detail }) => [label, detail ?? ""]),
  ]);
  if (pullRequest !== undefined && another === undefined) return { key: pullRequest };
  const number = NUMBER_WITHOUT_REPOSITORY.exec(card.subject?.trim() ?? "")?.[1];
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

export const nukoEarlierAnswerText = (card: {
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly answer?: NukoBotQuestionAnswer | null | undefined;
}) =>
  ` That card asked ${JSON.stringify(nukoClip(card.question, 300))} and the answer was ${JSON.stringify(nukoClip(answerOf(card.options, card.answer), 300))}. If yours is a different question, call t3_bot_ask again with overrideAlreadyHandled: true.`;
