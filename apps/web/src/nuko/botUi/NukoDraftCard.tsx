import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { clearNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import {
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type EnvironmentId,
  type NukoBotDraft,
  type NukoBotDraftMail,
  type NukoBotQuestion,
  type NukoBotQuestionAnswer,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { MailIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { Button, InlineButton } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { isElectron } from "~/env";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadDetails } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  NUKO_DRAFT_DISCARD_ANSWER,
  nukoDraftCardView,
  nukoDraftEditOnScreen,
  nukoDraftEditOf,
  nukoDraftSendAnswer,
  nukoDraftSendBlock,
  nukoDraftWithEdit,
  type NukoDraftCardView,
  type NukoDraftEdit,
  type NukoDraftMailEdit,
} from "@t3tools/shared/nuko/draftCard";
import { nukoKeyedLines } from "@t3tools/shared/nuko/chatCards";
import { answerInComposer } from "./answerInComposer";
import { uploadDraftFile } from "./draftFileUpload";
import { useDraftWork } from "./draftWork";
import { useNewVersion } from "./useNewVersion";
import {
  DraftContextLine,
  DraftFileTray,
  DraftFromField,
  DraftRecipientField,
  DraftRow,
  nukoDraftOversized,
  type NukoDraftCardFile,
} from "./NukoDraftMailFields";
import { botChatEnvironment } from "./state";

const CLIENT = isElectron ? "desktop" : "web";

/** Where an email the server sends stands with the mail service, one sentence per state. */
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
        <T context="a Bot's email draft card: the owner pressed Send; Nuko is sending it through Behest">
          Sending
        </T>
      );
    case "sent":
      return props.edited ? (
        <T context="a Bot's email draft card: the email went out with the owner's edits, from this address">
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

export function NukoMailOutcome(props: { question: NukoBotQuestion }) {
  const { draft } = props.question;
  if (draft === undefined) return null;
  const view = nukoDraftCardView(props.question, draft);
  if (view.status !== "sent" || view.mail === null || view.mail.state === "sent") return null;
  const problem = view.mail.state === "failed" || view.mail.state === "unsure";
  return (
    <p className={problem ? "text-warning-foreground" : "text-muted-foreground"}>
      <MailLine mail={view.mail} from={view.draft.mail?.from.address ?? ""} edited={view.edited} />
    </p>
  );
}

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
      view.mail !== null ? (
        <MailLine
          mail={view.mail}
          from={view.draft.mail?.from.address ?? ""}
          edited={view.edited}
        />
      ) : view.edited ? (
        waiting ? (
          <T context="a Bot's draft card: the owner edited the draft and pressed Send; the Bot has not read it yet">
            Approved with your edits. Waiting for the Bot.
          </T>
        ) : (
          <T context="a Bot's email or message draft card: the owner edited the draft and pressed Send">
            Approved with your edits
          </T>
        )
      ) : waiting ? (
        <T context="a Bot's draft card: the owner pressed Send; the Bot has not read it yet">
          Approved. Waiting for the Bot.
        </T>
      ) : (
        <T context="a Bot's email or message draft card: the owner pressed Send">Approved</T>
      )
    ) : view.status === "discarded" ? (
      waiting ? (
        <T context="a Bot's draft card: the owner pressed Discard; the Bot has not read it yet">
          Discarded. Waiting for the Bot.
        </T>
      ) : (
        <T context="a Bot's email or message draft card: the owner pressed Discard">Discarded</T>
      )
    ) : waiting ? (
      <T context="a Bot's draft card the owner answered in their own words; the Bot has not read it yet">
        Answered. Waiting for the Bot.
      </T>
    ) : (
      <T context="a Bot's email or message draft card that the owner answered in their own words">
        Answered
      </T>
    );
  const mailProblem =
    view.status === "sent" && (view.mail?.state === "failed" || view.mail?.state === "unsure");
  return (
    <div className="flex min-h-6 flex-wrap items-center gap-2 px-1 text-2xs text-muted-foreground">
      <span className={mailProblem ? "text-warning-foreground" : undefined}>{done}</span>
      {view.delivery === "failed" ? (
        <>
          <span className="text-warning-foreground">
            <T context="a Bot's draft card: the owner's Send or Discard did not reach the Bot">
              Your answer did not reach the Bot.
            </T>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={!props.canOperate || props.busy}
            onClick={props.onSendAgain}
          >
            <T context="button on a Bot's draft card: send the owner's same answer to the Bot again">
              Send again
            </T>
          </Button>
        </>
      ) : null}
    </div>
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

let addedFiles = 0;

const botFiles = (draft: NukoBotDraft): NukoDraftCardFile[] =>
  (draft.mail?.attachments ?? []).map((attachment, index) => ({
    key: `bot-${index}`,
    status: "ready",
    attachment,
  }));

/**
 * An email or message a Bot asks to send, for the owner to edit, with Send and Discard. An email Nuko
 * sends through the mail service also has its mailbox, recipients and files, editable, and the mail it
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
  const sendReply = useAtomCommand(botChatEnvironment.replyToQuestion, { label: "draft reply" });
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  const kept = useDraftWork(
    `${scopedThreadKey(scopeThreadRef(props.environmentId, props.botThreadId))}:${props.questionId}`,
    () => ({
      edit: nukoDraftEditOf(draft),
      files: botFiles(draft),
      typed: { to: "", cc: "", bcc: "" },
      replying: false,
      replyText: "",
      replied: false,
      busy: false,
      error: null,
    }),
  );
  const { edit, files, typed, replying, replyText, replied, busy, error } = kept.work;
  const conversations = useNukoConversations();
  const ownerWindow = useOwnerWindow();
  const keepDraft = useAtomCommand(botChatEnvironment.keepDraft, { label: "draft keep" });
  const changeId = question?.change?.id;
  const changing = changeId !== undefined;
  const requests = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(
      scopeThreadRef(props.environmentId, props.botThreadId),
    ),
  );
  const composerWaits =
    requests !== null && requests.approvals.length + requests.userInputs.length > 0;
  const setEdit = (next: NukoDraftEdit) => kept.change(() => ({ edit: next }));
  const setFiles = (
    next: (files: ReadonlyArray<NukoDraftCardFile>) => ReadonlyArray<NukoDraftCardFile>,
  ) => kept.change((work) => ({ files: next(work.files) }));
  const setReplying = (next: boolean) => kept.change(() => ({ replying: next }));
  const setReplyText = (next: string) => kept.change(() => ({ replyText: next }));
  const setReplied = (next: boolean) => kept.change(() => ({ replied: next }));
  const setBusy = (next: boolean) => kept.change(() => ({ busy: next }));
  const setError = (next: string | null) => kept.change(() => ({ error: next }));
  const typing = (field: keyof typeof typed) => ({
    text: typed[field],
    onText: (next: string) => kept.change((work) => ({ typed: { ...work.typed, [field]: next } })),
  });
  const [copies, setCopies] = useState(
    () =>
      (edit.mail?.cc.length ?? 0) > 0 ||
      (edit.mail?.bcc.length ?? 0) > 0 ||
      `${typed.cc}${typed.bcc}` !== "",
  );
  const [dragging, setDragging] = useState(false);
  const open = view.status === "open";
  const fieldsDisabled = !open || !canOperate || busy || changing;
  const current = nukoDraftEditOnScreen(
    edit,
    typed,
    files.flatMap((file) => (file.status === "ready" ? [file.attachment] : [])),
  );
  const version = useNewVersion(
    props.questionId,
    question?.replaces?.draft,
    nukoDraftWithEdit(draft, current),
  );
  const block = nukoDraftSendBlock(draft, current);
  const uploading = files.some((file) => file.status === "uploading");
  // A file that did not upload would be left out silently: Send waits until he removes it.
  const failedFile = files.some((file) => file.status === "failed");
  const filesWait = conversations && (uploading || failedFile);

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
  const submitReply = () => {
    const text = replyText.trim();
    if (text === "" || busy || filesWait) return;
    setBusy(true);
    setError(null);
    void sendReply({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        text,
        ...(conversations ? { draft: nukoDraftWithEdit(draft, current) } : {}),
        client: CLIENT,
      },
    })
      .then((result) => {
        if (result._tag === "Success") {
          setReplying(false);
          setReplyText("");
          setReplied(true);
        } else {
          setError(
            gt({
              context: "a Bot's draft card: the owner's reply to the Bot did not go through",
            })`Your reply did not reach the Bot. Try again.`,
          );
        }
      })
      .finally(() => setBusy(false));
  };
  const keepAsItWas = () => {
    if (changeId === undefined) return;
    setBusy(true);
    void keepDraft({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId, changeId },
    }).finally(() => setBusy(false));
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
    if (fieldsDisabled || draft.mail === undefined) return;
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
      const key = `local-${(addedFiles += 1)}`;
      const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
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
  const fieldNames = {
    from: gt({ context: "label on a Bot's email draft card: the mailbox it goes from" })`From`,
    ...labels,
    subject: gt({
      context: "label on a Bot's email draft card: the email's subject line",
    })`Subject`,
    files: gt({ context: "a Bot's email draft card: the files attached to the email" })`Files`,
  };
  const changedNames = [...version.fields].map((field) => fieldNames[field]).join(", ");
  const changedLabel =
    changedNames === ""
      ? ""
      : gt({
          context: "a Bot's new version of a draft: which fields besides the text changed",
        })`Also changed: ${{ fields: changedNames }}`;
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
      data-nuko-request={`${props.questionId}:${replying ? "reply" : view.status}`}
      className={cn(
        "relative flex w-full max-w-xl min-w-0 flex-col gap-2 rounded-2xl border border-border/70 bg-card px-3 pt-3 pb-2 shadow-xs/5",
        dragging && "border-primary/60 ring-2 ring-primary/20",
      )}
      onDragOver={(event) => {
        if (!editingMail || fieldsDisabled || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!editingMail) return;
        addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="flex items-start gap-2">
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 text-sm font-semibold whitespace-pre-line text-foreground">
          {props.question}
        </p>
      </div>
      {context === undefined ? null : <DraftContextLine context={context} />}
      {shown.mail === undefined ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-sm">
          {shown.from === undefined ? null : (
            <>
              <dt className="text-xs text-muted-foreground">
                <T context="label on a Bot's email draft card: the address it goes from">From</T>
              </dt>
              <dd className="min-w-0 text-foreground wrap-anywhere">{shown.from}</dd>
            </>
          )}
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
      ) : (
        <div className="flex flex-col">
          <DraftRow
            label={
              <T context="label on a Bot's email draft card: the mailbox it goes from">From</T>
            }
          >
            {editingMail ? (
              <DraftFromField
                environmentId={props.environmentId}
                botThreadId={props.botThreadId}
                questionId={props.questionId}
                from={edit.mail!.from}
                locked={context !== undefined}
                disabled={fieldsDisabled}
                onChange={(from) => setMail({ from })}
              />
            ) : (
              <span className="block truncate py-1 text-sm text-foreground">
                {shown.mail.from.address}
              </span>
            )}
          </DraftRow>
          {editingMail ? (
            <>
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
                    {...typing("to")}
                    addresses={edit.mail!.to}
                    onChange={(to) => setMail({ to })}
                  />
                ) : (
                  // A reply goes to the sender of the mail it answers, as the mail service sends it.
                  <span className="block py-1 text-sm text-foreground wrap-anywhere">
                    {edit.mail!.to.join(", ")}
                  </span>
                )}
              </DraftRow>
              {copies ? (
                <>
                  <DraftRow label={labels.cc}>
                    <DraftRecipientField
                      {...recipientProps}
                      label={labels.cc}
                      {...typing("cc")}
                      addresses={edit.mail!.cc}
                      onChange={(cc) => setMail({ cc })}
                    />
                  </DraftRow>
                  <DraftRow label={labels.bcc}>
                    <DraftRecipientField
                      {...recipientProps}
                      label={labels.bcc}
                      {...typing("bcc")}
                      addresses={edit.mail!.bcc}
                      onChange={(bcc) => setMail({ bcc })}
                    />
                  </DraftRow>
                </>
              ) : null}
            </>
          ) : (
            <SentMailRows mail={shown.mail} struck={struck} />
          )}
          {shown.subject === undefined ? null : (
            <DraftRow
              label={
                <T context="label on a Bot's email draft card: the email's subject line">Subject</T>
              }
            >
              {open && context === undefined ? (
                <input
                  aria-label={gt({ context: "a Bot's email draft card: subject field" })`Subject`}
                  value={edit.subject ?? ""}
                  disabled={fieldsDisabled}
                  className="h-7 w-full bg-transparent text-sm text-foreground outline-none"
                  onChange={(event) => setEdit({ ...edit, subject: event.target.value })}
                />
              ) : (
                <span
                  className={cn(
                    "block py-1 text-sm whitespace-pre-wrap wrap-anywhere",
                    struck ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  {shown.subject}
                </span>
              )}
            </DraftRow>
          )}
        </div>
      )}
      {version.parts !== null && open ? (
        <p
          data-nuko-draft-changes=""
          className="rounded-lg border border-input px-2.5 py-1.5 text-sm whitespace-pre-wrap text-foreground"
        >
          {nukoKeyedLines(
            "part",
            version.parts.map(({ text }) => text),
          ).map(({ key }, index) => {
            const part = version.parts![index]!;
            return part.changed ? (
              <mark key={key} className="rounded-sm bg-primary/40 font-medium text-foreground">
                {part.text}
              </mark>
            ) : (
              part.text
            );
          })}
        </p>
      ) : open ? (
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
      {shown.mail === undefined ? null : (
        <DraftFileTray
          files={
            open
              ? files
              : (shown.mail.attachments ?? []).map((attachment, index) => ({
                  key: `sent-${index}`,
                  status: "ready" as const,
                  attachment,
                }))
          }
          editable={editingMail && !fieldsDisabled}
          onAdd={addFiles}
          onRemove={(key) => setFiles((kept) => kept.filter((file) => file.key !== key))}
        />
      )}
      {dragging ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-2xl bg-card/85 text-sm font-medium text-foreground">
          <T context="a Bot's email draft card: shown while the owner drags files over it">
            Drop to attach to the email
          </T>
        </div>
      ) : null}
      {open && (version.differs || changedLabel !== "") ? (
        <div className="flex flex-wrap items-center gap-x-3 px-1 text-xs text-muted-foreground">
          {changedLabel === "" ? null : (
            <span className="font-medium text-warning-foreground">{changedLabel}</span>
          )}
          {version.differs ? (
            <InlineButton
              tone="muted"
              aria-expanded={version.parts !== null}
              onClick={version.toggle}
            >
              {version.parts === null ? (
                <T context="button on a Bot's draft card: mark the words the Bot changed">
                  Show changes
                </T>
              ) : (
                <T context="button on a Bot's draft card: stop marking the words the Bot changed, to edit the text">
                  Hide changes
                </T>
              )}
            </InlineButton>
          ) : null}
        </div>
      ) : null}
      {open && replying ? (
        <label className="flex flex-col gap-1 pt-1">
          <span className="px-1 text-xs font-medium text-muted-foreground">
            {gt({
              context: "a Bot's draft card: field for the owner's reply to the Bot about the draft",
            })`Reply to the Bot`}
          </span>
          <Textarea
            size="sm"
            autoFocus
            placeholder={gt({
              context:
                "a Bot's draft card: placeholder of the owner's reply to the Bot; the draft is not sent",
            })`Tell the Bot what to change. Nothing is sent yet.`}
            value={replyText}
            disabled={!canOperate || busy}
            maxLength={NUKO_BOT_QUESTION_ANSWER_MAX_CHARS}
            onChange={(event) => setReplyText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setReplying(false);
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submitReply();
              }
            }}
          />
        </label>
      ) : null}
      {open && changing ? (
        <div className="flex items-center justify-end gap-2 pt-0.5" aria-live="polite">
          <span className="me-auto text-sm text-muted-foreground">
            {error ?? (
              <T context="a Bot's draft card: the owner asked the Bot to change the draft; Send is off until the new version arrives or the owner keeps the draft">
                You asked for a change. Send comes back with the new version.
              </T>
            )}
          </span>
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
            variant="ghost-muted"
            disabled={!canOperate || busy}
            onClick={keepAsItWas}
          >
            <T context="button on a Bot's draft card: stop waiting for the Bot's new version, so the draft can be sent as it is">
              Keep it as it was
            </T>
          </Button>
        </div>
      ) : open && replying ? (
        <div className="flex items-center justify-end gap-2 pt-0.5">
          {error === null && !filesWait ? null : (
            <span className="me-auto text-2xs text-warning-foreground">{error ?? blockText}</span>
          )}
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => {
              setReplying(false);
              setError(null);
            }}
          >
            <T context="button on a Bot's draft card: close the reply field without sending it">
              Cancel
            </T>
          </Button>
          <Button
            size="xs"
            disabled={!canOperate || busy || filesWait || replyText.trim() === ""}
            onClick={submitReply}
          >
            <T context="button on a Bot's draft card: send the owner's reply to the Bot, not to the draft's recipient">
              Send to Bot
            </T>
          </Button>
        </div>
      ) : open ? (
        <div className="flex items-center justify-end gap-2 pt-0.5">
          {error === null ? (
            blockText === null ? (
              replied ? (
                <span className="me-auto text-2xs text-muted-foreground">
                  <T context="a Bot's draft card: the owner's reply reached the Bot; the draft is still open">
                    Your reply went to the Bot.
                  </T>
                </span>
              ) : null
            ) : (
              <span className="me-auto text-2xs text-warning-foreground">{blockText}</span>
            )
          ) : (
            <span className="me-auto text-2xs text-warning-foreground">{error}</span>
          )}
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!canOperate || busy}
            onClick={() => {
              setError(null);
              if (!conversations || composerWaits) return setReplying(true);
              answerInComposer(
                ownerWindow.document,
                scopeThreadRef(props.environmentId, props.botThreadId),
                props,
              );
            }}
          >
            {conversations ? (
              <T context="button on a Bot's email or message draft card: tell the Bot in the message field what to change">
                Change it
              </T>
            ) : (
              <T context="button on a Bot's email or message draft card: reply to the Bot about the draft without sending it">
                Reply
              </T>
            )}
          </Button>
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
            disabled={
              !canOperate || busy || block !== null || uploading || failedFile || version.arriving
            }
            onClick={() => reply(nukoDraftSendAnswer(draft, current))}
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
            <T context="a Bot's draft card that the owner dismissed">Dismissed</T>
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
