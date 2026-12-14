// oxlint-disable effecttsgo/node-builtin-import -- Reads a file the owner added on a card from the attachment store.
/**
 * Emails a Bot drafts on a question card go out through Behest from this server, not from the
 * Bot: when the owner presses Send, the server saves the draft as he left it in the mailbox and sends
 * that draft, signed with an owner instruction for that Send. The Bot never holds the text again,
 * so what he approved is what goes, and a send that Behest did not answer is never repeated.
 */
import * as NodeFSP from "node:fs/promises";

import {
  NukoBotChatError,
  type NukoBotDraft,
  type NukoBotDraftAttachment,
  type NukoDraftContacts,
  type NukoDraftMailboxes,
  type ThreadId,
} from "@t3tools/contracts";
import { nukoDraftAddressKey } from "@t3tools/shared/nuko/draftCard";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ownerWords } from "../owner.ts";
import { recordOrEmpty } from "../records.ts";
import { BEHEST_HOST, findBehestServer } from "../watchers/sources.ts";
import { loadOwnerInstructionKey } from "./ownerInstruction.ts";

const OWNER_INSTRUCTION_HEADER = "x-postmaster-owner-instruction";
const CALL_TIMEOUT = "30 seconds";
/** Behest's own limits for a file carried inside the action; larger ones go to an upload link. */
const INLINE_LIMIT = 256 * 1024;
const INLINE_TOTAL = 1024 * 1024;

/** The Behest API a Bot's agent token reaches. */
interface BehestEndpoint {
  readonly apiBase: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Only Behest itself is sent the owner's words. */
  readonly official: boolean;
}

/**
 * One step of a Send in Behest. `unreachable`: no answer, so it may or may not have happened;
 * `refused`: Behest answered and it did not happen.
 */
export type NukoMailStep =
  | { readonly kind: "done"; readonly id: string | null }
  | { readonly kind: "held"; readonly heldId: string | null; readonly reason: string }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "unreachable"; readonly reason: string };

/** The email's files as Behest takes them, uploaded and ready to send. */
export type NukoMailFiles = ReadonlyArray<Record<string, unknown>>;

/** What the delivery of a draft card's answer asks of Behest. */
export interface NukoDraftMailPort {
  /** Uploads the email's files to Behest. Nothing is sent, so this may be tried again. */
  readonly prepare: (
    botThreadId: ThreadId,
    questionId: string,
    draft: NukoBotDraft,
  ) => Effect.Effect<{ readonly kind: "ready"; readonly files: NukoMailFiles } | NukoMailStep>;
  /**
   * Sends the email in one action, never twice: a new email with `send`, a reply with `reply`
   * to the message the card pinned, which Behest quotes and answers whatever arrived since.
   */
  readonly send: (
    botThreadId: ThreadId,
    questionId: string,
    draft: NukoBotDraft,
    files: NukoMailFiles,
  ) => Effect.Effect<NukoMailStep>;
}

/** The message a reply answers, as Behest holds it when the card is made. */
export interface NukoPinnedReply {
  readonly mailbox: { readonly mailboxId: string; readonly address: string };
  readonly messageId: string;
  /** Who Behest's reply goes to, worked out from the message as Behest does. */
  readonly to: ReadonlyArray<string>;
  readonly from: string;
  readonly subject: string;
  readonly sentAt: string;
  readonly excerpt: string;
}

type Answer =
  | { readonly kind: "ok"; readonly body: Record<string, unknown> }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "unreachable"; readonly reason: string };

const text = (value: unknown) => (typeof value === "string" ? value : "");

const fail = (message: string) => new NukoBotChatError({ message });

const behestRequest = Effect.fn("NukoDraftMail.request")(
  function* (endpoint: BehestEndpoint, request: HttpClientRequest.HttpClientRequest) {
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* http
      .execute(
        request.pipe(HttpClientRequest.setHeaders(endpoint.headers), HttpClientRequest.acceptJson),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.option,
      );
    if (Option.isNone(response)) {
      return { kind: "unreachable", reason: "Behest could not be reached." } satisfies Answer;
    }
    const status = response.value.status;
    const body = recordOrEmpty(
      yield* response.value.json.pipe(Effect.orElseSucceed(() => ({}) as unknown)),
    );
    if (status >= 200 && status < 300) return { kind: "ok", body } satisfies Answer;
    const message = text(recordOrEmpty(body.error).message) || `Behest answered ${status}.`;
    // A server or provider error may come after the mail went out; a 4xx is a plain no.
    if (status >= 500 && status !== 501) {
      return { kind: "unreachable", reason: message } satisfies Answer;
    }
    return { kind: "refused", reason: message } satisfies Answer;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: CALL_TIMEOUT,
    orElse: () =>
      Effect.succeed({
        kind: "unreachable",
        reason: "Behest did not answer within 30 seconds.",
      } satisfies Answer),
  }),
);

const stepOf = (answer: Answer, idKey: string): NukoMailStep => {
  if (answer.kind !== "ok") return answer;
  const status = text(answer.body.status);
  const message = text(answer.body.message);
  switch (status) {
    case "executed": {
      const id = text(recordOrEmpty(answer.body.result)[idKey]);
      return { kind: "done", id: id === "" ? null : id };
    }
    case "held":
      return {
        kind: "held",
        heldId: text(answer.body.heldId) || null,
        reason: message || "Behest holds it for an approval.",
      };
    case "refused":
    case "throttled":
      return { kind: "refused", reason: message || `Behest ${status} it.` };
    default:
      return { kind: "unreachable", reason: "Behest's answer could not be read." };
  }
};

/** A file as Behest's action takes it: its bytes inline, or the key of an upload. */
type ActionFile = Record<string, unknown>;

class FileProblem {
  readonly reason: string;
  readonly unreachable: boolean;
  constructor(reason: string, unreachable: boolean) {
    this.reason = reason;
    this.unreachable = unreachable;
  }
}

export class NukoDraftMail extends Context.Service<
  NukoDraftMail,
  {
    /** The mailboxes the Bot's Behest agent may send from. */
    readonly mailboxes: (
      botThreadId: ThreadId,
    ) => Effect.Effect<NukoDraftMailboxes, NukoBotChatError>;
    readonly contacts: (
      botThreadId: ThreadId,
      mailboxId: string,
      query: string,
    ) => Effect.Effect<NukoDraftContacts, NukoBotChatError>;
    /** The mailbox a Bot names as From, checked with Behest; the error says why it cannot be used. */
    readonly fromMailbox: (
      botThreadId: ThreadId,
      mailboxId: string,
    ) => Effect.Effect<{ readonly mailboxId: string; readonly address: string }, string>;
    /** The latest message of a thread a reply answers, read from Behest, with its mailbox. */
    readonly pinReply: (
      botThreadId: ThreadId,
      threadId: string,
    ) => Effect.Effect<NukoPinnedReply, string>;
    /** Whether the Bot has a Behest server Nuko can send through. */
    readonly available: (botThreadId: ThreadId) => Effect.Effect<boolean>;
    readonly port: NukoDraftMailPort;
  }
>()("t3/nuko/behest/draftMail/NukoDraftMail") {}

export const make = Effect.gen(function* () {
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const http = yield* HttpClient.HttpClient;
  const withHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    Effect.provideService(effect, HttpClient.HttpClient, http);

  /** The Bot's own Behest server while its session runs, else the one saved for every Bot. */
  const endpointOf = Effect.fn("NukoDraftMail.endpoint")(function* (botThreadId: ThreadId) {
    const session = Option.isNone(sessions) ? undefined : yield* sessions.value.read(botThreadId);
    const upstream = session?.nukoBehestUpstream;
    if (upstream !== undefined) {
      const url = new URL(upstream.url);
      return {
        apiBase: `${url.origin}/api`,
        headers: { ...upstream.headers, authorization: upstream.authorization },
        official: url.protocol === "https:" && url.hostname === BEHEST_HOST,
      } satisfies BehestEndpoint;
    }
    if (Option.isNone(settings)) return null;
    const current = yield* settings.value.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return null;
    const found = findBehestServer(
      Object.entries(current.value.mcpServers).map(([name, server]) => ({
        name,
        transport: server.transport,
      })),
    );
    if (found === null) return null;
    return {
      apiBase: `${found.url.origin}/api`,
      headers: { authorization: found.authorization },
      official: found.url.protocol === "https:" && found.url.hostname === BEHEST_HOST,
    } satisfies BehestEndpoint;
  });

  const NO_BEHEST = "This Bot has no Behest server with an agent token set up.";

  const me = (endpoint: BehestEndpoint) =>
    withHttp(behestRequest(endpoint, HttpClientRequest.get(`${endpoint.apiBase}/v1/me`)));

  const act = (
    endpoint: BehestEndpoint,
    action: Record<string, unknown>,
    taskId: string,
    instruction?: string,
  ) =>
    withHttp(
      behestRequest(
        endpoint,
        HttpClientRequest.post(`${endpoint.apiBase}/v1/actions`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ action, taskId }),
          instruction === undefined
            ? (request) => request
            : HttpClientRequest.setHeader(OWNER_INSTRUCTION_HEADER, instruction),
        ),
      ),
    );

  /** The mailboxes the agent sees whose policy does not deny sending, with its agent id. */
  const sendable = Effect.fn("NukoDraftMail.sendable")(function* (endpoint: BehestEndpoint) {
    const answer = yield* me(endpoint);
    if (answer.kind !== "ok") return answer;
    const agentId = text(recordOrEmpty(answer.body.agent).id);
    const listed = Array.isArray(answer.body.mailboxes) ? answer.body.mailboxes : [];
    const mailboxes = listed.flatMap((raw) => {
      const mailbox = recordOrEmpty(raw);
      const send = text(recordOrEmpty(recordOrEmpty(mailbox.policy).levels).send);
      const mailboxId = text(mailbox.id);
      const address = text(mailbox.address);
      if (mailboxId === "" || address === "" || send === "deny") return [];
      const displayName = text(mailbox.displayName);
      return [{ mailboxId, address, ...(displayName === "" ? {} : { displayName }) }];
    });
    return { kind: "ok" as const, agentId, mailboxes };
  });

  const mailboxes = Effect.fn("NukoDraftMail.mailboxes")(function* (botThreadId: ThreadId) {
    const endpoint = yield* endpointOf(botThreadId);
    if (endpoint === null) return yield* fail(NO_BEHEST);
    const read = yield* sendable(endpoint);
    if (read.kind !== "ok") return yield* fail(read.reason);
    return { mailboxes: read.mailboxes };
  });

  const contacts = Effect.fn("NukoDraftMail.contacts")(function* (
    botThreadId: ThreadId,
    mailboxId: string,
    query: string,
  ) {
    const endpoint = yield* endpointOf(botThreadId);
    if (endpoint === null) return yield* fail(NO_BEHEST);
    const answer = yield* act(
      endpoint,
      { type: "search-contacts", mailboxId, query: query.trim(), limit: 8 },
      `nuko-draft-contacts-${botThreadId}`,
    );
    const step = stepOf(answer, "contacts");
    if (step.kind !== "done" || answer.kind !== "ok") {
      return yield* fail("kind" in step && "reason" in step ? step.reason : "No contacts.");
    }
    const listed = recordOrEmpty(answer.body.result).contacts;
    const seen = new Set<string>();
    const found: Array<{ name: string; address: string }> = [];
    for (const raw of Array.isArray(listed) ? listed : []) {
      const contact = recordOrEmpty(raw);
      const name = text(contact.name);
      for (const email of Array.isArray(contact.emails) ? contact.emails : []) {
        const address = text(email);
        const key = nukoDraftAddressKey(address);
        if (address === "" || seen.has(key)) continue;
        seen.add(key);
        found.push({ name, address });
      }
    }
    return { contacts: found.slice(0, 8) };
  });

  const fromMailbox = Effect.fn("NukoDraftMail.fromMailbox")(function* (
    botThreadId: ThreadId,
    mailboxId: string,
  ) {
    const endpoint = yield* endpointOf(botThreadId);
    if (endpoint === null) return yield* Effect.fail(NO_BEHEST);
    const read = yield* sendable(endpoint);
    if (read.kind !== "ok") return yield* Effect.fail(`Behest: ${read.reason}`);
    const found = read.mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId);
    if (found === undefined) {
      const known = read.mailboxes.map((mailbox) => `${mailbox.mailboxId} (${mailbox.address})`);
      return yield* Effect.fail(
        `Your Behest agent cannot send from mailbox ${mailboxId}. It can send from: ${known.join(", ") || "none"}.`,
      );
    }
    return { mailboxId: found.mailboxId, address: found.address };
  });

  const available = (botThreadId: ThreadId) =>
    endpointOf(botThreadId).pipe(Effect.map((endpoint) => endpoint !== null));

  const addressText = (value: unknown) => {
    const address = recordOrEmpty(value);
    const bare = text(address.address);
    const name = text(address.name);
    return name === "" || name === bare ? bare : `${name} <${bare}>`;
  };

  /** A thread's messages as Behest lists them, and the latest one that is not a draft. */
  const readThread = Effect.fn("NukoDraftMail.readThread")(function* (
    endpoint: BehestEndpoint,
    threadId: string,
    taskId: string,
    instruction?: string,
  ) {
    const answer = yield* act(endpoint, { type: "read-thread", threadId }, taskId, instruction);
    const step = stepOf(answer, "thread");
    if (step.kind !== "done" || answer.kind !== "ok") return step;
    const result = recordOrEmpty(answer.body.result);
    const listed = Array.isArray(result.messages) ? result.messages.map(recordOrEmpty) : [];
    const latest = listed.filter((message) => message.isDraft !== true).at(-1);
    return { kind: "read" as const, thread: recordOrEmpty(result.thread), latest };
  });

  const pinReply = Effect.fn("NukoDraftMail.pinReply")(function* (
    botThreadId: ThreadId,
    threadId: string,
  ) {
    const endpoint = yield* endpointOf(botThreadId);
    if (endpoint === null) return yield* Effect.fail(NO_BEHEST);
    const read = yield* readThread(endpoint, threadId, `nuko-draft-reply-${threadId}`);
    if (read.kind !== "read") {
      return yield* Effect.fail(`Behest: ${"reason" in read ? read.reason : "no thread"}`);
    }
    if (read.latest === undefined)
      return yield* Effect.fail("That thread has no message to reply to.");
    const mailboxId = text(read.thread.mailboxId) || text(read.latest.mailboxId);
    const mailbox = yield* fromMailbox(botThreadId, mailboxId);
    const date = typeof read.latest.date === "number" ? DateTime.make(read.latest.date) : undefined;
    // As Behest's reply does: to the sender (or its Reply-To), or for mail the owner sent, to its To.
    const list = (value: unknown) => (Array.isArray(value) ? value : []);
    const replyTo = list(read.latest.replyTo);
    const to = (
      read.latest.isSent === true
        ? list(read.latest.to)
        : replyTo.length > 0
          ? replyTo
          : [read.latest.from]
    )
      .map(addressText)
      .filter((address) => address !== "");
    return {
      mailbox,
      messageId: text(read.latest.id),
      to,
      from: addressText(read.latest.from),
      // Behest's reply takes the message's subject, or the thread's when it has none.
      subject: text(read.latest.subject) || text(read.thread.subject),
      sentAt: date === undefined || Option.isNone(date) ? "" : DateTime.formatIso(date.value),
      excerpt: text(read.latest.snippet),
    } satisfies NukoPinnedReply;
  });

  /** the owner's Send, signed for Behest, when the key is set and the server is Behest itself. */
  const instructionFor = Effect.fn("NukoDraftMail.instruction")(function* (
    endpoint: BehestEndpoint,
    agentId: string,
    questionId: string,
    draft: NukoBotDraft,
  ) {
    if (!endpoint.official || agentId === "" || Option.isNone(secrets)) return undefined;
    const key = yield* loadOwnerInstructionKey(secrets.value).pipe(Effect.option);
    if (Option.isNone(key)) return undefined;
    const owner = ownerWords();
    const subject = draft.subject === undefined ? "" : ` "${draft.subject}"`;
    return key.value.sign({
      agentId,
      messageId: `nuko-draft-card:${questionId}`,
      text: `${owner.Name} pressed Send on Nuko's draft card for the email${subject} to ${draft.to}.`,
      issuedAt: yield* Clock.currentTimeMillis,
    });
  });

  /** Bytes for one file, as Behest's action takes them. */
  const fileBytes = Effect.fn("NukoDraftMail.fileBytes")(function* (
    endpoint: BehestEndpoint,
    taskId: string,
    file: NukoBotDraftAttachment,
  ) {
    switch (file.file.type) {
      case "behest-upload":
        return { kept: { blobKey: file.file.uploadId } } as const;
      case "nuko": {
        const path = Option.isNone(config)
          ? null
          : resolveAttachmentPathById({
              attachmentsDir: config.value.attachmentsDir,
              attachmentId: file.file.attachmentId,
            });
        if (path === null) {
          return yield* Effect.fail(
            new FileProblem(`The file ${file.name} is no longer on this server.`, false),
          );
        }
        const bytes = yield* Effect.tryPromise({
          try: () => NodeFSP.readFile(path),
          catch: () => new FileProblem(`The file ${file.name} could not be read.`, false),
        });
        return { bytes: new Uint8Array(bytes), name: file.name } as const;
      }
      case "behest-message": {
        const answer = yield* act(
          endpoint,
          {
            type: "get-attachment",
            messageId: file.file.messageId,
            attachmentId: file.file.attachmentId,
          },
          taskId,
        );
        if (answer.kind !== "ok") {
          return yield* Effect.fail(new FileProblem(answer.reason, answer.kind === "unreachable"));
        }
        const step = stepOf(answer, "url");
        if (step.kind !== "done" || step.id === null) {
          return yield* Effect.fail(
            new FileProblem(
              "reason" in step ? step.reason : `Behest gave no link to ${file.name}.`,
              step.kind === "unreachable",
            ),
          );
        }
        const meta = recordOrEmpty(recordOrEmpty(answer.body.result).attachment);
        const downloaded = yield* withHttp(
          Effect.gen(function* () {
            const client = HttpClient.withScope(yield* HttpClient.HttpClient);
            const response = yield* client.get(step.id!);
            if (response.status < 200 || response.status >= 300) return null;
            return new Uint8Array(yield* response.arrayBuffer);
          }).pipe(Effect.scoped, Effect.timeout(CALL_TIMEOUT), Effect.option),
        );
        if (Option.isNone(downloaded) || downloaded.value === null) {
          return yield* Effect.fail(new FileProblem(`Could not fetch ${file.name}.`, true));
        }
        const contentId = text(meta.contentId);
        return {
          bytes: downloaded.value,
          name: text(meta.filename) || file.name,
          contentType: text(meta.contentType) || undefined,
          ...(contentId === "" ? {} : { contentId }),
          ...(meta.inline === true ? { inline: true } : {}),
        } as const;
      }
    }
  });

  /** Every file on the draft, inline when small, through an upload link otherwise. */
  const filesOf = Effect.fn("NukoDraftMail.files")(function* (
    endpoint: BehestEndpoint,
    taskId: string,
    draft: NukoBotDraft,
  ) {
    const out: ActionFile[] = [];
    let inlined = 0;
    for (const file of draft.mail?.attachments ?? []) {
      const got = yield* fileBytes(endpoint, taskId, file);
      const contentType =
        ("contentType" in got ? got.contentType : undefined) ??
        file.mimeType ??
        "application/octet-stream";
      if ("kept" in got) {
        out.push({ filename: file.name, contentType, ...got.kept });
        continue;
      }
      const kept = {
        filename: got.name,
        contentType,
        ...("contentId" in got ? { contentId: got.contentId } : {}),
        ...("inline" in got ? { inline: true } : {}),
      };
      if (got.bytes.byteLength <= INLINE_LIMIT && inlined + got.bytes.byteLength <= INLINE_TOTAL) {
        inlined += got.bytes.byteLength;
        out.push({ ...kept, contentBase64: Buffer.from(got.bytes).toString("base64") });
        continue;
      }
      const link = yield* withHttp(
        behestRequest(
          endpoint,
          HttpClientRequest.post(`${endpoint.apiBase}/v1/upload-links`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ filename: got.name, contentType }),
          ),
        ),
      );
      if (link.kind !== "ok") {
        return yield* Effect.fail(new FileProblem(link.reason, link.kind === "unreachable"));
      }
      const url = text(link.body.url);
      const uploadId = text(link.body.uploadId);
      if (url === "" || uploadId === "") {
        return yield* Effect.fail(new FileProblem("Behest gave no upload link.", false));
      }
      // The link is its own authorization: no token goes with it.
      const put = yield* withHttp(
        Effect.gen(function* () {
          const client = HttpClient.withScope(yield* HttpClient.HttpClient);
          const response = yield* client.execute(
            HttpClientRequest.put(url).pipe(
              HttpClientRequest.bodyUint8Array(
                got.bytes,
                text(link.body.contentType) || contentType,
              ),
            ),
          );
          return response.status >= 200 && response.status < 300;
        }).pipe(
          Effect.scoped,
          Effect.timeout("2 minutes"),
          Effect.orElseSucceed(() => false),
        ),
      );
      if (!put) return yield* Effect.fail(new FileProblem(`Could not upload ${got.name}.`, true));
      out.push({ ...kept, blobKey: uploadId });
    }
    return out;
  });

  const recipients = (draft: NukoBotDraft) => ({
    cc: draft.mail?.cc ?? [],
    bcc: draft.mail?.bcc ?? [],
  });

  const port: NukoDraftMailPort = {
    prepare: Effect.fn("NukoDraftMail.prepare")(function* (botThreadId, questionId, draft) {
      const endpoint = yield* endpointOf(botThreadId);
      if (endpoint === null) return { kind: "refused", reason: NO_BEHEST } satisfies NukoMailStep;
      return yield* filesOf(endpoint, `nuko-draft-card-${questionId}`, draft).pipe(
        Effect.map((files) => ({ kind: "ready" as const, files })),
        Effect.catch((problem: FileProblem) =>
          Effect.succeed({
            kind: problem.unreachable ? "unreachable" : "refused",
            reason: problem.reason,
          } satisfies NukoMailStep),
        ),
      );
    }),
    send: Effect.fn("NukoDraftMail.send")(function* (botThreadId, questionId, draft, files) {
      const mail = draft.mail;
      if (mail === undefined) {
        return { kind: "refused", reason: "The draft has nothing to send." } satisfies NukoMailStep;
      }
      const endpoint = yield* endpointOf(botThreadId);
      if (endpoint === null) return { kind: "refused", reason: NO_BEHEST } satisfies NukoMailStep;
      const who = yield* sendable(endpoint);
      if (who.kind !== "ok") return who satisfies NukoMailStep;
      const instruction = yield* instructionFor(endpoint, who.agentId, questionId, draft);
      const context = mail.context;
      const action =
        context?.threadId !== undefined && context.messageId !== undefined
          ? {
              type: "reply",
              threadId: context.threadId,
              messageId: context.messageId,
              replyAll: false,
              quote: true,
              ...recipients(draft),
              text: draft.body,
              attachments: files,
              // A signature the card never showed would go out unseen.
              signature: false,
            }
          : {
              type: "send",
              mailboxId: mail.from.mailboxId,
              to: mail.to,
              ...recipients(draft),
              subject: draft.subject ?? "",
              text: draft.body,
              attachments: files,
              signature: false,
            };
      return stepOf(
        yield* act(endpoint, action, `nuko-draft-card-${questionId}`, instruction),
        "messageId",
      );
    }),
  };

  return NukoDraftMail.of({ mailboxes, contacts, fromMailbox, pinReply, available, port });
});

export const layer = Layer.effect(NukoDraftMail, make).pipe(Layer.provide(FetchHttpClient.layer));
