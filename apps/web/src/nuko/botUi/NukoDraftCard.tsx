import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { clearNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import type {
  EnvironmentId,
  NukoBotDraft,
  NukoBotQuestionAnswer,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MailIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { isElectron } from "~/env";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  NUKO_DRAFT_DISCARD_ANSWER,
  nukoDraftCardView,
  nukoDraftEditOf,
  nukoDraftSendAnswer,
  nukoDraftSendBlock,
  type NukoDraftCardView,
  type NukoDraftEdit,
} from "@t3tools/shared/nuko/draftCard";
import { botChatEnvironment } from "./state";

const CLIENT = isElectron ? "desktop" : "web";

function DeliveryLine(props: {
  view: Extract<NukoDraftCardView, { delivery: unknown }>;
  canOperate: boolean;
  busy: boolean;
  onSendAgain: () => void;
}) {
  const { view } = props;
  const waiting = view.delivery === "waiting";
  // One sentence each, so every state translates whole. Approved, not Sent: the Bot sends it, and
  // the mail service may still refuse it.
  const done =
    view.status === "sent" ? (
      view.edited ? (
        waiting ? (
          <T context="a Bot's draft card: Julio edited the draft and pressed Send; the Bot has not read it yet">
            Approved with your edits. Waiting for the Bot.
          </T>
        ) : (
          <T context="a Bot's email or message draft card: Julio edited the draft and pressed Send">
            Approved with your edits
          </T>
        )
      ) : waiting ? (
        <T context="a Bot's draft card: Julio pressed Send; the Bot has not read it yet">
          Approved. Waiting for the Bot.
        </T>
      ) : (
        <T context="a Bot's email or message draft card: Julio pressed Send">Approved</T>
      )
    ) : view.status === "discarded" ? (
      waiting ? (
        <T context="a Bot's draft card: Julio pressed Discard; the Bot has not read it yet">
          Discarded. Waiting for the Bot.
        </T>
      ) : (
        <T context="a Bot's email or message draft card: Julio pressed Discard">Discarded</T>
      )
    ) : waiting ? (
      <T context="a Bot's draft card Julio answered in his own words; the Bot has not read it yet">
        Answered. Waiting for the Bot.
      </T>
    ) : (
      <T context="a Bot's email or message draft card that Julio answered in his own words">
        Answered
      </T>
    );
  return (
    <div className="flex min-h-6 items-center gap-2 px-1 text-2xs text-muted-foreground">
      {view.delivery === "failed" ? (
        <>
          <span className="text-warning-foreground">
            <T context="a Bot's draft card: Julio's Send or Discard did not reach the Bot">
              Your answer did not reach the Bot.
            </T>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={!props.canOperate || props.busy}
            onClick={props.onSendAgain}
          >
            <T context="button on a Bot's draft card: send Julio's same answer to the Bot again">
              Send again
            </T>
          </Button>
        </>
      ) : (
        <span>{done}</span>
      )}
    </div>
  );
}

/**
 * An email or message a Bot asks to send, in its chat: the recipient, the subject and the body,
 * which Julio can edit, with Send and Discard. Send is his approval and answers the Bot's card
 * with the text as he left it. Once answered, here or on another device, it shows the final text.
 */
export function NukoDraftCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  question: string;
  draft: NukoBotDraft;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
    m,
  ).data;
  const listed = state?.questions?.find((q) => q.questionId === props.questionId);
  // The live state lists the newest answered cards only; an older one reads its own.
  const older = useEnvironmentQuery(
    state?.questions !== undefined && listed === undefined
      ? botChatEnvironment.questionState({
          environmentId: props.environmentId,
          input: { threadId: props.botThreadId, questionId: props.questionId },
        })
      : null,
    m,
  ).data;
  const question = listed ?? older ?? undefined;
  // The stored draft wins over the one in the chat's tool result.
  const draft = question?.draft ?? props.draft;
  const view = nukoDraftCardView(question, draft);
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "draft answer" });
  const retry = useAtomCommand(botChatEnvironment.retryAnswer, { label: "draft answer retry" });
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  const [edit, setEdit] = useState<NukoDraftEdit>(() => nukoDraftEditOf(draft));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = view.status === "open";
  const block = nukoDraftSendBlock(draft, edit);

  const reply = (picked: NukoBotQuestionAnswer) => {
    setBusy(true);
    setError(null);
    void answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        answer: picked,
        client: CLIENT,
      },
    })
      .then((result) => {
        if (result._tag === "Success" && result.value.accepted) {
          clearNukoAnswerChoice(
            scopedThreadKey(scopeThreadRef(props.environmentId, props.botThreadId)),
            props.questionId,
          );
        } else if (result._tag !== "Success") {
          setError(
            gt({
              context: "a Bot's draft card: Send or Discard failed",
            })`That did not go through. Try again.`,
          );
        }
      })
      .finally(() => setBusy(false));
  };
  const sendAgain = () => {
    setBusy(true);
    void retry({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    }).finally(() => setBusy(false));
  };

  const shown = view.status === "sent" ? view.draft : draft;
  const email = draft.kind === "email";
  const Icon = email ? MailIcon : MessageSquareIcon;
  const fieldsDisabled = !open || !canOperate || busy;
  const struck = view.status === "discarded" || view.status === "closed";
  return (
    <div
      role="group"
      aria-label={
        email
          ? gt({
              context: "a Bot's email draft card",
            })`Email draft: ${{ question: props.question }}`
          : gt({
              context: "a Bot's message draft card",
            })`Message draft: ${{ question: props.question }}`
      }
      data-nuko-question-card={props.questionId}
      data-nuko-draft-card={view.status}
      className="flex w-full max-w-xl min-w-0 flex-col gap-2 rounded-2xl border border-border/70 bg-card px-3 pt-3 pb-2 shadow-xs/5"
    >
      <div className="flex items-start gap-2">
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 text-sm font-semibold whitespace-pre-line text-foreground">
          {props.question}
        </p>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-xs text-muted-foreground">
          <T context="label on a Bot's email or message draft card: who gets it">To</T>
        </dt>
        <dd className="min-w-0 text-foreground wrap-anywhere">{shown.to}</dd>
        {shown.subject === undefined ? null : (
          <>
            <dt className="text-xs text-muted-foreground">
              <T context="label on a Bot's email draft card: the email's subject line">Subject</T>
            </dt>
            <dd className="min-w-0">
              {open ? (
                <Input
                  size="sm"
                  aria-label={gt({ context: "a Bot's email draft card: subject field" })`Subject`}
                  value={edit.subject ?? ""}
                  disabled={fieldsDisabled}
                  onChange={(event) => setEdit({ ...edit, subject: event.target.value })}
                />
              ) : (
                <span className={struck ? "text-muted-foreground" : "text-foreground"}>
                  {shown.subject}
                </span>
              )}
            </dd>
          </>
        )}
      </dl>
      {open ? (
        <Textarea
          size="sm"
          aria-label={
            email
              ? gt({ context: "a Bot's email draft card: body field" })`Email body`
              : gt({ context: "a Bot's message draft card: body field" })`Message`
          }
          value={edit.body}
          disabled={fieldsDisabled}
          aria-invalid={block === "too-long" ? true : undefined}
          onChange={(event) => setEdit({ ...edit, body: event.target.value })}
        />
      ) : (
        <p
          className={
            struck
              ? "rounded-lg bg-muted/40 px-2.5 py-1.5 text-sm whitespace-pre-wrap text-muted-foreground"
              : "rounded-lg bg-muted/40 px-2.5 py-1.5 text-sm whitespace-pre-wrap text-foreground"
          }
        >
          {shown.body}
        </p>
      )}
      {open ? (
        <div className="flex items-center justify-end gap-2 pt-0.5">
          {error === null ? (
            block === "too-long" ? (
              <span className="me-auto text-2xs text-warning-foreground">
                <T context="a Bot's draft card: the edited text is over the length limit">
                  Too long to send.
                </T>
              </span>
            ) : null
          ) : (
            <span className="me-auto text-2xs text-warning-foreground">{error}</span>
          )}
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!canOperate || busy}
            onClick={() => reply(NUKO_DRAFT_DISCARD_ANSWER)}
          >
            <T context="button on a Bot's email or message draft card: do not send it">Discard</T>
          </Button>
          <Button
            size="xs"
            disabled={!canOperate || busy || block !== null}
            onClick={() => reply(nukoDraftSendAnswer(draft, edit))}
          >
            <T context="button on a Bot's email or message draft card: approve and send it as shown">
              Send
            </T>
          </Button>
        </div>
      ) : view.status === "closed" ? (
        <div className="flex min-h-6 items-center px-1 text-2xs text-muted-foreground">
          {view.by === "bot" ? (
            view.reason !== null ? (
              gt({
                context: "a Bot's draft card that the Bot closed with a reason",
              })`Resolved: ${{ reason: view.reason }}`
            ) : (
              <T context="a Bot's draft card that the Bot closed">Resolved</T>
            )
          ) : (
            <T context="a Bot's draft card that Julio dismissed">Dismissed</T>
          )}
        </div>
      ) : view.status === "unknown" ? null : (
        <>
          {view.status === "answered" && view.text !== "" ? (
            <p className="px-1 text-sm whitespace-pre-line text-foreground">{view.text}</p>
          ) : null}
          <DeliveryLine view={view} canOperate={canOperate} busy={busy} onSendAgain={sendAgain} />
        </>
      )}
    </div>
  );
}
