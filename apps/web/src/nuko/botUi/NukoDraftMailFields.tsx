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
} from "@t3tools/shared/nuko/draftCard";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  FileIcon,
  ImageIcon,
  PaperclipIcon,
  ReplyIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { botChatEnvironment } from "./state";

/** A file on the card: the Bot's, one the owner added that is still uploading, or one that failed. */
export type NukoDraftCardFile =
  | {
      readonly key: string;
      readonly status: "ready";
      readonly attachment: NukoBotDraftAttachment;
      readonly previewUrl?: string;
    }
  | {
      readonly key: string;
      readonly status: "uploading" | "failed";
      readonly name: string;
      readonly sizeBytes: number;
      readonly previewUrl?: string;
    };

const nukoDraftFileSize = (bytes: number | undefined): string | null => {
  if (bytes === undefined) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const fileName = (file: NukoDraftCardFile) =>
  file.status === "ready" ? file.attachment.name : file.name;
const isImageName = (name: string) => /\.(png|jpe?g|gif|webp|heic|avif)$/iu.test(name);

/** One labeled row of the card's header. */
export function DraftRow(props: {
  label: React.ReactNode;
  children: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-9 items-baseline gap-3 border-b border-border/50 py-1 last:border-b-0">
      <span className="w-12 shrink-0 text-xs text-muted-foreground">{props.label}</span>
      <div className="min-w-0 flex-1">{props.children}</div>
      {props.trailing === undefined ? null : <div className="shrink-0">{props.trailing}</div>}
    </div>
  );
}

/** What a reply answers, one line that opens to an excerpt of that mail. */
export function DraftContextLine(props: { context: NonNullable<NukoBotDraftMail["context"]> }) {
  const [open, setOpen] = useState(false);
  const { context } = props;
  const who = context.from ?? "";
  const subject = context.subject ?? "";
  const hasMore = (context.excerpt ?? "") !== "" || (context.sentAt ?? "") !== "";
  const name = <strong className="font-medium text-foreground">{who}</strong>;
  const line =
    subject === "" ? (
      <T context="a Bot's email draft card: the sender of the mail this reply answers">
        Replying to <Var>{name}</Var>
      </T>
    ) : (
      <T context="a Bot's email draft card: the sender and subject of the mail this reply answers">
        Replying to <Var>{name}</Var>: <Var>{subject}</Var>
      </T>
    );
  return (
    <div className="text-xs text-muted-foreground">
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
        aria-expanded={hasMore ? open : undefined}
        disabled={!hasMore}
        onClick={() => setOpen(!open)}
      >
        <ReplyIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{line}</span>
        {hasMore ? (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150",
              open && "rotate-180",
            )}
          />
        ) : null}
      </button>
      {open ? (
        <div className="mt-1 ms-5 rounded-lg bg-muted/50 px-3 py-2 whitespace-pre-wrap text-foreground/80">
          {context.sentAt ? <p className="mb-1 text-muted-foreground">{context.sentAt}</p> : null}
          {context.excerpt}
        </div>
      ) : null}
    </div>
  );
}

/** The mailbox it goes from: a picker when the Bot may send from more than one. */
export function DraftFromField(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  from: NukoBotDraftMail["from"];
  /** A reply goes from the mailbox its thread is in. */
  locked: boolean;
  disabled: boolean;
  onChange: (from: NukoBotDraftMail["from"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const listed = useEnvironmentQuery(
    props.locked
      ? null
      : botChatEnvironment.draftMailboxes({
          environmentId: props.environmentId,
          input: { threadId: props.botThreadId, questionId: props.questionId },
        }),
    m,
  ).data?.mailboxes;
  const mailboxes = listed ?? [];
  if (props.locked || mailboxes.length < 2) {
    return (
      <span className="block truncate py-1 text-sm text-foreground">{props.from.address}</span>
    );
  }
  return (
    <Select
      value={props.from.mailboxId}
      disabled={props.disabled}
      onValueChange={(mailboxId) => {
        const picked = mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId);
        if (picked !== undefined)
          props.onChange({ mailboxId: picked.mailboxId, address: picked.address });
      }}
    >
      <SelectTrigger
        size="sm"
        variant="ghost"
        className="-ms-2.5 w-auto max-w-full"
        aria-label={gt({ context: "a Bot's email draft card: the mailbox it sends from" })`From`}
      >
        <SelectValue>
          {(mailboxId: string) =>
            mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId)?.address ??
            props.from.address
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {mailboxes.map((mailbox) => (
          <SelectItem key={mailbox.mailboxId} value={mailbox.mailboxId}>
            {mailbox.address}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** Addresses as chips, with contacts from the sending mailbox offered as the owner types. */
export function DraftRecipientField(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  mailboxId: string;
  label: string;
  addresses: ReadonlyArray<string>;
  text: string;
  disabled: boolean;
  onChange: (addresses: ReadonlyArray<string>) => void;
  onText: (text: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const listId = useId();
  const { text, onText: setText } = props;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const [invalid, setInvalid] = useState(() => nukoDraftSplitAddresses(props.text).rest !== "");
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a debounce timer, so contacts are read once typing pauses
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 200);
    return () => clearTimeout(timer);
  }, [text]);
  const found = useEnvironmentQuery(
    query === "" || props.disabled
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
    m,
  ).data?.contacts;
  const taken = new Set(props.addresses.map(nukoDraftAddressKey));
  const suggestions = (found ?? [])
    .filter((contact) => !taken.has(nukoDraftAddressKey(contact.address)))
    .slice(0, 6);
  const open = focused && text.trim() !== "" && suggestions.length > 0;

  const add = (addresses: ReadonlyArray<string>) => {
    const next = [...props.addresses];
    for (const address of addresses) {
      if (!next.some((kept) => nukoDraftAddressKey(kept) === nukoDraftAddressKey(address))) {
        next.push(address);
      }
    }
    props.onChange(next);
  };
  /** Commits what is typed; text that is not an address stays in the box, marked. */
  const commit = (value: string) => {
    const { addresses, rest } = nukoDraftSplitAddresses(value);
    if (addresses.length > 0) add(addresses);
    setText(rest);
    setInvalid(rest !== "");
    return rest === "";
  };
  const pick = (contact: { name: string; address: string }) => {
    add([contact.name === "" ? contact.address : `${contact.name} <${contact.address}>`]);
    setText("");
    setInvalid(false);
    setActive(0);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (
          !next &&
          details.reason === "outside-press" &&
          details.event.target instanceof Node &&
          fieldRef.current?.contains(details.event.target)
        ) {
          details.cancel();
          return;
        }
        if (!next) setFocused(false);
      }}
      modal={false}
    >
      <div ref={fieldRef} className="relative">
        <div
          className="flex min-h-7 flex-wrap items-center gap-1"
          onClick={() => inputRef.current?.focus()}
        >
          {props.addresses.map((address) => (
            <span
              key={address}
              className="inline-flex min-h-6 max-w-full items-center gap-0.5 rounded-md bg-muted py-0.5 ps-2 pe-0.5 text-sm text-foreground"
            >
              <span className="min-w-0 wrap-anywhere">
                {nukoDraftAddressLabel(address)}
                {/* A name alone could hide where the mail goes, so the address shows too. */}
                {nukoDraftAddressLabel(address) === address ? null : (
                  <span className="text-muted-foreground"> {nukoDraftAddressKey(address)}</span>
                )}
              </span>
              <button
                type="button"
                disabled={props.disabled}
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
                aria-label={gt({
                  context: "a Bot's email draft card: remove one recipient chip",
                })`Remove ${{ address }}`}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onChange(props.addresses.filter((kept) => kept !== address));
                }}
              >
                <XIcon aria-hidden className="size-3" />
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            value={text}
            disabled={props.disabled}
            aria-label={props.label}
            aria-invalid={invalid || undefined}
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            autoComplete="off"
            spellCheck={false}
            className={cn(
              "flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder",
              // Idle beside chips it takes no room; a click on the row focuses it.
              focused || text !== "" || props.addresses.length === 0
                ? "h-6 min-w-16"
                : "h-0 w-0 min-w-0",
              invalid &&
                "text-destructive-foreground underline decoration-wavy decoration-destructive/60",
            )}
            placeholder={
              props.addresses.length === 0
                ? gt({ context: "a Bot's email draft card: empty recipient field" })`Name or email`
                : undefined
            }
            onChange={(event) => {
              setInvalid(false);
              const value = event.target.value;
              // A paste or a typed comma ends an address.
              if (/[,;\n]/u.test(value)) commit(value);
              else setText(value);
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              if (text.trim() !== "") commit(text);
            }}
            onKeyDown={(event) => {
              if (open && event.key === "ArrowDown") {
                event.preventDefault();
                setActive((active + 1) % suggestions.length);
              } else if (open && event.key === "ArrowUp") {
                event.preventDefault();
                setActive((active - 1 + suggestions.length) % suggestions.length);
              } else if (event.key === "Enter" || event.key === "Tab") {
                if (open && suggestions[active] !== undefined) {
                  event.preventDefault();
                  pick(suggestions[active]);
                } else if (text.trim() !== "") {
                  if (!commit(text) || event.key === "Enter") event.preventDefault();
                }
              } else if (event.key === "Backspace" && text === "" && props.addresses.length > 0) {
                props.onChange(props.addresses.slice(0, -1));
              } else if (event.key === "Escape" && open) {
                event.preventDefault();
                setFocused(false);
              }
            }}
          />
        </div>
      </div>
      <PopoverPopup
        anchor={fieldRef}
        side="bottom"
        align="start"
        sideOffset={4}
        padding="none"
        initialFocus={false}
        finalFocus={false}
        collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
        style={{ width: "var(--anchor-width)" }}
      >
        <ul
          id={listId}
          role="listbox"
          className="max-h-60 overflow-y-auto rounded-lg border border-border bg-popover p-1"
        >
          {suggestions.map((contact, index) => (
            <li
              key={contact.address}
              role="option"
              aria-selected={index === active}
              className={cn(
                "flex cursor-pointer flex-col rounded-md px-2 py-1.5",
                index === active ? "bg-accent text-accent-foreground" : "text-foreground",
              )}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(contact);
              }}
              onMouseEnter={() => setActive(index)}
            >
              <span className="truncate text-sm">{contact.name || contact.address}</span>
              {contact.name === "" ? null : (
                <span className="truncate text-xs text-muted-foreground">{contact.address}</span>
              )}
            </li>
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

/** The files on the email: the Bot's and the owner's, with Attach and a remove on each. */
export function DraftFileTray(props: {
  files: ReadonlyArray<NukoDraftCardFile>;
  editable: boolean;
  onAdd: (files: ReadonlyArray<File>) => void;
  onRemove: (key: string) => void;
}) {
  const gt = useGT();
  const pickerRef = useRef<HTMLInputElement>(null);
  if (!props.editable && props.files.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {props.files.map((file) => {
        const name = fileName(file);
        const size =
          file.status === "ready"
            ? nukoDraftFileSize(file.attachment.sizeBytes)
            : nukoDraftFileSize(file.sizeBytes);
        const Icon = isImageName(name) ? ImageIcon : FileIcon;
        return (
          <span
            key={file.key}
            className={cn(
              "inline-flex h-8 max-w-64 items-center gap-1.5 rounded-lg border border-border/70 ps-1.5 pe-1 text-sm",
              file.status === "failed" && "border-destructive/40 text-destructive-foreground",
            )}
          >
            {file.previewUrl ? (
              <img src={file.previewUrl} alt="" className="size-6 shrink-0 rounded object-cover" />
            ) : file.status === "uploading" ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : (
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 truncate">{name}</span>
            {file.status === "failed" ? (
              <span className="shrink-0 text-xs">
                <T context="a Bot's email draft card: a file the owner added did not upload">
                  Not uploaded
                </T>
              </span>
            ) : size === null ? null : (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{size}</span>
            )}
            {props.editable ? (
              <button
                type="button"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                aria-label={gt({
                  context: "a Bot's email draft card: remove a file",
                })`Remove ${{ name }}`}
                onClick={() => props.onRemove(file.key)}
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            ) : null}
          </span>
        );
      })}
      {props.editable ? (
        <>
          <Button size="xs" variant="ghost-muted" onClick={() => pickerRef.current?.click()}>
            <PaperclipIcon aria-hidden />
            <T context="button on a Bot's email draft card: add files to the email">Attach</T>
          </Button>
          <input
            ref={pickerRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              const picked = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (picked.length > 0) props.onAdd(picked);
            }}
          />
        </>
      ) : null}
    </div>
  );
}

/** Files over the mail service's limit, which the card refuses before uploading them. */
export const nukoDraftOversized = (files: ReadonlyArray<File>) =>
  files.filter((file) => file.size > NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES).map((file) => file.name);
