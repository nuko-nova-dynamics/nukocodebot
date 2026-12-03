import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import type { BehestAccess } from "../watchers/sources.ts";

class BehestReadError extends Schema.TaggedError<BehestReadError>()("BehestReadError", {
  message: Schema.String,
}) {}

const LOOKBACK_DAYS = 14;
const PAGE = 25;
/** At most this many pages of sent threads a brief; the brief says when it stopped short. */
const MAX_PAGES = 4;
const MESSAGE_MAX_CHARS = 600;
/** The newest messages of a thread; a long thread's older ones add little to a promise. */
const THREAD_MAX_MESSAGES = 12;
/** All mail text a brief reads, so long threads never crowd the model's context. */
const MAIL_MAX_CHARS = 40_000;
const MAX_EVENTS = 50;
/** The scheduler launches runs one at a time, so a slow Behest may hold the others this long at most. */
const SENT_MAIL_DEADLINE = "45 seconds";

export interface SentMailMessage {
  readonly from: string;
  /** Names and addresses it went to. */
  readonly to: string;
  readonly sentByJulio: boolean;
  readonly at: string;
  readonly text: string;
}

/** One sent-mail thread as the brief reads it: who wrote to whom, what, and when. Bodies are clipped. */
export interface SentMailThread {
  readonly id: string;
  readonly subject: string;
  readonly messages: ReadonlyArray<SentMailMessage>;
}

export interface SentMail {
  readonly threads: ReadonlyArray<SentMailThread>;
  readonly events: ReadonlyArray<{ readonly title: string; readonly start: string }>;
  /** Why mail could not be read at all, for the brief's gap line. */
  readonly gap: string | null;
  /** What was read only in part, each for its own gap line. */
  readonly notes?: ReadonlyArray<string>;
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const clip = (value: string, max: number) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};
const iso = (ms: unknown) =>
  typeof ms === "number" && Number.isFinite(ms) ? DateTime.formatIso(DateTime.makeUnsafe(ms)) : "";
const addresses = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .map(record)
    .map((address) =>
      text(address.name) === ""
        ? text(address.address)
        : `${text(address.name)} <${text(address.address)}>`,
    )
    .filter((address) => address !== "")
    .join(", ");

/**
 * Only read actions go out from here: the brief run itself gets no Behest tool, so nothing it
 * reads can make it send, reply or draft.
 */
type ReadAction =
  | {
      readonly type: "search";
      readonly in: "SENT";
      readonly query: "";
      readonly limit: number;
      readonly cursor?: string;
    }
  | { readonly type: "read-thread"; readonly threadId: string }
  | {
      readonly type: "list-events";
      readonly mailboxId: string;
      readonly from: string;
      readonly to: string;
      readonly limit: number;
    };

const request = Effect.fn("Nuko.behestRequest")(
  function* (access: BehestAccess, built: HttpClientRequest.HttpClientRequest) {
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* http
      .execute(
        built.pipe(
          HttpClientRequest.setHeader("Authorization", access.authorization),
          HttpClientRequest.acceptJson,
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(() => new BehestReadError({ message: "Behest could not be reached." })),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* new BehestReadError({ message: `Behest answered ${response.status}.` });
    }
    return record(
      yield* response.json.pipe(
        Effect.mapError(
          () => new BehestReadError({ message: "Behest's answer could not be read." }),
        ),
      ),
    );
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () =>
      Effect.fail(new BehestReadError({ message: "Behest did not answer within 20 seconds." })),
  }),
);

/** One read action; anything but `executed` (held, refused, throttled) is a failure, not empty data. */
const act = (access: BehestAccess, taskId: string, action: ReadAction) =>
  request(
    access,
    HttpClientRequest.post(`${access.apiBase}/v1/actions`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ action, taskId }),
    ),
  ).pipe(
    Effect.flatMap((answer) =>
      text(answer.status) === "executed"
        ? Effect.succeed(record(answer.result))
        : Effect.fail(
            new BehestReadError({
              message: `Behest ${text(answer.status) || "did not run"} the ${action.type}.`,
            }),
          ),
    ),
  );

/** Julio's sent mail of the last two weeks and his calendars over it, read through Behest's API. */
export const readSentMail = (access: BehestAccess | null) =>
  readSentMailUnbounded(access).pipe(
    Effect.map((mail): SentMail => mail),
    Effect.timeoutOrElse({
      duration: SENT_MAIL_DEADLINE,
      orElse: (): Effect.Effect<SentMail> =>
        Effect.succeed({
          threads: [],
          events: [],
          gap: `Behest did not finish within ${SENT_MAIL_DEADLINE}`,
        }),
    }),
  );

const readSentMailUnbounded = Effect.fn("Nuko.readSentMail")(function* (
  access: BehestAccess | null,
) {
  if (access === null) {
    return {
      threads: [],
      events: [],
      gap: "no Behest server is set up on this server.",
    } satisfies SentMail;
  }
  const now = yield* DateTime.now;
  // Its own task, so Behest never counts these reads against the agent's other work.
  const taskId = `nuko-brief-${DateTime.formatIso(now)}`;
  const since = DateTime.toEpochMillis(DateTime.subtract(now, { days: LOOKBACK_DAYS }));
  const notes: string[] = [];

  const views: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const found = yield* act(access, taskId, {
      type: "search",
      in: "SENT",
      query: "",
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    }).pipe(Effect.result);
    if (found._tag === "Failure") {
      if (page === 0) {
        return {
          threads: [],
          events: [],
          gap: `Behest could not be read (${found.failure.message})`,
        } satisfies SentMail;
      }
      notes.push(`Sent mail was read only in part (${found.failure.message})`);
      break;
    }
    const batch = (Array.isArray(found.success.threads) ? found.success.threads : []).map(record);
    const recent = batch.filter(
      (view) => typeof view.lastMessageAt === "number" && view.lastMessageAt >= since,
    );
    views.push(...recent);
    const next = text(found.success.nextCursor);
    // Newest first: a page that reaches past the window ends the scan.
    if (next === "" || recent.length < batch.length) break;
    if (page === MAX_PAGES - 1) {
      notes.push(`Only the newest ${views.length} sent threads were read.`);
    }
    cursor = next;
  }

  let unread = 0;
  const threads = yield* Effect.forEach(
    views,
    (view) =>
      act(access, taskId, { type: "read-thread", threadId: text(view.id) }).pipe(
        Effect.map((read): SentMailThread[] => [
          {
            id: text(view.id),
            subject: clip(text(view.subject), 200),
            messages: (Array.isArray(read.messages) ? read.messages : [])
              .map(record)
              .flatMap((message) =>
                message.isDraft === true
                  ? []
                  : [
                      {
                        from: text(record(message.from).address),
                        to: [addresses(message.to), addresses(message.cc), addresses(message.bcc)]
                          .filter((list) => list !== "")
                          .join(", "),
                        sentByJulio: message.isSent === true,
                        at: iso(message.date),
                        text: clip(
                          text(record(message.body).content) || text(message.snippet),
                          MESSAGE_MAX_CHARS,
                        ),
                      },
                    ],
              ),
          },
        ]),
        Effect.catch(() => Effect.sync((): SentMailThread[] => (unread++, []))),
      ),
    { concurrency: 4 },
  );
  if (unread > 0) notes.push(`${unread} sent thread(s) could not be read.`);
  // Newest thread first, each with its newest messages, until the budget is spent.
  let budget = MAIL_MAX_CHARS;
  let trimmed = 0;
  const kept: SentMailThread[] = [];
  for (const thread of threads.flat()) {
    const messages = thread.messages.slice(-THREAD_MAX_MESSAGES);
    const size =
      thread.subject.length + messages.reduce((sum, message) => sum + message.text.length, 0);
    if (size > budget) break;
    budget -= size;
    if (messages.length < thread.messages.length) trimmed++;
    kept.push({ ...thread, messages });
  }
  const left = threads.flat().length - kept.length;
  if (left > 0) notes.push(`${left} older sent thread(s) were left out to keep the brief short.`);
  if (trimmed > 0)
    notes.push(
      `${trimmed} long thread(s) were read from their newest ${THREAD_MAX_MESSAGES} messages.`,
    );

  // Every mailbox the agent sees, so a calendar with no recent sent mail is still checked.
  const mailboxes = yield* request(
    access,
    HttpClientRequest.get(`${access.apiBase}/v1/mailboxes`),
  ).pipe(
    Effect.map((answer) => {
      const all = (Array.isArray(answer.mailboxes) ? answer.mailboxes : []).map(record);
      // A mailbox whose read policy asks would queue an approval every morning; it is skipped.
      const readable = all.filter(
        (mailbox) =>
          record(record(mailbox.policy).levels).read === "allow" || mailbox.policy === undefined,
      );
      if (readable.length < all.length) {
        notes.push(
          `${all.length - readable.length} calendar(s) were skipped: reading them needs Julio's approval.`,
        );
      }
      return readable.map((mailbox) => text(mailbox.id)).filter((id) => id !== "");
    }),
    Effect.catch((error) =>
      Effect.sync(() => (notes.push(`Calendars could not be listed (${error.message})`), [])),
    ),
  );
  const events = yield* Effect.forEach(
    mailboxes,
    (mailboxId) =>
      act(access, taskId, {
        type: "list-events",
        mailboxId,
        from: DateTime.formatIso(DateTime.makeUnsafe(since)),
        to: DateTime.formatIso(now),
        limit: MAX_EVENTS,
      }).pipe(
        Effect.map((result) => {
          if (result.more === true) {
            notes.push(
              `A calendar has more than ${MAX_EVENTS} events in these two weeks; only ${MAX_EVENTS} were read.`,
            );
          }
          return (Array.isArray(result.events) ? result.events : []).map(record).map((event) => ({
            title: clip(text(record(event.details).content), 200),
            start: text(event.start),
          }));
        }),
        Effect.catch((error) =>
          Effect.sync(() => (notes.push(`A calendar could not be read (${error.message})`), [])),
        ),
      ),
    { concurrency: 2 },
  );
  return {
    threads: kept,
    events: events.flat(),
    gap: null,
    ...(notes.length === 0 ? {} : { notes }),
  } satisfies SentMail;
});
