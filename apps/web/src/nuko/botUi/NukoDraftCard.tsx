import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { clearNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import type {
  EnvironmentId,
  NukoBotDraft,
  NukoBotDraftMail,
  NukoBotQuestionAnswer,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { MailIcon, MessageSquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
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
  type NukoDraftMailEdit,
} from "@t3tools/shared/nuko/draftCard";
import { uploadDraftFile } from "./draftFileUpload";
import {
  DraftContextLine,
  DraftFileTray,
  DraftFromField,
  DraftRecipientField,
  DraftRow,
  nukoDraftOversized,
  type NukoDraftCardFile,
} from "./NukoDraftMailFields";
import { NukoDecisionCard, NukoDecisionEvidence, NukoDecisionResolved } from "./NukoDecisionCard";
import { botChatEnvironment } from "./state";

const CLIENT = isElectron ? "desktop" : "web";

/** Where an email the server sends stands in Behest, one sentence per state. */
function MailLine(props: {
  mail: NonNullable<Extract<NukoDraftCardView, { status: "sent" }>["mail"]>;
  from: string;
  edited: boolean;
}) {
  const gt = useGT();
  const { mail } = props;
  const reason = mail.reason ?? "";
  switch (mail.state) {
    case "sending":
      return (
        <T context="a Bot's email draft card: Julio pressed Send; Nuko is sending it through Behest">
          Sending
        </T>
      );
    case "sent":
      return props.edited ? (
        <T context="a Bot's email draft card: the email went out with Julio's edits, from this address">
          Sent with your edits from <Var>{props.from}</Var>
        </T>
      ) : (
        <T context="a Bot's email draft card: the email went out from this address">
          Sent from <Var>{props.from}</Var>
        </T>
      );
    case "held":
      return (
        <T context="a Bot's email draft card: Behest holds the email until it is approved there">
          Waiting for approval in Behest
        </T>
      );
    case "failed":
      return reason === "" ? (
        <T context="a Bot's email draft card: the email did not go out">Not sent</T>
      ) : (
        gt({ context: "a Bot's email draft card: the email did not go out, and why" })`Not sent: ${{
          reason,
        }}`
      );
    case "unsure":
      return (
        <T context="a Bot's email draft card: Behest did not confirm the send, so it may have gone">
          Behest did not confirm it. Check your Sent folder before sending it again.
        </T>
      );
  }
}

/** One sentence for a decided draft, so every state translates whole. */
function DecidedText(props: { view: Extract<NukoDraftCardView, { delivery: unknown }> }) {
  const { view } = props;
  const waiting = view.delivery === "waiting";
  // Approved, not Sent: the Bot sends it, and the mail service may still refuse it.
  return view.status === "sent" ? (
    view.mail !== null ? (
      <MailLine mail={view.mail} from={view.draft.mail?.from.address ?? ""} edited={view.edited} />
    ) : view.edited ? (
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
}

/** The draft as it reads: its subject and body, set apart from the card's own text. */
function DraftText(props: { subject: string | undefined; body: string; struck?: boolean }) {
  return (
    <NukoDecisionEvidence className={props.struck ? "text-(--nk-ink-2)" : undefined}>
      {props.subject === undefined ? null : <p className="mb-1 font-medium">{props.subject}</p>}
      <p className="whitespace-pre-wrap">{props.body}</p>
    </NukoDecisionEvidence>
  );
}

/** The mail fields as sent: who it went from and to, and its files. */
function SentMailRows(props: { mail: NukoBotDraftMail; struck: boolean }) {
  const gt = useGT();
  const rows: Array<[string, ReadonlyArray<string>]> = [
    [gt({ context: "label on a Bot's email draft card: who gets it" })`To`, props.mail.to],
    [
      gt({ context: "label on a Bot's email draft card: copied recipients" })`Cc`,
      props.mail.cc ?? [],
    ],
    [
      gt({ context: "label on a Bot's email draft card: blind-copied recipients" })`Bcc`,
      props.mail.bcc ?? [],
    ],
  ];
  return (
    <>
      {rows.map(([label, addresses]) =>
        addresses.length === 0 ? null : (
          <DraftRow key={label} label={label}>
            <span
              className={cn(
                "block py-1 text-sm",
                props.struck ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {addresses.join(", ")}
            </span>
          </DraftRow>
        ),
      )}
    </>
  );
}

const botFiles = (draft: NukoBotDraft): NukoDraftCardFile[] =>
  (draft.mail?.attachments ?? []).map((attachment, index) => ({
    key: `bot-${index}`,
    status: "ready",
    attachment,
  }));

/**
 * An email or message a Bot asks to send, for Julio to edit, with Send and Discard. An email Nuko
 * sends through Behest also has its mailbox, recipients and files, editable, and the mail it
 * answers. Send answers the card with the draft as he left it; once answered, it shows that.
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
  const [files, setFiles] = useState<NukoDraftCardFile[]>(() => botFiles(draft));
  const [copies, setCopies] = useState(
    () => (draft.mail?.cc?.length ?? 0) > 0 || (draft.mail?.bcc?.length ?? 0) > 0,
  );
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const previews = useRef<string[]>([]);
  const added = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees the image previews' object URLs on unmount
  useEffect(() => () => previews.current.forEach((url) => URL.revokeObjectURL(url)), []);
  const open = view.status === "open";
  const mail: NukoDraftMailEdit | undefined =
    edit.mail === undefined
      ? undefined
      : {
          ...edit.mail,
          attachments: files.flatMap((file) => (file.status === "ready" ? [file.attachment] : [])),
        };
  const current: NukoDraftEdit = mail === undefined ? edit : { ...edit, mail };
  const block = nukoDraftSendBlock(draft, current);
  const uploading = files.some((file) => file.status === "uploading");
  // A file that did not upload would be left out silently: Send waits until he removes it.
  const failedFile = files.some((file) => file.status === "failed");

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

  const setMail = (change: Partial<NukoDraftMailEdit>) => {
    if (edit.mail !== undefined) setEdit({ ...edit, mail: { ...edit.mail, ...change } });
  };
  const addFiles = (picked: ReadonlyArray<File>) => {
    if (!open || draft.mail === undefined || !canOperate) return;
    const oversized = nukoDraftOversized(picked);
    setError(
      oversized.length === 0
        ? null
        : gt({
            context: "a Bot's email draft card: files over the size an email can carry",
          })`Over 25 MB, not attached: ${{ names: oversized.join(", ") }}`,
    );
    for (const file of picked) {
      if (oversized.includes(file.name)) continue;
      added.current += 1;
      const key = `local-${added.current}`;
      const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      if (previewUrl !== undefined) previews.current.push(previewUrl);
      const shown = previewUrl === undefined ? {} : { previewUrl };
      setFiles((kept) => [
        ...kept,
        { key, status: "uploading", name: file.name, sizeBytes: file.size, ...shown },
      ]);
      void uploadDraftFile(props.environmentId, file)
        .catch(() => null)
        .then((attachmentId) =>
          setFiles((kept) =>
            kept.map((entry) =>
              entry.key !== key
                ? entry
                : attachmentId === null
                  ? { key, status: "failed", name: file.name, sizeBytes: file.size, ...shown }
                  : {
                      key,
                      status: "ready",
                      ...shown,
                      attachment: {
                        name: file.name,
                        ...(file.type === "" ? {} : { mimeType: file.type }),
                        sizeBytes: file.size,
                        file: { type: "nuko", attachmentId },
                      },
                    },
            ),
          ),
        );
    }
  };

  const shown = view.status === "sent" ? view.draft : draft;
  const email = draft.kind === "email";
  const Icon = email ? MailIcon : MessageSquareIcon;
  const fieldsDisabled = !open || !canOperate || busy;
  const struck = view.status === "discarded" || view.status === "closed";
  const editingMail = open && edit.mail !== undefined;
  const context = draft.mail?.context;
  const recipientProps = {
    environmentId: props.environmentId,
    botThreadId: props.botThreadId,
    questionId: props.questionId,
    mailboxId: edit.mail?.from.mailboxId ?? "",
    disabled: fieldsDisabled,
  };
  const labels = {
    to: gt({ context: "label on a Bot's email draft card: who gets it" })`To`,
    cc: gt({ context: "label on a Bot's email draft card: copied recipients" })`Cc`,
    bcc: gt({ context: "label on a Bot's email draft card: blind-copied recipients" })`Bcc`,
  };
  const blockText =
    block === "too-long" ? (
      <T context="a Bot's draft card: the edited text is over the length limit">
        Too long to send.
      </T>
    ) : block === "no-recipient" ? (
      <T context="a Bot's email draft card: Send is off until it has a recipient">
        Add someone to send it to.
      </T>
    ) : block === "bad-address" ? (
      <T context="a Bot's email draft card: a recipient is not a valid email address">
        One recipient is not an email address.
      </T>
    ) : block === "too-many-files" ? (
      <T context="a Bot's email draft card: more files than an email can carry">
        Up to 10 files can go on one email.
      </T>
    ) : failedFile ? (
      <T context="a Bot's email draft card: a file did not upload, and Send is off until it is removed">
        A file did not upload. Remove it to send.
      </T>
    ) : uploading ? (
      <T context="a Bot's email draft card: Send waits for files to finish uploading">
        Uploading files
      </T>
    ) : null;

  const label = email
    ? gt({
        context: "a Bot's email draft card",
      })`Email draft: ${{ question: props.question }}`
    : gt({
        context: "a Bot's message draft card",
      })`Message draft: ${{ question: props.question }}`;
  const recipients = shown.mail === undefined ? shown.to : shown.mail.to.join(", ");
  const recipient = gt({
    context: "a Bot's email or message draft card: who gets it",
  })`To ${{ recipient: recipients }}`;
  // An email's preview lists who gets exactly what Send sends: its current To, Cc and Bcc.
  const previewMail = current.mail;
  const recipientLines =
    previewMail === undefined
      ? []
      : [
          previewMail.to.length === 0
            ? null
            : gt({
                context: "a Bot's email or message draft card: who gets it",
              })`To ${{ recipient: previewMail.to.join(", ") }}`,
          (previewMail.cc ?? []).length === 0
            ? null
            : gt({
                context: "a Bot's email draft card: who is copied",
              })`Cc ${{ recipient: (previewMail.cc ?? []).join(", ") }}`,
          (previewMail.bcc ?? []).length === 0
            ? null
            : gt({
                context: "a Bot's email draft card: who is blind-copied",
              })`Bcc ${{ recipient: (previewMail.bcc ?? []).join(", ") }}`,
        ].filter((line) => line !== null);
  const sentFiles = (shown.mail?.attachments ?? []).map((attachment, index) => ({
    key: `sent-${index}`,
    status: "ready" as const,
    attachment,
  }));

  if (!open && view.status !== "unknown") {
    // A reply keeps the mail it answers with it: sender, subject and excerpt.
    const sentContext = shown.mail?.context ?? context;
    const mailProblem =
      view.status === "sent" && (view.mail?.state === "failed" || view.mail?.state === "unsure");
    return (
      <NukoDecisionResolved
        closed={view.status === "closed"}
        aria-label={label}
        data-nuko-question-card={props.questionId}
        data-nuko-draft-card={view.status}
        text={
          view.status === "closed" ? (
            view.by === "bot" ? (
              view.reason !== null ? (
                gt({
                  context: "a Bot's draft card that the Bot closed with a reason",
                })`Resolved: ${{ reason: view.reason }}`
              ) : (
                <T context="a Bot's draft card that the Bot closed">Resolved</T>
              )
            ) : (
              <T context="a Bot's draft card that Julio dismissed">Dismissed</T>
            )
          ) : (
            <span className={mailProblem ? "text-warning-foreground" : undefined}>
              <DecidedText view={view} />
            </span>
          )
        }
      >
        {view.status === "closed" ? null : (
          <details className="group/draft text-sm">
            <summary className="nk-meta w-fit cursor-pointer list-none rounded-xs outline-none hover:text-(--nk-ink) focus-visible:ring-2 focus-visible:ring-(--nk-accent) focus-visible:ring-inset">
              <T context="opens the text of a decided draft">Show the draft</T>
            </summary>
            <div className="mt-1.5 flex flex-col gap-1.5">
              {sentContext === undefined ? null : <DraftContextLine context={sentContext} />}
              {shown.mail === undefined ? (
                <p className="nk-meta">{recipient}</p>
              ) : (
                <div className="flex flex-col">
                  <DraftRow
                    label={
                      <T context="label on a Bot's email draft card: the mailbox it goes from">
                        From
                      </T>
                    }
                  >
                    <span className="block truncate py-1 text-sm text-(--nk-ink)">
                      {shown.mail.from.address}
                    </span>
                  </DraftRow>
                  <SentMailRows mail={shown.mail} struck={struck} />
                </div>
              )}
              <DraftText subject={shown.subject} body={shown.body} struck={struck} />
              {shown.mail === undefined ? null : (
                <DraftFileTray
                  files={sentFiles}
                  editable={false}
                  onAdd={addFiles}
                  onRemove={() => {}}
                />
              )}
              {view.status === "answered" && view.text !== "" ? (
                <p className="whitespace-pre-line text-(--nk-ink)">{view.text}</p>
              ) : null}
            </div>
          </details>
        )}
        {view.status !== "closed" && view.delivery === "failed" ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-warning-foreground">
              <T context="a Bot's draft card: Julio's Send or Discard did not reach the Bot">
                Your answer did not reach the Bot.
              </T>
            </span>
            <Button size="xs" variant="outline" disabled={!canOperate || busy} onClick={sendAgain}>
              <T context="button on a Bot's draft card: send Julio's same answer to the Bot again">
                Send again
              </T>
            </Button>
          </div>
        ) : null}
      </NukoDecisionResolved>
    );
  }

  return (
    <NukoDecisionCard
      aria-label={label}
      data-nuko-question-card={props.questionId}
      data-nuko-draft-card={view.status}
      icon={Icon}
      kind={<T context="label on a Bot's card holding an email or message to send">Draft</T>}
      ask={props.question}
      context={previewMail === undefined ? recipient : undefined}
      detailsLabel={<T context="opens a Bot's draft to change it before sending">Edit</T>}
      detailsOpen={editing}
      onDetailsOpenChange={setEditing}
      onDragOver={(event) => {
        if (!editingMail || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        if (!editingMail) return;
        event.preventDefault();
        setDragging(false);
        setEditing(true);
        addFiles(Array.from(event.dataTransfer.files));
      }}
      notice={error ?? blockText}
      actions={
        <>
          <Button
            size="sm"
            disabled={!open || !canOperate || busy || block !== null || uploading || failedFile}
            onClick={() => reply(nukoDraftSendAnswer(draft, current))}
          >
            <T context="button on a Bot's email or message draft card: approve and send it as shown">
              Send
            </T>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!open || !canOperate || busy}
            onClick={() => reply(NUKO_DRAFT_DISCARD_ANSWER)}
          >
            <T context="button on a Bot's email or message draft card: do not send it">Discard</T>
          </Button>
        </>
      }
      details={
        <div className="flex flex-col gap-2">
          {edit.mail === undefined ? (
            shown.subject === undefined ? null : (
              <Input
                size="sm"
                aria-label={gt({ context: "a Bot's email draft card: subject field" })`Subject`}
                value={edit.subject ?? ""}
                disabled={fieldsDisabled}
                onChange={(event) => setEdit({ ...edit, subject: event.target.value })}
              />
            )
          ) : (
            <div className="flex flex-col">
              <DraftRow
                label={
                  <T context="label on a Bot's email draft card: the mailbox it goes from">From</T>
                }
              >
                <DraftFromField
                  environmentId={props.environmentId}
                  botThreadId={props.botThreadId}
                  questionId={props.questionId}
                  from={edit.mail.from}
                  locked={context !== undefined}
                  disabled={fieldsDisabled}
                  onChange={(from) => setMail({ from })}
                />
              </DraftRow>
              <DraftRow
                label={labels.to}
                trailing={
                  copies ? null : (
                    <Button size="xs" variant="ghost-muted" onClick={() => setCopies(true)}>
                      <T context="button on a Bot's email draft card: show the Cc and Bcc fields">
                        Cc and Bcc
                      </T>
                    </Button>
                  )
                }
              >
                {context === undefined ? (
                  <DraftRecipientField
                    {...recipientProps}
                    label={labels.to}
                    addresses={edit.mail.to}
                    onChange={(to) => setMail({ to })}
                  />
                ) : (
                  // A reply goes to the sender of the mail it answers, as Behest sends it.
                  <span className="block py-1 text-sm text-(--nk-ink) wrap-anywhere">
                    {edit.mail.to.join(", ")}
                  </span>
                )}
              </DraftRow>
              {copies ? (
                <>
                  <DraftRow label={labels.cc}>
                    <DraftRecipientField
                      {...recipientProps}
                      label={labels.cc}
                      addresses={edit.mail.cc}
                      onChange={(cc) => setMail({ cc })}
                    />
                  </DraftRow>
                  <DraftRow label={labels.bcc}>
                    <DraftRecipientField
                      {...recipientProps}
                      label={labels.bcc}
                      addresses={edit.mail.bcc}
                      onChange={(bcc) => setMail({ bcc })}
                    />
                  </DraftRow>
                </>
              ) : null}
              {shown.subject === undefined ? null : (
                <DraftRow
                  label={
                    <T context="label on a Bot's email draft card: the email's subject line">
                      Subject
                    </T>
                  }
                >
                  {context === undefined ? (
                    <input
                      aria-label={gt({
                        context: "a Bot's email draft card: subject field",
                      })`Subject`}
                      value={edit.subject ?? ""}
                      disabled={fieldsDisabled}
                      className="h-7 w-full bg-transparent text-sm text-(--nk-ink) outline-none"
                      onChange={(event) => setEdit({ ...edit, subject: event.target.value })}
                    />
                  ) : (
                    <span className="block py-1 text-sm whitespace-pre-wrap text-(--nk-ink) wrap-anywhere">
                      {shown.subject}
                    </span>
                  )}
                </DraftRow>
              )}
            </div>
          )}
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
            onPaste={(event) => {
              const pasted = Array.from(event.clipboardData.files);
              if (!editingMail || pasted.length === 0) return;
              event.preventDefault();
              addFiles(pasted);
            }}
          />
          {edit.mail === undefined ? null : (
            <DraftFileTray
              files={files}
              editable={editingMail && !fieldsDisabled}
              onAdd={addFiles}
              onRemove={(key) => setFiles((kept) => kept.filter((file) => file.key !== key))}
            />
          )}
        </div>
      }
    >
      {context === undefined ? null : <DraftContextLine context={context} />}
      {editing ? null : (
        <div className="flex flex-col gap-2">
          {recipientLines.length === 0 ? null : (
            <div className="nk-meta flex flex-col gap-0.5 wrap-anywhere">
              {recipientLines.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          )}
          <DraftText subject={current.subject ?? shown.subject} body={current.body} />
          {edit.mail === undefined ? null : (
            <DraftFileTray
              files={files}
              editable={false}
              onAdd={addFiles}
              onRemove={(key) => setFiles((kept) => kept.filter((file) => file.key !== key))}
            />
          )}
        </div>
      )}
      {dragging ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-(--nk-raised) text-sm font-medium text-(--nk-ink)">
          <T context="a Bot's email draft card: shown while Julio drags files over it">
            Drop to attach to the email
          </T>
        </div>
      ) : null}
    </NukoDecisionCard>
  );
}
