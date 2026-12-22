import { nukoAnswerReading } from "@t3tools/client-runtime/nuko/answer-reading";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { nukoQuestionAnswerQuestionId } from "@t3tools/shared/nuko/chatCards";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { useEnvironmentQuery } from "~/state/query";

import { botChatEnvironment } from "./state";

interface AnswerRow {
  readonly message: { readonly id: string; readonly text: string };
}

export function NukoAnsweredQuestion<Row extends AnswerRow>(props: {
  readonly row: Row;
  readonly chat: ScopedThreadRef | null | undefined;
  readonly children: (row: Row) => ReactNode;
}) {
  const conversations = useNukoConversations();
  const questionId = nukoQuestionAnswerQuestionId(props.row.message.id);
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
  const question = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: chat.environmentId,
      input: { threadId: chat.threadId },
    }),
  ).data?.questions?.find((entry) => entry.questionId === props.questionId);
  const reading = nukoAnswerReading(question);
  if (question === undefined || reading === null) return props.children(row);
  const text =
    reading.kind === "text"
      ? reading.text
      : reading.kind === "send"
        ? gt({ context: "the owner's reply to a Bot's draft" })`Send it`
        : gt({ context: "the owner's reply to a Bot's draft" })`Discard it`;
  return (
    <>
      <p
        data-nuko-asked=""
        className="mx-1 mb-3 w-fit max-w-[85%] rounded-2xl border bg-card px-3.5 py-2.5 text-sm leading-6 text-card-foreground"
      >
        {question.question}
      </p>
      {props.children({ ...row, message: { ...row.message, text } })}
    </>
  );
}
