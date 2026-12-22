import {
  nukoAnswerReading,
  nukoChatTellsAnswer,
} from "@t3tools/client-runtime/nuko/answer-reading";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { nukoDraftChangeWords, nukoQuestionAnswerQuestionId } from "@t3tools/shared/nuko/chatCards";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { InlineButton } from "~/components/ui/button";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { useEnvironmentQuery } from "~/state/query";

import { NukoDraftCard, NukoMailOutcome } from "./NukoDraftCard";
import { botChatEnvironment } from "./state";
import { useAnswersInChat } from "./useAnswersInChat";

interface AnswerRow {
  readonly message: { readonly id: string; readonly text: string };
}

export function NukoAnsweredQuestion<Row extends AnswerRow>(props: {
  readonly row: Row;
  readonly chat: ScopedThreadRef | null | undefined;
  readonly children: (row: Row) => ReactNode;
}) {
  const conversations = useNukoConversations();
  const { row } = props;
  const questionId = nukoQuestionAnswerQuestionId(row.message.id);
  const words = conversations ? nukoDraftChangeWords(row.message) : null;
  if (words !== null) return props.children({ ...row, message: { ...row.message, text: words } });
  return conversations && questionId !== null && props.chat != null ? (
    <Answered {...props} chat={props.chat} questionId={questionId} />
  ) : (
    props.children(props.row)
  );
}

function Answered<Row extends AnswerRow>(props: {
  readonly row: Row;
  readonly chat: ScopedThreadRef;
  readonly questionId: string;
  readonly children: (row: Row) => ReactNode;
}) {
  const gt = useGT();
  const { row, chat } = props;
  const [reading, setReading] = useState(false);
  const answersInChat = useAnswersInChat(chat);
  const input = { threadId: chat.threadId };
  const listed = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId: chat.environmentId, input }),
  ).data?.questions;
  const recent = listed?.find((entry) => entry.questionId === props.questionId);
  const older = useEnvironmentQuery(
    listed !== undefined && recent === undefined
      ? botChatEnvironment.questionState({
          environmentId: chat.environmentId,
          input: { ...input, questionId: props.questionId },
        })
      : null,
  ).data;
  const question = recent ?? older ?? undefined;
  const answer = nukoAnswerReading(question);
  if (question === undefined || answer === null) return props.children(row);
  if (!nukoChatTellsAnswer(question, answersInChat)) return null;
  const text =
    answer.kind === "text"
      ? answer.text
      : answer.kind === "send"
        ? gt({ context: "the owner's reply to a Bot's draft" })`Send it`
        : gt({ context: "the owner's reply to a Bot's draft" })`Discard it`;
  return (
    <>
      <div className="mb-3 flex flex-col items-start gap-2">
        <p
          data-nuko-asked=""
          className="mx-1 w-fit max-w-[85%] rounded-2xl border bg-card px-3.5 py-2.5 text-sm leading-6 text-card-foreground"
        >
          {question.question}
        </p>
        {question.draft === undefined ? null : (
          <div className="mx-2 w-full max-w-xl text-sm">
            <NukoMailOutcome question={question} />
            <InlineButton tone="muted" aria-expanded={reading} onClick={() => setReading(!reading)}>
              {reading ? (
                <T context="hide a Bot's draft that the owner sent or discarded">Hide it</T>
              ) : question.mail?.state === "sent" ? (
                <T context="show the email or message that the owner approved">
                  Show what was sent
                </T>
              ) : (
                <T context="show the draft that the owner discarded">Show the draft</T>
              )}
            </InlineButton>
            {reading ? (
              <div className="pt-2">
                <NukoDraftCard
                  environmentId={chat.environmentId}
                  botThreadId={chat.threadId}
                  questionId={props.questionId}
                  question={question.question}
                  draft={question.draft}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>
      {props.children({ ...row, message: { ...row.message, text } })}
    </>
  );
}
