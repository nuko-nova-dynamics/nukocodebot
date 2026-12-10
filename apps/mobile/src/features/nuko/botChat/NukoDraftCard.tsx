import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  NukoBotDraft,
  NukoBotQuestionAnswer,
  ThreadId,
} from "@t3tools/contracts";
import { clearNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import {
  NUKO_DRAFT_DISCARD_ANSWER,
  nukoDraftCardView,
  nukoDraftEditOf,
  nukoDraftSendAnswer,
  nukoDraftSendBlock,
  type NukoDraftCardView,
  type NukoDraftEdit,
} from "@t3tools/shared/nuko/draftCard";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Modal, Platform, Pressable, View } from "react-native";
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
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { cn } from "../../../lib/cn";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { botChatEnvironment } from "./botChatState";

const CLIENT = Platform.OS === "android" ? "android" : "ios";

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
  readonly muted: boolean;
  readonly placement: NukoDraftCardPlacement;
}) {
  const [expanded, setExpanded] = useState(false);
  const long = props.placement === "feed" && isLongBody(props.body);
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
          {props.body}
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
  readonly draft: NukoBotDraft;
  readonly edit: NukoDraftEdit;
  readonly block: ReturnType<typeof nukoDraftSendBlock>;
  readonly onChange: (edit: NukoDraftEdit) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const email = props.draft.kind === "email";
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
          onClose={props.onClose}
          confirm={{
            label: gt({
              context: "button: close the draft editor and keep the edits on the card",
            })`Done`,
            onPress: props.onClose,
          }}
        />
        <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
          <View
            className="flex-1 gap-3 px-4"
            style={{ paddingBottom: Math.max(insets.bottom, 16) }}
          >
            <View className="flex-row items-baseline gap-3 px-1">
              <Text className="font-sans text-xs text-foreground-muted">
                <T context="label on a Bot's email or message draft card: who gets it">To</T>
              </Text>
              <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
                {props.draft.to}
              </Text>
            </View>
            {props.edit.subject === undefined ? null : (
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
            <TextInput
              accessibilityLabel={
                email
                  ? gt({ context: "a Bot's email draft card: body field" })`Email body`
                  : gt({ context: "a Bot's message draft card: body field" })`Message`
              }
              autoFocus
              multiline
              scrollEnabled
              textAlignVertical="top"
              value={props.edit.body}
              onChangeText={(body) => props.onChange({ ...props.edit, body })}
              className="min-h-0 flex-1"
            />
            <DraftBlockLine block={props.block} />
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

function DeliveryLine(props: {
  readonly view: Extract<NukoDraftCardView, { delivery: unknown }>;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onSendAgain: () => void;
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
  if (view.delivery !== "failed") {
    return <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">{done}</Text>;
  }
  return (
    <View className="flex-row items-center gap-3 px-1 pt-0.5">
      <Text className="min-w-0 flex-1 font-sans text-xs text-warning-foreground">
        <T context="a Bot's draft card: Julio's Send or Discard did not reach the Bot">
          Your answer did not reach the Bot.
        </T>
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !props.canOperate || props.busy }}
        disabled={!props.canOperate || props.busy}
        onPress={props.onSendAgain}
        className="min-h-11 justify-center rounded-xl px-3 active:bg-subtle"
      >
        <Text className="font-t3-bold text-[13px] text-foreground">
          <T context="button on a Bot's draft card: send Julio's same answer to the Bot again">
            Send again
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
 * which Julio can edit in a sheet, with Send and Discard. Send is his approval and answers the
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
}) {
  const gt = useGT();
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
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  // Null until Julio edits: the card shows, and Send sends, the draft as it stands, even when the
  // stored draft arrives after the card first drew.
  const [edited, setEdited] = useState<NukoDraftEdit | null>(null);
  const edit = edited ?? nukoDraftEditOf(draft);
  const [editing, setEditing] = useState(false);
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
        const accepted = result._tag === "Success" && result.value.accepted;
        if (accepted) {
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

  const email = draft.kind === "email";
  // Edits show only while the card is open; a sent card shows what went, any other the draft.
  const shown: NukoBotDraft =
    view.status === "sent"
      ? view.draft
      : open
        ? {
            kind: draft.kind,
            to: draft.to,
            ...(draft.subject === undefined ? {} : { subject: edit.subject ?? draft.subject }),
            body: edit.body,
          }
        : draft;
  const struck = view.status === "discarded" || view.status === "closed";
  const sendDisabled = !canOperate || busy || block !== null;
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
      className="mb-3 gap-2 rounded-[20px] border border-border bg-card-alt px-3 pt-3.5 pb-2"
    >
      <DraftPreview maxHeight={props.composerMaxHeight} footerHeight={footerHeight}>
        <View className="flex-row items-start gap-2 px-1">
          <View className="pt-0.5">
            <SymbolView
              name={email ? "envelope" : "bubble.left"}
              size={15}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </View>
          <Text selectable className="min-w-0 flex-1 font-t3-bold text-[15px] text-foreground">
            {props.question}
          </Text>
        </View>
        <View className="gap-1 px-1">
          <View className="flex-row items-baseline gap-3">
            <Text className="w-14 font-sans text-xs text-foreground-muted">
              <T context="label on a Bot's email or message draft card: who gets it">To</T>
            </Text>
            <Text selectable className="min-w-0 flex-1 font-sans text-[15px] text-foreground">
              {shown.to}
            </Text>
          </View>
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
        <DraftBody body={shown.body} muted={struck} placement={placement} />
      </DraftPreview>
      <View
        className="gap-2"
        onLayout={
          placement === "composer"
            ? (event) => footerHeight.set(event.nativeEvent.layout.height)
            : undefined
        }
      >
        {open ? (
          <>
            {error === null ? <DraftBlockLine block={block} /> : null}
            {error === null ? null : (
              <Text className="px-1 font-sans text-xs text-warning-foreground">{error}</Text>
            )}
            {/* Above the message box the buttons keep to one row, so the footer always fits. */}
            <View
              className={cn(
                "flex-row items-center justify-end gap-2",
                placement === "feed" && "flex-wrap",
              )}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: !canOperate || busy }}
                disabled={!canOperate || busy}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setEditing(true);
                }}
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
                accessibilityState={{ disabled: !canOperate || busy }}
                disabled={!canOperate || busy}
                onPress={() => reply(NUKO_DRAFT_DISCARD_ANSWER)}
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
                onPress={() => reply(nukoDraftSendAnswer(draft, edit))}
                className={cn(
                  "min-h-11 shrink justify-center rounded-xl bg-primary px-4 active:opacity-70",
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
              draft={draft}
              edit={edit}
              block={block}
              onChange={setEdited}
              onClose={() => setEditing(false)}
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
              <T context="a Bot's draft card that Julio dismissed">Dismissed</T>
            )}
          </Text>
        ) : view.status === "unknown" ? null : (
          <>
            {view.status === "answered" && view.text !== "" ? (
              <Text selectable className="px-1 font-sans text-[15px] text-foreground">
                {view.text}
              </Text>
            ) : null}
            <DeliveryLine view={view} canOperate={canOperate} busy={busy} onSendAgain={sendAgain} />
          </>
        )}
      </View>
    </View>
  );
}
