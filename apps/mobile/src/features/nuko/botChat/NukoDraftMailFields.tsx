import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type NukoBotDraftAttachment,
  type NukoBotDraftMail,
  NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES,
} from "@t3tools/contracts/nuko/botChat";
import {
  nukoDraftAddressKey,
  nukoDraftAddressLabel,
  nukoDraftSplitAddresses,
  type NukoDraftMailEdit,
} from "@t3tools/shared/nuko/draftCard";
import * as Effect from "effect/Effect";
import { TextInputWrapper } from "expo-paste-input";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Menu } from "../../../components/ui/Menu";
import { useComposerCamera } from "../../threads/ComposerCamera";
import { uploadComposerAttachment } from "../../../lib/attachmentUpload";
import {
  convertPastedImagesToAttachments,
  pickComposerFiles,
  pickComposerMedia,
  type DraftComposerAttachment,
} from "../../../lib/composerImages";
import { cn } from "../../../lib/cn";
import { useNativePaste } from "../../../lib/useNativePaste";
import { loadResizeImageAttachments } from "../../../state/preferences";
import { useEnvironmentQuery } from "../../../state/query";
import { botChatEnvironment } from "./botChatState";

/** A file on the card: the Bot's, one the owner added that is still uploading, or one that failed. */
export type NukoDraftCardFile =
  | { readonly key: string; readonly status: "ready"; readonly attachment: NukoBotDraftAttachment }
  | {
      readonly key: string;
      readonly status: "uploading" | "failed";
      readonly name: string;
      readonly sizeBytes: number;
    };

export const nukoDraftFileSize = (bytes: number | undefined): string | null => {
  if (bytes === undefined) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const fileName = (file: NukoDraftCardFile) =>
  file.status === "ready" ? file.attachment.name : file.name;

/** Sends a file the owner added to his server, which holds it until the email goes out. */
export const uploadDraftAttachment = (
  environmentId: EnvironmentId,
  attachment: DraftComposerAttachment,
): Promise<string | null> =>
  Effect.runPromise(
    uploadComposerAttachment(environmentId, attachment).pipe(
      Effect.orElseSucceed(() => null as string | null),
    ),
  );

/** One labeled line of the card or the editor. */
function FieldRow(props: {
  readonly label: React.ReactNode;
  readonly children: React.ReactNode;
  readonly trailing?: React.ReactNode;
  readonly divided?: boolean;
}) {
  return (
    <View
      className={cn(
        "min-h-11 flex-row items-center gap-3",
        props.divided && "border-b border-border/60",
      )}
    >
      <Text className="w-14 font-sans text-xs text-foreground-muted">{props.label}</Text>
      <View className="min-w-0 flex-1 py-1.5">{props.children}</View>
      {props.trailing}
    </View>
  );
}

/** What a reply answers, one line. */
export function DraftContextLine(props: {
  readonly context: NonNullable<NukoBotDraftMail["context"]>;
}) {
  const { context } = props;
  const who = context.from ?? "";
  const subject = context.subject ?? "";
  return (
    <View className="flex-row items-center gap-1.5 px-1">
      <SymbolView
        name="arrow.uturn.backward"
        size={12}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
      <Text numberOfLines={1} className="min-w-0 flex-1 font-sans text-xs text-foreground-muted">
        {subject === "" ? (
          <T context="a Bot's email draft card: the sender of the mail this reply answers">
            Replying to <Var>{who}</Var>
          </T>
        ) : (
          <T context="a Bot's email draft card: the sender and subject of the mail this reply answers">
            Replying to <Var>{who}</Var>: <Var>{subject}</Var>
          </T>
        )}
      </Text>
    </View>
  );
}

const useRecipientLabels = () => {
  const gt = useGT();
  return {
    from: gt({ context: "label on a Bot's email draft card: the mailbox it goes from" })`From`,
    to: gt({ context: "label on a Bot's email draft card: who gets it" })`To`,
    cc: gt({ context: "label on a Bot's email draft card: copied recipients" })`Cc`,
    bcc: gt({ context: "label on a Bot's email draft card: blind-copied recipients" })`Bcc`,
  };
};

/** The mail fields as the card shows them: who it goes from and to. Full addresses, never a name alone. */
export function DraftMailRows(props: { readonly mail: NukoBotDraftMail; readonly muted: boolean }) {
  const labels = useRecipientLabels();
  const rows: Array<[string, ReadonlyArray<string>]> = [
    [labels.from, [props.mail.from.address]],
    [labels.to, props.mail.to],
    [labels.cc, props.mail.cc ?? []],
    [labels.bcc, props.mail.bcc ?? []],
  ];
  return (
    <View className="gap-1 px-1">
      {rows.map(([label, addresses]) =>
        addresses.length === 0 ? null : (
          <View key={label} className="flex-row items-baseline gap-3">
            <Text className="w-14 font-sans text-xs text-foreground-muted">{label}</Text>
            <Text
              selectable
              className={cn(
                "min-w-0 flex-1 font-sans text-[15px]",
                props.muted ? "text-foreground-muted" : "text-foreground",
              )}
            >
              {addresses.join(", ")}
            </Text>
          </View>
        ),
      )}
    </View>
  );
}

/** The files on the email, read-only or with a remove on each. */
export function DraftFileList(props: {
  readonly files: ReadonlyArray<NukoDraftCardFile>;
  readonly onRemove?: (key: string) => void;
}) {
  const gt = useGT();
  if (props.files.length === 0) return null;
  return (
    <View className="flex-row flex-wrap gap-2 px-1">
      {props.files.map((file) => {
        const name = fileName(file);
        const size = nukoDraftFileSize(
          file.status === "ready" ? file.attachment.sizeBytes : file.sizeBytes,
        );
        return (
          <View
            key={file.key}
            className={cn(
              "min-h-9 max-w-full flex-row items-center gap-1.5 rounded-xl border border-border pl-2.5",
              props.onRemove === undefined && "pr-2.5",
              file.status === "failed" && "border-warning-foreground/40",
            )}
          >
            <SymbolView
              name={file.status === "uploading" ? "arrow.up.circle" : "doc"}
              size={13}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text
              numberOfLines={1}
              className="min-w-0 shrink font-sans text-[14px] text-foreground"
            >
              {name}
            </Text>
            {file.status === "failed" ? (
              <Text className="font-sans text-xs text-warning-foreground">
                <T context="a Bot's email draft card: a file the owner added did not upload">
                  Not uploaded
                </T>
              </Text>
            ) : size === null ? null : (
              <Text className="font-sans text-xs text-foreground-muted">{size}</Text>
            )}
            {props.onRemove === undefined ? null : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt({
                  context: "a Bot's email draft card: remove a file",
                })`Remove ${{ name }}`}
                onPress={() => props.onRemove?.(file.key)}
                className="min-h-9 min-w-9 items-center justify-center"
              >
                <SymbolView
                  name="xmark"
                  size={11}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
              </Pressable>
            )}
          </View>
        );
      })}
    </View>
  );
}

export type NukoDraftRecipientField = "to" | "cc" | "bcc";

/** Addresses as chips, with contacts from the sending mailbox offered as the owner types. */
function RecipientField(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly mailboxId: string;
  readonly label: string;
  readonly addresses: ReadonlyArray<string>;
  readonly onChange: (addresses: ReadonlyArray<string>) => void;
  /** What is typed and not yet a chip; the sheet commits it on Done. */
  readonly text: string;
  readonly onTextChange: (text: string) => void;
}) {
  const gt = useGT();
  const { text, onTextChange: setText } = props;
  const [query, setQuery] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a debounce timer, so contacts are read once typing pauses
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 200);
    return () => clearTimeout(timer);
  }, [text]);
  const found = useEnvironmentQuery(
    query === ""
      ? null
      : botChatEnvironment.draftContacts({
          environmentId: props.environmentId,
          input: {
            threadId: props.botThreadId,
            questionId: props.questionId,
            mailboxId: props.mailboxId,
            query,
          },
        }),
  ).data?.contacts;
  const taken = new Set(props.addresses.map(nukoDraftAddressKey));
  const suggestions =
    text.trim() === ""
      ? []
      : (found ?? [])
          .filter((contact) => !taken.has(nukoDraftAddressKey(contact.address)))
          .slice(0, 4);
  const add = (addresses: ReadonlyArray<string>) => {
    const next = [...props.addresses];
    for (const address of addresses) {
      if (!next.some((kept) => nukoDraftAddressKey(kept) === nukoDraftAddressKey(address))) {
        next.push(address);
      }
    }
    props.onChange(next);
  };
  const commit = (value: string) => {
    const { addresses, rest } = nukoDraftSplitAddresses(value);
    if (addresses.length > 0) add(addresses);
    setText(rest);
  };
  return (
    <View className="gap-1">
      <View className="flex-row flex-wrap items-center gap-1.5">
        {props.addresses.map((address) => (
          <View
            key={address}
            className="max-w-full flex-row items-center rounded-lg bg-subtle pl-2"
          >
            <Text className="min-w-0 shrink font-sans text-[15px] text-foreground">
              {nukoDraftAddressLabel(address)}
              {nukoDraftAddressLabel(address) === address ? null : (
                <Text className="text-foreground-muted"> {nukoDraftAddressKey(address)}</Text>
              )}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt({
                context: "a Bot's email draft card: remove one recipient chip",
              })`Remove ${{ address }}`}
              onPress={() => props.onChange(props.addresses.filter((kept) => kept !== address))}
              className="min-h-9 min-w-9 items-center justify-center"
            >
              <SymbolView
                name="xmark"
                size={11}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          </View>
        ))}
        <TextInput
          accessibilityLabel={props.label}
          value={text}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="emailAddress"
          placeholder={
            props.addresses.length === 0
              ? gt({ context: "a Bot's email draft card: empty recipient field" })`Name or email`
              : undefined
          }
          onChangeText={(value) => (/[,;\n]/u.test(value) ? commit(value) : setText(value))}
          onSubmitEditing={() => commit(text)}
          onBlur={() => {
            if (text.trim() !== "") commit(text);
          }}
          className="min-w-24 flex-1 border-0 bg-transparent px-0 py-1 font-sans text-[15px]"
        />
      </View>
      {suggestions.map((contact) => (
        <Pressable
          key={contact.address}
          accessibilityRole="button"
          onPress={() => {
            add([contact.name === "" ? contact.address : `${contact.name} <${contact.address}>`]);
            setText("");
          }}
          className="min-h-11 justify-center rounded-xl px-2 active:bg-subtle"
        >
          <Text className="font-sans text-[15px] text-foreground">
            {contact.name || contact.address}
          </Text>
          {contact.name === "" ? null : (
            <Text className="font-sans text-xs text-foreground-muted">{contact.address}</Text>
          )}
        </Pressable>
      ))}
    </View>
  );
}

const ADD_FILE_ACTIONS = [
  { id: "photos", title: msg("Photo Library"), image: "photo" },
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "files", title: msg("Choose Files"), image: "folder" },
] as const;

/**
 * The mail fields in the editor sheet: From (a menu when the Bot may send from more than one
 * mailbox), To, Cc and Bcc behind one row until used, and the files with Add.
 */
export function DraftMailEditorFields(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly mail: NukoDraftMailEdit;
  /** A reply goes from its thread's mailbox, to the sender of the mail it answers. */
  readonly fromLocked: boolean;
  readonly files: ReadonlyArray<NukoDraftCardFile>;
  readonly onChange: (mail: NukoDraftMailEdit) => void;
  readonly pending: Readonly<Record<NukoDraftRecipientField, string>>;
  readonly onPendingChange: (field: NukoDraftRecipientField, text: string) => void;
  readonly onAddFiles: (
    attachments: ReadonlyArray<DraftComposerAttachment>,
    error: string | null,
  ) => void;
  readonly onRemoveFile: (key: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const labels = useRecipientLabels();
  const { camera, captureMedia } = useComposerCamera();
  const [copies, setCopies] = useState(
    props.mail.cc.length > 0 ||
      props.mail.bcc.length > 0 ||
      props.pending.cc !== "" ||
      props.pending.bcc !== "",
  );
  const mailboxes =
    useEnvironmentQuery(
      props.fromLocked
        ? null
        : botChatEnvironment.draftMailboxes({
            environmentId: props.environmentId,
            input: { threadId: props.botThreadId, questionId: props.questionId },
          }),
    ).data?.mailboxes ?? [];
  const recipient = {
    environmentId: props.environmentId,
    botThreadId: props.botThreadId,
    questionId: props.questionId,
    mailboxId: props.mail.from.mailboxId,
  };
  const pick = async (source: "photos" | "camera" | "files") => {
    // Part of a selection can fail (a file over the limit): the rest joins, and the error shows.
    const resizeImages = await loadResizeImageAttachments();
    const picked =
      source === "files"
        ? await pickComposerFiles({
            existingCount: 0,
            maxBytes: NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES,
            resizeImages,
          }).then((result) => ({ attachments: result.files, error: result.error }))
        : await pickComposerMedia({
            existingCount: 0,
            source: source === "camera" ? { captureMedia } : "library",
            resizeImages,
          });
    if (picked.attachments.length > 0 || picked.error !== null) {
      props.onAddFiles(picked.attachments, picked.error);
    }
  };
  const fromText = (
    <Text numberOfLines={1} className="font-sans text-[15px] text-foreground">
      {props.mail.from.address}
    </Text>
  );
  return (
    <View className="px-1">
      {camera}
      <FieldRow label={labels.from} divided>
        {props.fromLocked || mailboxes.length < 2 ? (
          fromText
        ) : (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={labels.from}
            actions={mailboxes.map((mailbox) => ({
              id: mailbox.mailboxId,
              title: mailbox.address,
              state: mailbox.mailboxId === props.mail.from.mailboxId ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              const picked = mailboxes.find((mailbox) => mailbox.mailboxId === nativeEvent.event);
              if (picked !== undefined) {
                props.onChange({
                  ...props.mail,
                  from: { mailboxId: picked.mailboxId, address: picked.address },
                });
              }
            }}
          >
            <View className="flex-row items-center gap-1">
              {fromText}
              <SymbolView
                name="chevron.down"
                size={11}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </View>
          </Menu>
        )}
      </FieldRow>
      <FieldRow
        label={labels.to}
        divided
        trailing={
          copies ? undefined : (
            <Pressable
              accessibilityRole="button"
              onPress={() => setCopies(true)}
              className="min-h-11 justify-center px-1"
            >
              <Text className="font-t3-bold text-[13px] text-foreground-muted">
                <T context="button on a Bot's email draft card: show the Cc and Bcc fields">
                  Cc and Bcc
                </T>
              </Text>
            </Pressable>
          )
        }
      >
        {props.fromLocked ? (
          // A reply goes to the sender of the mail it answers, as the mail service sends it.
          <Text selectable className="font-sans text-[15px] text-foreground">
            {props.mail.to.join(", ")}
          </Text>
        ) : (
          <RecipientField
            {...recipient}
            label={labels.to}
            addresses={props.mail.to}
            onChange={(to) => props.onChange({ ...props.mail, to })}
            text={props.pending.to}
            onTextChange={(text) => props.onPendingChange("to", text)}
          />
        )}
      </FieldRow>
      {copies ? (
        <>
          <FieldRow label={labels.cc} divided>
            <RecipientField
              {...recipient}
              label={labels.cc}
              addresses={props.mail.cc}
              onChange={(cc) => props.onChange({ ...props.mail, cc })}
              text={props.pending.cc}
              onTextChange={(text) => props.onPendingChange("cc", text)}
            />
          </FieldRow>
          <FieldRow label={labels.bcc} divided>
            <RecipientField
              {...recipient}
              label={labels.bcc}
              addresses={props.mail.bcc}
              onChange={(bcc) => props.onChange({ ...props.mail, bcc })}
              text={props.pending.bcc}
              onTextChange={(text) => props.onPendingChange("bcc", text)}
            />
          </FieldRow>
        </>
      ) : null}
      <View className="flex-row flex-wrap items-center gap-2 py-2">
        <DraftFileList files={props.files} onRemove={props.onRemoveFile} />
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={gt({
            context: "button on a Bot's email draft card: add files to the email",
          })`Attach`}
          actions={ADD_FILE_ACTIONS.map((action) => ({ ...action, title: m(action.title) }))}
          onPressAction={({ nativeEvent }) => {
            const id = nativeEvent.event;
            if (id === "photos" || id === "camera" || id === "files") void pick(id);
          }}
        >
          <View className="min-h-9 flex-row items-center gap-1.5 rounded-xl px-2.5">
            <SymbolView
              name="paperclip"
              size={13}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text className="font-t3-bold text-[14px] text-foreground-muted">
              <T context="button on a Bot's email draft card: add files to the email">Attach</T>
            </Text>
          </View>
        </Menu>
      </View>
    </View>
  );
}

/** The body field, which takes pasted images as files on the email. */
export function DraftBodyInput(props: {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (body: string) => void;
  /**
   * Present for an email Nuko sends: pasted images join its files. Called at once with the
   * conversion still running, so the card can hold Send until the images are in.
   */
  readonly onPasteImages?: (
    converting: Promise<{
      readonly attachments: ReadonlyArray<DraftComposerAttachment>;
      readonly error: string | null;
    }>,
  ) => void;
}) {
  const onPaste = useNativePaste((uris) => {
    props.onPasteImages?.(
      loadResizeImageAttachments().then((resizeImages) =>
        convertPastedImagesToAttachments({ uris, resizeImages }),
      ),
    );
  });
  return (
    <TextInputWrapper onPaste={onPaste} style={{ flex: 1, minHeight: 160 }}>
      <TextInput
        accessibilityLabel={props.label}
        multiline
        scrollEnabled
        textAlignVertical="top"
        value={props.value}
        onChangeText={props.onChangeText}
        className="min-h-0 flex-1"
      />
    </TextInputWrapper>
  );
}

/** Files over the mail service's limit, which the card refuses before uploading them. */
export const nukoDraftOversized = (files: ReadonlyArray<DraftComposerAttachment>) =>
  files.filter((file) => (file.sizeBytes ?? 0) > NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES);
