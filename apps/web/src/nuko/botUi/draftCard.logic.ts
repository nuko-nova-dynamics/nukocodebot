import {
  NUKO_BOT_DRAFT_BODY_MAX_CHARS,
  NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS,
  NUKO_DRAFT_DISCARD_OPTION,
  NUKO_DRAFT_SEND_OPTION,
  type NukoBotDraft,
  type NukoBotQuestion,
  type NukoBotQuestionAnswer,
} from "@t3tools/contracts";
import { nukoQuestionCardView } from "@t3tools/shared/nuko/chatCards";

/** What Julio can change on a draft card: the subject, when the draft has one, and the body. */
export interface NukoDraftEdit {
  readonly subject?: string;
  readonly body: string;
}

export type NukoDraftCardView =
  /** The card's state has not loaded: shown, but not answerable. */
  | { readonly status: "unknown" }
  | { readonly status: "open" }
  | {
      readonly status: "sent";
      /** The draft as Julio sent it. */
      readonly draft: NukoBotDraft;
      readonly edited: boolean;
      readonly delivery: "waiting" | "delivered" | "failed";
    }
  | { readonly status: "discarded"; readonly delivery: "waiting" | "delivered" | "failed" }
  /** Answered in his own words from the message box instead. */
  | {
      readonly status: "answered";
      readonly text: string;
      readonly delivery: "waiting" | "delivered" | "failed";
    }
  | { readonly status: "closed"; readonly by: "julio" | "bot"; readonly reason: string | null };

export const nukoDraftEditOf = (draft: NukoBotDraft): NukoDraftEdit =>
  draft.subject === undefined ? { body: draft.body } : { subject: draft.subject, body: draft.body };

/** The draft with Julio's edits; the kind and recipient never change. */
const nukoDraftWithEdit = (draft: NukoBotDraft, edit: NukoDraftEdit): NukoBotDraft => ({
  kind: draft.kind,
  to: draft.to,
  ...(draft.subject === undefined ? {} : { subject: edit.subject ?? draft.subject }),
  body: edit.body,
});

export const nukoDraftEdited = (draft: NukoBotDraft, edit: NukoDraftEdit): boolean => {
  const sent = nukoDraftWithEdit(draft, edit);
  return sent.subject !== draft.subject || sent.body !== draft.body;
};

/** Why Send is off for this edit, or null when it can go. */
export const nukoDraftSendBlock = (
  draft: NukoBotDraft,
  edit: NukoDraftEdit,
): "empty" | "too-long" | "subject-line" | null => {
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
  return null;
};

/** Send answers the card with the draft as Julio left it; the Bot sends that text. */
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
      edited: sent.subject !== draft.subject || sent.body !== draft.body,
      delivery: view.delivery,
    };
  }
  if (view.picked.includes(NUKO_DRAFT_DISCARD_OPTION)) {
    return { status: "discarded", delivery: view.delivery };
  }
  return { status: "answered", text: view.text ?? "", delivery: view.delivery };
}
