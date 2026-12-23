import {
  NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES,
  NUKO_BOT_DRAFT_ATTACHMENTS_MAX,
  NUKO_BOT_DRAFT_BODY_MAX_CHARS,
  NUKO_BOT_DRAFT_RECIPIENTS_MAX,
  NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS,
  NUKO_DRAFT_DISCARD_OPTION,
  NUKO_DRAFT_SEND_OPTION,
  type NukoBotDraft,
  type NukoBotDraftAttachment,
  type NukoBotDraftMail,
  type NukoBotDraftMailState,
  type NukoBotQuestion,
  type NukoBotQuestionAnswer,
} from "@t3tools/contracts";
import { nukoQuestionCardView } from "./chatCards.ts";

/** The mail fields the owner can change on an email the server sends: never what it replies to. */
export interface NukoDraftMailEdit {
  readonly from: NukoBotDraftMail["from"];
  readonly to: ReadonlyArray<string>;
  readonly cc: ReadonlyArray<string>;
  readonly bcc: ReadonlyArray<string>;
  readonly attachments: ReadonlyArray<NukoBotDraftAttachment>;
}

/** What the owner can change on a draft card: the subject, when the draft has one, the body, and the mail fields. */
export interface NukoDraftEdit {
  readonly subject?: string;
  readonly body: string;
  readonly mail?: NukoDraftMailEdit;
}

export type NukoDraftCardView =
  /** The card's state has not loaded: shown, but not answerable. */
  | { readonly status: "unknown" }
  | { readonly status: "open" }
  | {
      readonly status: "sent";
      /** The draft as the owner sent it. */
      readonly draft: NukoBotDraft;
      readonly edited: boolean;
      readonly delivery: "waiting" | "delivered" | "failed";
      /** Where an email the server sends stands in Behest; null when the Bot sends it. */
      readonly mail: NukoBotDraftMailState | null;
    }
  | { readonly status: "discarded"; readonly delivery: "waiting" | "delivered" | "failed" }
  /** Answered in his own words from the message box instead. */
  | {
      readonly status: "answered";
      readonly text: string;
      readonly delivery: "waiting" | "delivered" | "failed";
    }
  | { readonly status: "closed"; readonly by: "owner" | "bot"; readonly reason: string | null };

// A bare address, or a display name and the address in angle brackets.
const BARE_ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/u;
const NAMED_ADDRESS = /^(.*?)\s*<([^<>]+)>$/u;

/** An address the owner typed or picked, as it goes out: `a@b.c` or `Name <a@b.c>`; null if it is not one. */
export function nukoDraftAddress(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 3 || trimmed.length > 320 || /[\r\n]/u.test(trimmed)) return null;
  const named = NAMED_ADDRESS.exec(trimmed);
  if (named === null) return BARE_ADDRESS.test(trimmed) ? trimmed : null;
  const address = named[2]!.trim();
  if (!BARE_ADDRESS.test(address)) return null;
  const name = named[1]!.trim().replace(/^"(.*)"$/u, "$1");
  return name === "" ? address : `${name} <${address}>`;
}

/** The bare address of `Name <a@b.c>` or `a@b.c`, lowercased, to tell duplicates apart. */
export const nukoDraftAddressKey = (address: string): string =>
  (NAMED_ADDRESS.exec(address.trim())?.[2] ?? address).trim().toLowerCase();

/** The display name of `Name <a@b.c>`, or the address itself. */
export const nukoDraftAddressLabel = (address: string): string => {
  const named = NAMED_ADDRESS.exec(address.trim());
  return named === null || named[1]!.trim() === "" ? address.trim() : named[1]!.trim();
};

/**
 * What the owner pasted or typed into a recipient field, split at commas, semicolons and line
 * breaks: the addresses it holds, and the text that is not one.
 */
export function nukoDraftSplitAddresses(text: string): {
  readonly addresses: ReadonlyArray<string>;
  readonly rest: string;
} {
  const addresses: string[] = [];
  const rest: string[] = [];
  for (const part of text.split(/[,;\r\n]+/u)) {
    if (part.trim() === "") continue;
    const address = nukoDraftAddress(part);
    if (address === null) rest.push(part.trim());
    else addresses.push(address);
  }
  return { addresses, rest: rest.join(", ") };
}

export function nukoDraftWithTyped(
  addresses: ReadonlyArray<string>,
  text: string,
): ReadonlyArray<string> {
  const { addresses: typed, rest } = nukoDraftSplitAddresses(text);
  const taken = new Set(addresses.map(nukoDraftAddressKey));
  return [
    ...addresses,
    ...typed.filter((address) => !taken.has(nukoDraftAddressKey(address))),
    ...(rest === "" ? [] : [rest]),
  ];
}

const TO_LINE_MAX = 480;

/** The one-line `to` of an email the server sends, for apps that show only it. */
export function nukoDraftToLine(mail: Pick<NukoDraftMailEdit, "to" | "cc" | "bcc">): string {
  const parts =
    mail.to.length > 0
      ? [...mail.to]
      : mail.cc.length > 0
        ? mail.cc.map((address) => `Cc: ${address}`)
        : mail.bcc.map((address) => `Bcc: ${address}`);
  let line = "";
  for (const [index, part] of parts.entries()) {
    const next = line === "" ? part : `${line}, ${part}`;
    const more = parts.length - index;
    if (next.length > TO_LINE_MAX) return `${line} and ${more} more`;
    line = next;
  }
  return line === "" ? "(no recipient)" : line;
}

const mailEditOf = (mail: NukoBotDraftMail): NukoDraftMailEdit => ({
  from: mail.from,
  to: mail.to,
  cc: mail.cc ?? [],
  bcc: mail.bcc ?? [],
  attachments: mail.attachments ?? [],
});

export const nukoDraftEditOf = (draft: NukoBotDraft): NukoDraftEdit => ({
  ...(draft.subject === undefined ? {} : { subject: draft.subject }),
  body: draft.body,
  ...(draft.mail === undefined ? {} : { mail: mailEditOf(draft.mail) }),
});

/** The mail fields with the owner's edits; what it replies to never changes. */
const mailWithEdit = (mail: NukoBotDraftMail, edit: NukoDraftMailEdit): NukoBotDraftMail => ({
  from: edit.from,
  to: [...edit.to],
  ...(edit.cc.length === 0 ? {} : { cc: [...edit.cc] }),
  ...(edit.bcc.length === 0 ? {} : { bcc: [...edit.bcc] }),
  ...(edit.attachments.length === 0 ? {} : { attachments: [...edit.attachments] }),
  ...(mail.context === undefined ? {} : { context: mail.context }),
});

/** The draft with the owner's edits. Without mail fields, the kind and recipient never change. */
export const nukoDraftWithEdit = (draft: NukoBotDraft, edit: NukoDraftEdit): NukoBotDraft => {
  const mail =
    draft.mail === undefined
      ? undefined
      : mailWithEdit(draft.mail, edit.mail ?? mailEditOf(draft.mail));
  return {
    kind: draft.kind,
    to: mail === undefined ? draft.to : nukoDraftToLine(mailEditOf(mail)),
    ...(draft.from === undefined ? {} : { from: draft.from }),
    ...(draft.subject === undefined ? {} : { subject: edit.subject ?? draft.subject }),
    body: edit.body,
    ...(mail === undefined ? {} : { mail }),
  };
};

/** Whether two mail field sets hold the same values, in the same order. */
export const nukoDraftSameMail = (
  left: NukoBotDraftMail | undefined,
  right: NukoBotDraftMail | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right;
  return JSON.stringify(mailEditOf(left)) === JSON.stringify(mailEditOf(right));
};

const differs = (sent: NukoBotDraft, draft: NukoBotDraft) =>
  sent.subject !== draft.subject ||
  sent.body !== draft.body ||
  !nukoDraftSameMail(sent.mail, draft.mail);

export const nukoDraftEdited = (draft: NukoBotDraft, edit: NukoDraftEdit): boolean =>
  differs(nukoDraftWithEdit(draft, edit), draft);

export type NukoDraftSendBlock =
  | "empty"
  | "too-long"
  | "subject-line"
  | "no-recipient"
  | "bad-address"
  | "too-many-recipients"
  | "too-many-files"
  | "file-too-big";

/** Why Send is off for this edit, or null when it can go. */
export const nukoDraftSendBlock = (
  draft: NukoBotDraft,
  edit: NukoDraftEdit,
): NukoDraftSendBlock | null => {
  if (edit.body.trim() === "") return "empty";
  if (edit.body.length > NUKO_BOT_DRAFT_BODY_MAX_CHARS) return "too-long";
  if (draft.subject !== undefined) {
    const subject = edit.subject ?? draft.subject;
    if (
      subject.length > NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS ||
      /[\r\n\u0085\u2028\u2029]/u.test(subject)
    ) {
      return "subject-line";
    }
  }
  const mail = draft.mail === undefined ? undefined : (edit.mail ?? mailEditOf(draft.mail));
  if (mail !== undefined) {
    const lists = [mail.to, mail.cc, mail.bcc];
    if (lists.every((list) => list.length === 0)) return "no-recipient";
    if (lists.some((list) => list.length > NUKO_BOT_DRAFT_RECIPIENTS_MAX)) {
      return "too-many-recipients";
    }
    if (lists.some((list) => list.some((address) => nukoDraftAddress(address) !== address))) {
      return "bad-address";
    }
    if (mail.attachments.length > NUKO_BOT_DRAFT_ATTACHMENTS_MAX) return "too-many-files";
    if (
      mail.attachments.some((file) => (file.sizeBytes ?? 0) > NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES)
    ) {
      return "file-too-big";
    }
  }
  return null;
};

/** Send answers the card with the draft as the owner left it; the server or the Bot sends that. */
export const nukoDraftSendAnswer = (
  draft: NukoBotDraft,
  edit: NukoDraftEdit,
): NukoBotQuestionAnswer => ({
  option: NUKO_DRAFT_SEND_OPTION,
  draft: nukoDraftWithEdit(draft, edit),
});

export const NUKO_DRAFT_DISCARD_ANSWER: NukoBotQuestionAnswer = {
  option: NUKO_DRAFT_DISCARD_OPTION,
};

/** A draft card's state, from the card as the server lists it. */
export function nukoDraftCardView(
  question: NukoBotQuestion | undefined,
  draft: NukoBotDraft,
): NukoDraftCardView {
  const view = nukoQuestionCardView(question);
  if (view.status !== "answered") return view;
  if (view.picked.includes(NUKO_DRAFT_SEND_OPTION)) {
    const sent = question?.sentDraft ?? draft;
    return {
      status: "sent",
      draft: sent,
      edited: differs(sent, draft),
      delivery: view.delivery,
      mail: question?.mail ?? null,
    };
  }
  if (view.picked.includes(NUKO_DRAFT_DISCARD_OPTION)) {
    return { status: "discarded", delivery: view.delivery };
  }
  return { status: "answered", text: view.text ?? "", delivery: view.delivery };
}

export function nukoDraftEditOnScreen(
  edit: NukoDraftEdit,
  typed: Readonly<Record<"to" | "cc" | "bcc", string>>,
  attachments: ReadonlyArray<NukoBotDraftAttachment>,
): NukoDraftEdit {
  if (edit.mail === undefined) return edit;
  return {
    ...edit,
    mail: {
      ...edit.mail,
      to: nukoDraftWithTyped(edit.mail.to, typed.to),
      cc: nukoDraftWithTyped(edit.mail.cc, typed.cc),
      bcc: nukoDraftWithTyped(edit.mail.bcc, typed.bcc),
      attachments,
    },
  };
}

export interface NukoTextPart {
  readonly text: string;
  readonly changed: boolean;
}

const WORDS = /\s+|[^\s]+/gu;
const COMPARED_MAX = 4_000_000;

export function nukoChangedWords(before: string, after: string): ReadonlyArray<NukoTextPart> {
  const old = before.match(WORDS) ?? [];
  const now = after.match(WORDS) ?? [];
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let end = 0;
  while (
    end < old.length - start &&
    end < now.length - start &&
    old[old.length - 1 - end] === now[now.length - 1 - end]
  )
    end += 1;
  const left = old.slice(start, old.length - end);
  const right = now.slice(start, now.length - end);
  const kept = new Set<number>();
  if (left.length * right.length <= COMPARED_MAX) {
    const width = right.length + 1;
    const same = new Uint32Array((left.length + 1) * width);
    for (let i = left.length - 1; i >= 0; i -= 1)
      for (let j = right.length - 1; j >= 0; j -= 1)
        same[i * width + j] =
          left[i] === right[j]
            ? same[(i + 1) * width + j + 1]! + 1
            : Math.max(same[(i + 1) * width + j]!, same[i * width + j + 1]!);
    for (let i = 0, j = 0; i < left.length && j < right.length;) {
      if (left[i] === right[j]) {
        kept.add(j);
        i += 1;
        j += 1;
      } else if (same[(i + 1) * width + j]! >= same[i * width + j + 1]!) i += 1;
      else j += 1;
    }
  }
  const parts: Array<NukoTextPart> = [];
  const add = (text: string, changed: boolean) => {
    const last = parts.at(-1);
    if (last?.changed === changed) parts[parts.length - 1] = { text: last.text + text, changed };
    else if (text !== "") parts.push({ text, changed });
  };
  add(now.slice(0, start).join(""), false);
  for (const [index, word] of right.entries())
    add(word, !kept.has(index) && (word.trim() !== "" || parts.at(-1)?.changed === true));
  add(now.slice(now.length - end).join(""), false);
  return parts;
}

export type NukoDraftField = "from" | "to" | "cc" | "bcc" | "subject" | "files";

export function nukoChangedDraftFields(
  before: NukoBotDraft,
  after: NukoBotDraft,
): ReadonlySet<NukoDraftField> {
  const fields = (draft: NukoBotDraft): Readonly<Record<NukoDraftField, unknown>> => ({
    from: draft.mail?.from.address ?? draft.from,
    to: draft.mail?.to ?? draft.to,
    cc: draft.mail?.cc ?? [],
    bcc: draft.mail?.bcc ?? [],
    subject: draft.subject,
    files: (draft.mail?.attachments ?? []).map(({ name, file }) => ({ name, file })),
  });
  const [old, now] = [fields(before), fields(after)];
  return new Set(
    (Object.keys(now) as Array<NukoDraftField>).filter(
      (field) => JSON.stringify(old[field]) !== JSON.stringify(now[field]),
    ),
  );
}
