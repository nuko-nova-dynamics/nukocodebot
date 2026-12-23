import { useAtomValue } from "@effect/atom-react";
import {
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type EnvironmentId,
  type NukoBotDraft,
  type NukoBotDraftMailState,
  type NukoBotQuestion,
  type NukoBotQuestionAnswer,
  type ThreadId,
} from "@t3tools/contracts";
import { clearNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import {
  NUKO_DRAFT_DISCARD_ANSWER,
  nukoDraftCardView,
  nukoDraftEditOf,
  nukoDraftSendAnswer,
  nukoDraftAddressKey,
  nukoDraftSendBlock,
  nukoDraftSplitAddresses,
  nukoDraftWithTyped,
  nukoDraftWithEdit,
  type NukoDraftCardView,
  type NukoDraftEdit,
  type NukoTextPart,
  type NukoDraftMailEdit,
} from "@t3tools/shared/nuko/draftCard";
import * as Haptics from "expo-haptics";
import { T, useGT, Var } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, View } from "react-native";
import Animated, {
  type DerivedValue,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { cn } from "../../../lib/cn";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useNukoLayout } from "../layout/nukoLayout";
import { nukoKeyedLines } from "@t3tools/shared/nuko/chatCards";
import { useNewVersion } from "./useNewVersion";
import { useAnswerGuard } from "../useAnswerGuard";
import { botChatEnvironment } from "./botChatState";
import {
  changeDraftWork,
  clearDraftWork,
  nextDraftFileKey,
  settleDraftFile,
  useDraftWork,
} from "./draftWork";
import {
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../../../lib/composerImages";
import {
  DraftBodyInput,
  DraftContextLine,
  DraftFileList,
  DraftMailEditorFields,
  DraftMailRows,
  nukoDraftOversized,
  uploadDraftAttachment,
  type NukoDraftCardFile,
} from "./NukoDraftMailFields";

const CLIENT = Platform.OS === "android" ? "android" : "ios";

type PastedImages = {
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly error: string | null;
};

/** The card's own copy of a picked or pasted file, once it is uploaded or turned away. */
const releaseLocalCopy = (attachment: DraftComposerAttachment) => {
  if (attachment.fileUri !== undefined)
    void removePersistedComposerAttachmentFile(attachment.fileUri);
};

const botFiles = (draft: NukoBotDraft): ReadonlyArray<NukoDraftCardFile> =>
  (draft.mail?.attachments ?? []).map((attachment, index) => ({
    key: `bot-${index}`,
    status: "ready",
    attachment,
  }));

/** Lines a body shows in the chat before "Show all"; a longer body folds so the feed stays readable. */
const BODY_PREVIEW_LINES = 12;
const isLongBody = (body: string) =>
  body.split("\n").length > BODY_PREVIEW_LINES || body.length > BODY_PREVIEW_LINES * 60;

/**
 * The draft's body as text in the card. In the chat it folds past `BODY_PREVIEW_LINES` with Show
 * all; above the message box it shows whole, inside the card's scrolling preview.
 */
function DraftBody(props: {
  readonly body: string;
  readonly parts: ReadonlyArray<NukoTextPart> | null;
  readonly muted: boolean;
  readonly placement: NukoDraftCardPlacement;
  readonly whole: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { parts } = props;
  const long =
    props.placement === "feed" && !props.whole && parts === null && isLongBody(props.body);
  return (
    <View className="gap-1">
      <View className="rounded-xl bg-subtle px-3 py-2">
        <Text
          selectable
          numberOfLines={long && !expanded ? BODY_PREVIEW_LINES : undefined}
          className={cn(
            "font-sans text-[15px] leading-snug",
            props.muted ? "text-foreground-muted" : "text-foreground",
          )}
        >
          {parts === null
            ? props.body
            : nukoKeyedLines(
                "part",
                parts.map(({ text }) => text),
              ).map(({ key, line }, index) => (
                <Text
                  key={key}
                  className={
                    parts[index]!.changed ? "bg-primary/40 font-t3-bold text-foreground" : undefined
                  }
                >
                  {line}
                </Text>
              ))}
        </Text>
      </View>
      {long ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded(!expanded)}
          className="min-h-11 justify-center self-start px-1"
        >
          <Text className="font-t3-bold text-xs text-foreground-muted">
            {expanded ? (
              <T context="button on a Bot's email or message draft card: fold the long body again">
                Show less
              </T>
            ) : (
              <T context="button on a Bot's email or message draft card: show the whole long body">
                Show all
              </T>
            )}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * The full-screen editor for a draft's subject and body, in a sheet so the keyboard never covers
 * the text. Edits go straight into the card's state: the card shows them, and its Send sends them.
 */
function DraftEditorSheet(props: {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly draft: NukoBotDraft;
  readonly edit: NukoDraftEdit;
  readonly files: ReadonlyArray<NukoDraftCardFile>;
  readonly block: ReturnType<typeof nukoDraftSendBlock>;
  readonly onChange: (edit: NukoDraftEdit) => void;
  readonly onAddFiles: (
    attachments: ReadonlyArray<DraftComposerAttachment>,
    error: string | null,
  ) => void;
  readonly onPasteImages: (converting: Promise<PastedImages>) => void;
  readonly onRemoveFile: (key: string) => void;
  /** A file problem to show while the sheet is open. */
  readonly error: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const email = props.draft.kind === "email";
  const { recipients: pending } = useDraftWork(props.questionId);
  const setPending = (recipients: typeof pending) =>
    changeDraftWork(props.questionId, () => ({ recipients }));
  const [unparsed, setUnparsed] = useState<string | null>(null);
  /** Typed recipients become chips on Done; text that is not an address keeps the sheet open. */
  const done = () => {
    const mail = props.edit.mail;
    if (mail === undefined) return props.onClose();
    const next = { ...mail };
    const left = { to: "", cc: "", bcc: "" };
    for (const field of ["to", "cc", "bcc"] as const) {
      const { addresses, rest } = nukoDraftSplitAddresses(pending[field]);
      const taken = new Set(next[field].map(nukoDraftAddressKey));
      next[field] = [
        ...next[field],
        ...addresses.filter((address) => !taken.has(nukoDraftAddressKey(address))),
      ];
      left[field] = rest;
    }
    props.onChange({ ...props.edit, mail: next });
    setPending(left);
    const rest = [left.to, left.cc, left.bcc].filter((text) => text !== "").join(", ");
    if (rest !== "") {
      setUnparsed(rest);
      return;
    }
    setUnparsed(null);
    props.onClose();
  };
  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View className="flex-1 bg-sheet">
        <SheetHeader
          presentation="inline"
          title={
            email
              ? gt({ context: "title of the sheet that edits a Bot's email draft" })`Edit email`
              : gt({ context: "title of the sheet that edits a Bot's message draft" })`Edit message`
          }
          onClose={done}
          confirm={{
            label: gt({
              context: "button: close the draft editor and keep the edits on the card",
            })`Done`,
            onPress: done,
          }}
        />
        <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
          {/* Outside the scroll, under the fixed header: what Done or a file ran into stays in view, two lines at most. */}
          {unparsed === null && props.error === null ? null : (
            <View className="gap-1 px-5 pb-2">
              {unparsed === null ? null : (
                <Text numberOfLines={2} className="px-1 font-sans text-xs text-warning-foreground">
                  {gt({
                    context:
                      "a Bot's email draft editor: typed recipients that are not email addresses",
                  })`Not an email address: ${{ text: unparsed }}`}
                </Text>
              )}
              {props.error === null ? null : (
                <Text numberOfLines={2} className="px-1 font-sans text-xs text-warning-foreground">
                  {props.error}
                </Text>
              )}
            </View>
          )}
          {/* Recipients, files and the body can outgrow the screen: the fields scroll under Done. */}
          <ScrollView
            className="flex-1"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="grow gap-3 px-4"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) }}
          >
            {props.edit.mail === undefined && props.draft.from !== undefined ? (
              <View className="flex-row items-baseline gap-3 px-1">
                <Text className="font-sans text-xs text-foreground-muted">
                  <T context="label on a Bot's email draft card: the address it goes from">From</T>
                </Text>
                <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
                  {props.draft.from}
                </Text>
              </View>
            ) : null}
            {props.edit.mail === undefined ? (
              <View className="flex-row items-baseline gap-3 px-1">
                <Text className="font-sans text-xs text-foreground-muted">
                  <T context="label on a Bot's email or message draft card: who gets it">To</T>
                </Text>
                <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
                  {props.draft.to}
                </Text>
              </View>
            ) : (
              <DraftMailEditorFields
                environmentId={props.environmentId}
                botThreadId={props.botThreadId}
                questionId={props.questionId}
                mail={props.edit.mail}
                fromLocked={props.draft.mail?.context !== undefined}
                files={props.files}
                onChange={(mail: NukoDraftMailEdit) => props.onChange({ ...props.edit, mail })}
                pending={pending}
                onPendingChange={(field, text) => {
                  setUnparsed(null);
                  setPending({ ...pending, [field]: text });
                }}
                onAddFiles={props.onAddFiles}
                onRemoveFile={props.onRemoveFile}
              />
            )}
            {props.edit.subject === undefined ? null : props.draft.mail?.context !== undefined ? (
              // A reply keeps the subject of the mail it answers, as the mail service sends it.
              <View className="flex-row items-baseline gap-3 px-1">
                <Text className="w-14 font-sans text-xs text-foreground-muted">
                  <T context="label on a Bot's email draft card: the email's subject line">
                    Subject
                  </T>
                </Text>
                <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
                  {props.edit.subject}
                </Text>
              </View>
            ) : (
              <TextInput
                accessibilityLabel={gt({
                  context: "a Bot's email draft card: subject field",
                })`Subject`}
                placeholder={gt({
                  context: "a Bot's email draft card: subject field",
                })`Subject`}
                value={props.edit.subject}
                onChangeText={(subject) => props.onChange({ ...props.edit, subject })}
              />
            )}
            <DraftBodyInput
              label={
                email
                  ? gt({ context: "a Bot's email draft card: body field" })`Email body`
                  : gt({ context: "a Bot's message draft card: body field" })`Message`
              }
              value={props.edit.body}
              onChangeText={(body) => props.onChange({ ...props.edit, body })}
              {...(props.edit.mail === undefined ? {} : { onPasteImages: props.onPasteImages })}
            />
            <DraftBlockLine block={props.block} />
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

function DraftReplySheet(props: {
  readonly visible: boolean;
  readonly changes: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly text: string;
  readonly onChangeText: (text: string) => void;
  readonly onSend: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const empty = props.text.trim() === "";
  const title = props.changes
    ? gt({
        context: "title of the sheet where the owner tells a Bot what to change in its draft",
      })`What should change?`
    : gt({
        context: "title of the sheet where the owner replies to a Bot about its draft",
      })`Reply to the Bot`;
  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View className="flex-1 bg-sheet">
        <SheetHeader
          presentation="inline"
          title={title}
          onCancel={props.onClose}
          confirm={{
            label: gt({
              context: "button: send the owner's reply to the Bot, not to the draft's recipient",
            })`Send to Bot`,
            onPress: props.onSend,
            disabled: props.busy || empty,
            loading: props.busy,
          }}
        />
        <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
          <View
            className="flex-1 gap-2 px-4"
            style={{ paddingBottom: Math.max(insets.bottom, 16) }}
          >
            {props.error === null ? null : (
              <Text numberOfLines={2} className="px-1 font-sans text-xs text-warning-foreground">
                {props.error}
              </Text>
            )}
            <TextInput
              accessibilityLabel={title}
              placeholder={gt({
                context:
                  "a Bot's draft card: placeholder of the owner's reply to the Bot; the draft is not sent",
              })`Tell the Bot what to change. Nothing is sent yet.`}
              autoFocus
              multiline
              scrollEnabled
              textAlignVertical="top"
              maxLength={NUKO_BOT_QUESTION_ANSWER_MAX_CHARS}
              value={props.text}
              onChangeText={props.onChangeText}
              className="min-h-40 flex-1"
            />
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

/** Why Send is off, in the same words as web; nothing for an empty body, whose Send just dims. */
function DraftBlockLine(props: { readonly block: ReturnType<typeof nukoDraftSendBlock> }) {
  if (props.block === "too-long") {
    return (
      <Text className="px-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's draft card: the edited text is over the length limit">
          Too long to send.
        </T>
      </Text>
    );
  }
  if (props.block === "no-recipient") {
    return (
      <Text className="px-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's email draft card: Send is off until it has a recipient">
          Add someone to send it to.
        </T>
      </Text>
    );
  }
  if (props.block === "bad-address") {
    return (
      <Text className="px-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's email draft card: a recipient is not a valid email address">
          One recipient is not an email address.
        </T>
      </Text>
    );
  }
  if (props.block === "too-many-files") {
    return (
      <Text className="px-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's email draft card: more files than an email can carry">
          Up to 10 files can go on one email.
        </T>
      </Text>
    );
  }
  if (props.block === "subject-line") {
    return (
      <Text className="px-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's email draft card: the edited subject has a line break or is over the length limit">
          The subject must be one short line.
        </T>
      </Text>
    );
  }
  return null;
}

/** Where an email the server sends stands with the mail service, one sentence per state. */
function MailLine(props: {
  readonly mail: NukoBotDraftMailState;
  readonly from: string;
  readonly edited: boolean;
}) {
  const gt = useGT();
  const reason = props.mail.reason ?? "";
  switch (props.mail.state) {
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

export function NukoMailOutcome(props: { readonly question: NukoBotQuestion }) {
  const { draft } = props.question;
  if (draft === undefined) return null;
  const view = nukoDraftCardView(props.question, draft);
  if (view.status !== "sent" || view.mail === null || view.mail.state === "sent") return null;
  const problem = view.mail.state === "failed" || view.mail.state === "unsure";
  return (
    <Text
      className={cn(
        "mx-2 mb-2 text-sm",
        problem ? "text-warning-foreground" : "text-foreground-muted",
      )}
    >
      <MailLine mail={view.mail} from={view.draft.mail?.from.address ?? ""} edited={view.edited} />
    </Text>
  );
}

function DeliveryLine(props: {
  readonly view: Extract<NukoDraftCardView, { delivery: unknown }>;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly guard: ReturnType<typeof useAnswerGuard>;
  readonly onSendAgain: () => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}) {
  const { view, guard } = props;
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
  if (view.delivery !== "failed") {
    return (
      <Text
        className={cn(
          "px-1 pt-0.5 font-sans text-xs",
          mailProblem ? "text-warning-foreground" : "text-foreground-muted",
        )}
      >
        {done}
      </Text>
    );
  }
  return (
    <View className={cn("flex-row items-center gap-3 px-1 pt-0.5", guard.dimmed)}>
      <Text className="min-w-0 flex-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's draft card: the owner's Send or Discard did not reach the Bot">
          Your answer did not reach the Bot.
        </T>
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !props.canOperate || props.busy }}
        disabled={!props.canOperate || props.busy}
        accessibilityHint={guard.hint}
        onPress={() => guard.press(props.onSendAgain)}
        className="min-h-11 justify-center rounded-xl px-3 active:bg-subtle"
      >
        <Text className="font-t3-bold text-[13px] text-foreground">
          <T context="button on a Bot's draft card: send the owner's same answer to the Bot again">
            Send again
          </T>
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !props.canOperate || props.busy }}
        disabled={!props.canOperate || props.busy}
        accessibilityHint={guard.hint}
        onPress={() => guard.press(props.onDismiss)}
        className="min-h-11 justify-center rounded-xl px-3 active:bg-subtle"
      >
        <Text className="font-t3-bold text-[13px] text-foreground-muted">
          <T context="button on a Bot's draft card whose answer did not reach the Bot: clear the card">
            Dismiss
          </T>
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * Where the card draws: in the chat at the Bot's tool result, or above the message box, where the
 * room is short.
 */
export type NukoDraftCardPlacement = "feed" | "composer";

/**
 * What the card needs around its preview and footer above the message box: its padding, border,
 * the gap between them, its margin and the stack's top padding.
 */
const COMPOSER_CARD_CHROME = 52;
/** The footer's height before it is first measured: one row of buttons. */
const FOOTER_GUESS = 52;

/**
 * The card's question, recipient, subject and body. Above the message box they scroll together
 * in what the room leaves after the measured footer, so Edit, Discard and Send always show, even
 * on two rows; when even the footer barely fits, the preview closes and Edit opens the whole draft.
 */
function DraftPreview(props: {
  readonly maxHeight: DerivedValue<number> | undefined;
  /** The card's footer (status lines and buttons), as last measured. */
  readonly footerHeight: SharedValue<number>;
  readonly children: ReactNode;
}) {
  const { maxHeight, footerHeight } = props;
  const style = useAnimatedStyle(() =>
    maxHeight === undefined
      ? {}
      : {
          maxHeight: Math.max(0, maxHeight.value - footerHeight.value - COMPOSER_CARD_CHROME),
        },
  );
  if (maxHeight === undefined) return <>{props.children}</>;
  return (
    <Animated.ScrollView
      style={style}
      contentContainerClassName="gap-2"
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      {props.children}
    </Animated.ScrollView>
  );
}

/**
 * An email or message a Bot asks to send, in its chat: the recipient, the subject and the body,
 * which the owner can edit in a sheet, with Send and Discard. Send is his approval and answers the
 * Bot's card with the text the card shows. Once answered, here or on another device, it shows the
 * final text.
 */
export function NukoDraftCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly question: string;
  readonly draft: NukoBotDraft;
  /** Above the message box: the room the stack of cards has there. */
  readonly composerMaxHeight?: DerivedValue<number>;
  readonly wholeBody?: boolean;
  readonly bare?: boolean;
  readonly onAnswered?: ((label: string) => void) | undefined;
}) {
  const gt = useGT();
  const botsFirst = useNukoLayout().layout === "conversations";
  const placement: NukoDraftCardPlacement =
    props.composerMaxHeight === undefined ? "feed" : "composer";
  const footerHeight = useSharedValue(FOOTER_GUESS);
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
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
  ).data;
  const question = listed ?? older ?? undefined;
  // The stored draft wins over the one in the chat's tool result.
  const draft = question?.draft ?? props.draft;
  const view = nukoDraftCardView(question, draft);
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "draft answer" });
  const retry = useAtomCommand(botChatEnvironment.retryAnswer, { label: "draft answer retry" });
  const dismiss = useAtomCommand(botChatEnvironment.dismissQuestion, { label: "draft dismiss" });
  const sendReply = useAtomCommand(botChatEnvironment.replyToQuestion, { label: "draft reply" });
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  // Null until the owner edits: the card shows, and Send sends, the draft as it stands, even when the
  // stored draft arrives after the card first drew.
  const { questionId } = props;
  const {
    edit: edited,
    files: changedFiles,
    recipients: typed,
    reply: replyText,
    busy,
  } = useDraftWork(questionId);
  const setEdited = (next: NukoDraftEdit) => changeDraftWork(questionId, () => ({ edit: next }));
  const setFiles = (
    change: (current: ReadonlyArray<NukoDraftCardFile> | null) => ReadonlyArray<NukoDraftCardFile>,
  ) => changeDraftWork(questionId, (current) => ({ files: change(current.files) }));
  const setReplyText = (reply: string) => changeDraftWork(questionId, () => ({ reply }));
  const baseEdit = edited ?? nukoDraftEditOf(draft);
  const files = changedFiles ?? botFiles(draft);
  const edit: NukoDraftEdit =
    baseEdit.mail === undefined
      ? baseEdit
      : {
          ...baseEdit,
          mail: {
            ...baseEdit.mail,
            to: nukoDraftWithTyped(baseEdit.mail.to, typed.to),
            cc: nukoDraftWithTyped(baseEdit.mail.cc, typed.cc),
            bcc: nukoDraftWithTyped(baseEdit.mail.bcc, typed.bcc),
            attachments: files.flatMap((file) =>
              file.status === "ready" ? [file.attachment] : [],
            ),
          },
        };
  const uploading = files.some((file) => file.status === "uploading");
  // A file that did not upload would be left out silently: Send waits until he removes it.
  const failedFile = files.some((file) => file.status === "failed");
  const filesWait = botsFirst && (uploading || failedFile);
  const [editing, setEditing] = useState(false);
  const setBusy = (next: boolean) => changeDraftWork(questionId, () => ({ busy: next }));
  const [error, setError] = useState<string | null>(null);
  const [replying, setReplying] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replied, setReplied] = useState(false);
  const open = view.status === "open";
  const block = nukoDraftSendBlock(draft, edit);
  const guard = useAnswerGuard(
    questionId,
    open || ("delivery" in view && view.delivery === "failed"),
  );

  const keepDraft = useAtomCommand(botChatEnvironment.keepDraft, { label: "draft keep" });
  const changeId = question?.change?.id;
  const changing = changeId !== undefined;
  const version = useNewVersion(
    questionId,
    question?.replaces?.draft,
    nukoDraftWithEdit(draft, edit),
  );
  const fieldNames = {
    from: gt({ context: "label on a Bot's email draft card: the mailbox it goes from" })`From`,
    to: gt({ context: "label on a Bot's email draft card: who gets it" })`To`,
    cc: gt({ context: "label on a Bot's email draft card: copied recipients" })`Cc`,
    bcc: gt({ context: "label on a Bot's email draft card: blind-copied recipients" })`Bcc`,
    subject: gt({
      context: "label on a Bot's email draft card: the email's subject line",
    })`Subject`,
    files: gt({ context: "a Bot's email draft card: the files attached to the email" })`Files`,
  };
  const changedNames = [...version.fields].map((field) => fieldNames[field]).join(", ");
  const keepAsItWas = () => {
    if (changeId === undefined) return;
    setBusy(true);
    return keepDraft({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId, changeId },
    }).finally(() => setBusy(false));
  };
  const answering = useRef(false);
  const reply = (picked: NukoBotQuestionAnswer) => {
    if (answering.current || busy) return;
    answering.current = true;
    setBusy(true);
    setError(null);
    return answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        answer: picked,
        client: CLIENT,
      },
    })
      .then((result) => {
        const accepted = result._tag === "Success" && result.value.accepted;
        if (accepted) {
          props.onAnswered?.(
            picked === NUKO_DRAFT_DISCARD_ANSWER
              ? gt({ context: "receipt: the owner discarded a Bot's draft" })`Discarded`
              : gt({
                  context: "receipt: the owner approved a Bot's draft to its recipient",
                })`Approved to send to ${{ to: nukoDraftWithEdit(draft, edit).to }}`,
          );
          clearDraftWork(questionId);
          clearNukoAnswerChoice(
            scopedThreadKey(props.environmentId, props.botThreadId),
            props.questionId,
          );
        } else if (result._tag !== "Success") {
          setError(
            gt({
              context: "a Bot's draft card: Send or Discard failed",
            })`That did not go through. Try again.`,
          );
        }
        void Haptics.notificationAsync(
          accepted
            ? Haptics.NotificationFeedbackType.Success
            : Haptics.NotificationFeedbackType.Error,
        );
        return accepted;
      })
      .finally(() => {
        answering.current = false;
        setBusy(false);
      });
  };
  const addFiles = (
    picked: ReadonlyArray<DraftComposerAttachment>,
    failed: string | null = null,
  ) => {
    if (draft.mail === undefined) return;
    const oversized = nukoDraftOversized(picked);
    oversized.forEach(releaseLocalCopy);
    const problems = [
      ...(failed === null ? [] : [failed]),
      ...(oversized.length === 0
        ? []
        : [
            gt({
              context: "a Bot's email draft card: files over the size an email can carry",
            })`Over 25 MB, not attached: ${{ names: oversized.map((file) => file.name).join(", ") }}`,
          ]),
    ];
    setError(problems.length === 0 ? null : problems.join(" "));
    const kept = picked.filter((file) => !oversized.includes(file));
    const entries = kept.map((file) => ({ key: nextDraftFileKey(), file }));
    setFiles((current) => [
      ...(current ?? botFiles(draft)),
      ...entries.map(({ key, file }) => ({
        key,
        status: "uploading" as const,
        name: file.name,
        sizeBytes: file.sizeBytes ?? 0,
      })),
    ]);
    for (const { key, file } of entries) {
      void uploadDraftAttachment(props.environmentId, file).then((attachmentId) => {
        // The server holds the upload now; a failed one is picked again.
        releaseLocalCopy(file);
        settleDraftFile(questionId, key, [
          attachmentId === null
            ? { key, status: "failed", name: file.name, sizeBytes: file.sizeBytes ?? 0 }
            : {
                key,
                status: "ready",
                attachment: {
                  name: file.name,
                  mimeType: file.mimeType,
                  ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes }),
                  file: { type: "nuko", attachmentId },
                },
              },
        ]);
      });
    }
  };
  /** A paste shows at once as a file in progress, so Send waits until its images are in. */
  const addPasted = (converting: Promise<PastedImages>) => {
    if (draft.mail === undefined) return;
    const key = nextDraftFileKey();
    const name = gt({ context: "a Bot's email draft card: an image being pasted" })`Pasted image`;
    setFiles((current) => [
      ...(current ?? botFiles(draft)),
      { key, status: "uploading", name, sizeBytes: 0 },
    ]);
    const settle = (result: PastedImages) => {
      // Removed while it converted: it does not join, and its copies go.
      if (!settleDraftFile(questionId, key, [])) {
        result.attachments.forEach(releaseLocalCopy);
        return;
      }
      addFiles(result.attachments, result.error);
    };
    void converting.then(settle, (cause: unknown) =>
      settle({
        attachments: [],
        error:
          cause instanceof Error
            ? cause.message
            : gt({
                context: "a Bot's email draft card: a pasted image could not be added",
              })`Could not paste the image.`,
      }),
    );
  };
  const removeFile = (key: string) => {
    setFiles((current) => (current ?? botFiles(draft)).filter((file) => file.key !== key));
  };
  const submitReply = () => {
    const text = replyText.trim();
    if (text === "" || busy) return;
    setBusy(true);
    setReplyError(null);
    return sendReply({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        text,
        ...(botsFirst ? { draft: nukoDraftWithEdit(draft, edit) } : {}),
        client: CLIENT,
      },
    })
      .then((result) => {
        const sent = result._tag === "Success";
        if (sent) {
          setReplying(false);
          setReplyText("");
          setReplied(true);
        } else {
          setReplyError(
            gt({
              context: "a Bot's draft card: the owner's reply to the Bot did not go through",
            })`Your reply did not reach the Bot. Try again.`,
          );
        }
        void Haptics.notificationAsync(
          sent ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
        );
        return sent;
      })
      .finally(() => setBusy(false));
  };
  const sendAgain = () => {
    setBusy(true);
    return retry({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    }).finally(() => setBusy(false));
  };

  const dismissCard = () => {
    setBusy(true);
    return dismiss({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId },
    })
      .then((result) => {
        const ok = result._tag === "Success";
        if (ok) clearDraftWork(questionId);
        void Haptics.notificationAsync(
          ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
        );
        return ok;
      })
      .finally(() => setBusy(false));
  };

  const email = draft.kind === "email";
  // Edits show only while the card is open; a sent card shows what went, any other the draft.
  const shown: NukoBotDraft =
    view.status === "sent" ? view.draft : open ? nukoDraftWithEdit(draft, edit) : draft;
  const struck = view.status === "discarded" || view.status === "closed";
  const bigSend = botsFirst && placement === "feed";
  const sendLabel = gt({
    context: "button on a Bot's email or message draft card: approve and send it as shown",
  })`Send`;
  const changeWaits = !canOperate || busy || filesWait;
  const sendDisabled =
    !canOperate || busy || block !== null || uploading || failedFile || version.arriving;
  const shownFiles: ReadonlyArray<NukoDraftCardFile> = open
    ? files
    : (shown.mail?.attachments ?? []).map((attachment, index) => ({
        key: `sent-${index}`,
        status: "ready" as const,
        attachment,
      }));
  return (
    <View
      accessibilityLabel={
        email
          ? gt({
              context: "a Bot's email draft card",
            })`Email draft: ${{ question: props.question }}`
          : gt({
              context: "a Bot's message draft card",
            })`Message draft: ${{ question: props.question }}`
      }
      className={cn(
        props.bare
          ? "gap-3"
          : botsFirst
            ? "mb-3 gap-3 rounded-[26px] border border-border bg-card p-3.5"
            : "mb-3 gap-2 rounded-[20px] border border-border bg-card-alt px-3 pt-3.5 pb-2",
      )}
    >
      <DraftPreview maxHeight={props.composerMaxHeight} footerHeight={footerHeight}>
        <View className="flex-row items-start gap-2 px-1">
          <View className={props.bare ? "hidden" : "pt-0.5"}>
            <SymbolView
              name={email ? "envelope" : "bubble.left"}
              size={15}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </View>
          <Text
            selectable
            className={cn(
              "min-w-0 flex-1 font-t3-bold text-foreground",
              props.bare ? "text-xl" : botsFirst ? "text-lg" : "text-[15px]",
            )}
          >
            {props.question}
          </Text>
        </View>
        {draft.mail?.context === undefined ? null : (
          <DraftContextLine context={draft.mail.context} />
        )}
        {shown.mail === undefined ? null : <DraftMailRows mail={shown.mail} muted={struck} />}
        <View className="gap-1 px-1">
          {shown.mail !== undefined || shown.from === undefined ? null : (
            <View className="flex-row items-baseline gap-3">
              <Text className="w-14 font-sans text-xs text-foreground-muted">
                <T context="label on a Bot's email draft card: the address it goes from">From</T>
              </Text>
              <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
                {shown.from}
              </Text>
            </View>
          )}
          {shown.mail !== undefined ? null : (
            <View className="flex-row items-baseline gap-3">
              <Text className="w-14 font-sans text-xs text-foreground-muted">
                <T context="label on a Bot's email or message draft card: who gets it">To</T>
              </Text>
              <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
                {shown.to}
              </Text>
            </View>
          )}
          {shown.subject === undefined ? null : (
            <View className="flex-row items-baseline gap-3">
              <Text className="w-14 font-sans text-xs text-foreground-muted">
                <T context="label on a Bot's email draft card: the email's subject line">Subject</T>
              </Text>
              <Text
                selectable
                className={cn(
                  "min-w-0 flex-1 font-sans text-[15px]",
                  struck ? "text-foreground-muted" : "text-foreground",
                )}
              >
                {shown.subject}
              </Text>
            </View>
          )}
        </View>
        <DraftBody
          body={shown.body}
          parts={open ? version.parts : null}
          muted={struck}
          placement={placement}
          whole={props.wholeBody === true}
        />
        {shown.mail === undefined ? null : <DraftFileList files={shownFiles} />}
      </DraftPreview>
      <View
        className="gap-2"
        onLayout={
          placement === "composer"
            ? (event) => footerHeight.set(event.nativeEvent.layout.height)
            : undefined
        }
      >
        {open && (version.differs || changedNames !== "") && !changing ? (
          <View className="flex-row flex-wrap items-center gap-x-3 px-1">
            {changedNames === "" ? null : (
              <Text className="font-t3-bold text-sm text-warning-foreground">
                {gt({
                  context: "a Bot's new version of a draft: which fields besides the text changed",
                })`Also changed: ${{ fields: changedNames }}`}
              </Text>
            )}
            {version.differs ? (
              <View className={changedNames === "" ? "-ms-3" : undefined}>
                <Button
                  tone="text"
                  label={
                    version.parts === null
                      ? gt({
                          context: "button on a Bot's draft card: mark the words the Bot changed",
                        })`Show changes`
                      : gt({
                          context:
                            "button on a Bot's draft card: stop marking the words the Bot changed",
                        })`Hide changes`
                  }
                  onPress={version.toggle}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {open && changing ? (
          <View className="items-center gap-1" accessibilityLiveRegion="polite">
            <Text className="px-1 text-center text-base text-foreground-muted">
              {error ?? (
                <T context="a Bot's draft card: the owner asked the Bot to change the draft; Send is off until the new version arrives or the owner keeps the draft">
                  You asked for a change. Send comes back with the new version.
                </T>
              )}
            </Text>
            <Button
              tone="text"
              fullWidth
              disabled={!canOperate || busy}
              label={gt({
                context:
                  "button on a Bot's draft card: stop waiting for the Bot's new version, so the draft can be sent as it is",
              })`Keep it as it was`}
              onPress={() => void keepAsItWas()}
            />
            <Button
              tone="text"
              fullWidth
              disabled={!canOperate || busy}
              accessibilityHint={guard.hint}
              label={gt({
                context: "button on a Bot's email or message draft card: do not send it",
              })`Discard`}
              onPress={() => guard.press(() => reply(NUKO_DRAFT_DISCARD_ANSWER))}
            />
          </View>
        ) : open ? (
          <>
            {error === null ? <DraftBlockLine block={block} /> : null}
            {error === null && block === null && failedFile ? (
              <Text className="px-1 font-sans text-xs text-warning-foreground">
                <T context="a Bot's email draft card: a file did not upload, and Send is off until it is removed">
                  A file did not upload. Remove it to send.
                </T>
              </Text>
            ) : null}
            {error === null && block === null && !failedFile && uploading ? (
              <Text className="px-1 font-sans text-xs text-foreground-muted">
                <T context="a Bot's email draft card: Send waits for files to finish uploading">
                  Uploading files
                </T>
              </Text>
            ) : null}
            {error === null ? null : (
              <Text className="px-1 font-sans text-xs text-warning-foreground">{error}</Text>
            )}
            {replied && !botsFirst && error === null ? (
              <Text className="px-1 font-sans text-xs text-foreground-muted">
                <T context="a Bot's draft card: the owner's reply reached the Bot; the draft is still open">
                  Your reply went to the Bot.
                </T>
              </Text>
            ) : null}
            {bigSend ? (
              <Button
                fullWidth
                tone="primary"
                label={sendLabel}
                loading={busy}
                disabled={sendDisabled && !busy}
                accessibilityHint={guard.hint}
                onPress={() => guard.press(() => reply(nukoDraftSendAnswer(draft, edit)))}
              />
            ) : null}
            {/* Above the message box the buttons keep to one row, so the footer always fits. */}
            <View
              className={cn(
                "flex-row items-center justify-end gap-2",
                placement === "feed" && "flex-wrap",
                guard.dimmed,
              )}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: !canOperate || busy }}
                disabled={!canOperate || busy}
                accessibilityHint={guard.hint}
                onPress={() =>
                  guard.press(() => {
                    void Haptics.selectionAsync();
                    setEditing(true);
                  })
                }
                className={cn(
                  "mr-auto min-h-11 shrink flex-row items-center gap-1.5 rounded-xl px-3 active:bg-subtle",
                  (!canOperate || busy) && "opacity-40",
                )}
              >
                <SymbolView
                  name="pencil"
                  size={13}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
                <Text numberOfLines={1} className="font-t3-bold text-[14px] text-foreground">
                  <T context="button on a Bot's email or message draft card: open the editor for its text">
                    Edit
                  </T>
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: changeWaits }}
                disabled={changeWaits}
                accessibilityHint={guard.hint}
                onPress={() =>
                  guard.press(() => {
                    void Haptics.selectionAsync();
                    setReplyError(null);
                    setReplying(true);
                  })
                }
                className={cn(
                  "min-h-11 shrink justify-center rounded-xl px-3 active:bg-subtle",
                  changeWaits && "opacity-40",
                )}
              >
                <Text numberOfLines={1} className="font-t3-bold text-[14px] text-foreground">
                  {botsFirst ? (
                    <T context="button on a Bot's email or message draft card: tell the Bot what to change">
                      Change it
                    </T>
                  ) : (
                    <T context="button on a Bot's email or message draft card: reply to the Bot about the draft without sending it">
                      Reply
                    </T>
                  )}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: !canOperate || busy }}
                disabled={!canOperate || busy}
                accessibilityHint={guard.hint}
                onPress={() => guard.press(() => reply(NUKO_DRAFT_DISCARD_ANSWER))}
                className={cn(
                  "min-h-11 shrink justify-center rounded-xl px-3 active:bg-subtle",
                  (!canOperate || busy) && "opacity-40",
                )}
              >
                <Text numberOfLines={1} className="font-t3-bold text-[14px] text-foreground-muted">
                  <T context="button on a Bot's email or message draft card: do not send it">
                    Discard
                  </T>
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: sendDisabled }}
                disabled={sendDisabled}
                accessibilityHint={guard.hint}
                onPress={() => guard.press(() => reply(nukoDraftSendAnswer(draft, edit)))}
                className={cn(
                  bigSend && "hidden",
                  "ms-3 min-h-11 shrink justify-center rounded-xl bg-primary px-4 active:opacity-70",
                  sendDisabled && "opacity-40",
                )}
              >
                <Text
                  numberOfLines={1}
                  className="font-t3-bold text-[14px] text-primary-foreground"
                >
                  <T context="button on a Bot's email or message draft card: approve and send it as shown">
                    Send
                  </T>
                </Text>
              </Pressable>
            </View>
            <DraftEditorSheet
              visible={editing}
              environmentId={props.environmentId}
              botThreadId={props.botThreadId}
              questionId={props.questionId}
              draft={draft}
              edit={baseEdit}
              files={files}
              block={block}
              onChange={setEdited}
              onAddFiles={addFiles}
              onPasteImages={addPasted}
              onRemoveFile={removeFile}
              error={error}
              onClose={() => setEditing(false)}
            />
            <DraftReplySheet
              visible={replying}
              changes={botsFirst}
              busy={busy}
              error={replyError}
              text={replyText}
              onChangeText={setReplyText}
              onSend={() => void submitReply()}
              onClose={() => setReplying(false)}
            />
          </>
        ) : view.status === "closed" ? (
          <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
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
          </Text>
        ) : view.status === "unknown" ? null : (
          <>
            {view.status === "answered" && view.text !== "" ? (
              <Text selectable className="px-1 font-sans text-[15px] text-foreground">
                {view.text}
              </Text>
            ) : null}
            <DeliveryLine
              view={view}
              canOperate={canOperate}
              busy={busy}
              guard={guard}
              onSendAgain={sendAgain}
              onDismiss={dismissCard}
            />
          </>
        )}
      </View>
    </View>
  );
}
