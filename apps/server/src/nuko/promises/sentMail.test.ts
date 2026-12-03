import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { readDraftReplies, readSentMail, type SentMail } from "./sentMail.ts";

const access = { apiBase: "https://behest.test/api", authorization: "Bearer agent-token" };

const bodyOf = (request: HttpClientRequest.HttpClientRequest): Record<string, unknown> => {
  const body = request.body;
  return body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : {};
};

const executed = (result: unknown) => new Response(JSON.stringify({ status: "executed", result }));

/** Behest with two pages of sent mail, one thread it holds, and a calendar on a mailbox with no sent mail. */
const behest = (request: HttpClientRequest.HttpClientRequest): Response => {
  if (request.url.endsWith("/v1/mailboxes")) {
    return new Response(
      JSON.stringify({
        mailboxes: [
          { id: "mb_1", policy: { levels: { read: "allow" } } },
          { id: "mb_2", policy: { levels: { read: "allow" } } },
          { id: "mb_3", policy: { levels: { read: "ask" } } },
        ],
      }),
    );
  }
  const { action, taskId } = bodyOf(request) as {
    action: Record<string, unknown>;
    taskId: string;
  };
  if (!String(taskId).startsWith("nuko-brief-")) return new Response("no task", { status: 400 });
  if (action.type === "search") {
    return action.cursor === undefined
      ? executed({
          threads: [{ id: "thr_a", subject: "Re: hi", lastMessageAt: 10, mailboxId: "mb_1" }],
          nextCursor: "c2",
        })
      : executed({
          threads: [{ id: "thr_b", subject: "Pricing", lastMessageAt: 5, mailboxId: "mb_1" }],
          nextCursor: null,
        });
  }
  if (action.type === "read-thread") {
    return action.threadId === "thr_b"
      ? new Response(JSON.stringify({ status: "held", result: null }))
      : executed({
          messages: [
            {
              from: { address: "julio@acme.test" },
              to: [{ name: "Lena Park", address: "lena@park.test" }],
              cc: [{ address: "ops@acme.test" }],
              isSent: true,
              isDraft: false,
              date: 10,
              body: { content: "Could you send it over?" },
            },
          ],
        });
  }
  if (action.type === "list-events") {
    if (action.mailboxId === "mb_3") return new Response("asked for approval", { status: 400 });
    return action.mailboxId === "mb_2"
      ? executed({
          events: [{ start: "2026-12-01T15:00:00Z", details: { content: "Call with Dana" } }],
        })
      : executed({ events: [] });
  }
  return new Response("not a read", { status: 400 });
};

it.effect("pages through sent mail, keeps recipients, and says what it could not read", () =>
  Effect.gen(function* () {
    const mail: SentMail = yield* readSentMail(access);
    assert.deepStrictEqual(
      mail.threads.map((thread) => [thread.id, thread.messages[0]?.to]),
      [["thr_a", "Lena Park <lena@park.test>, ops@acme.test"]],
    );
    assert.deepStrictEqual(mail.events, [
      { title: "Call with Dana", start: "2026-12-01T15:00:00Z" },
    ]);
    assert.deepStrictEqual(mail.notes, [
      "1 sent thread(s) could not be read.",
      "1 calendar(s) were skipped: reading them needs Julio's approval.",
    ]);
    assert.isNull(mail.gap);
  }).pipe(
    Effect.provide(
      Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.sync(() => HttpClientResponse.fromWeb(request, behest(request))),
        ),
      ),
    ),
  ),
);

const withBehest = (answer: (request: HttpClientRequest.HttpClientRequest) => Response) =>
  Effect.provide(
    Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) =>
        Effect.sync(() => HttpClientResponse.fromWeb(request, answer(request))),
      ),
    ),
  );

/** Behest with `count` recent sent threads of `messages` messages each, and a full calendar. */
const busy =
  (count: number, messages: number) =>
  (request: HttpClientRequest.HttpClientRequest): Response => {
    if (request.url.endsWith("/v1/mailboxes")) {
      return new Response(JSON.stringify({ mailboxes: [{ id: "mb_1" }] }));
    }
    const { action } = bodyOf(request) as { action: Record<string, unknown> };
    if (action.type === "search") {
      return executed({
        threads: Array.from({ length: count }, (_, index) => ({
          id: `thr_${index}`,
          subject: "Lease",
          lastMessageAt: 10,
        })),
        nextCursor: null,
      });
    }
    if (action.type === "read-thread") {
      return executed({
        messages: Array.from({ length: messages }, (_, index) => ({
          from: { address: "julio@acme.test" },
          isSent: true,
          date: index,
          body: { content: `${index} ${"word ".repeat(110)}` },
        })),
      });
    }
    return executed({
      events: [{ start: "2026-12-01", details: { content: "Call" } }],
      more: true,
    });
  };

it.effect("caps the mail text a brief reads, and says what it left out", () =>
  Effect.gen(function* () {
    const mail = yield* readSentMail(access);
    // Each thread keeps its newest 12 messages; 40,000 characters, sender and date included,
    // hold five such threads.
    assert.deepStrictEqual(
      mail.threads.map((thread) => thread.messages.length),
      [12, 12, 12, 12, 12],
    );
    assert.isTrue(mail.threads[0]?.messages[0]?.text.startsWith("8 "));
    assert.deepStrictEqual(mail.notes, [
      "15 older sent thread(s) were left out to keep the brief short.",
      "5 long thread(s) were read from their newest 12 messages.",
      "A calendar has more than 50 events in these two weeks; only 50 were read.",
    ]);
  }).pipe(withBehest(busy(20, 20))),
);

it.effect("keeps what Behest answered by the deadline, so other scheduled runs are not held", () =>
  Effect.gen(function* () {
    const fiber = yield* readSentMail(access).pipe(Effect.forkChild);
    yield* TestClock.adjust("60 seconds");
    const mail = yield* Fiber.join(fiber);
    // The search answers at 14 s and two rounds of four reads by 42 s; the rest is cut off. The
    // calendar is read alongside, so the slow mail does not cost it.
    assert.strictEqual(mail.threads.length, 8);
    assert.isNull(mail.gap);
    assert.deepStrictEqual(mail.events, [{ title: "Call", start: "2026-12-01" }]);
    assert.deepStrictEqual(mail.notes, [
      "12 sent thread(s) were not read in time.",
      "A calendar has more than 50 events in these two weeks; only 50 were read.",
      "Behest did not finish within 45 seconds.",
    ]);
  }).pipe(
    Effect.provide(
      Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          // Each answer comes under the per-request limit; together they would take minutes.
          Effect.sleep("14 seconds").pipe(
            Effect.as(HttpClientResponse.fromWeb(request, busy(20, 1)(request))),
          ),
        ),
      ),
    ),
  ),
);

it.effect(
  "reads the calendars when the sent-mail search fails, and caps long recipient lists",
  () =>
    Effect.gen(function* () {
      const mail = yield* readSentMail(access).pipe(
        withBehest((request) => {
          const { action } = bodyOf(request) as { action?: Record<string, unknown> };
          return action?.type === "search"
            ? new Response("down", { status: 503 })
            : busy(1, 1)(request);
        }),
      );
      assert.strictEqual(mail.gap, "Behest could not be read (Behest answered 503.)");
      assert.deepStrictEqual(mail.events, [{ title: "Call", start: "2026-12-01" }]);

      const crowd = Array.from({ length: 100 }, (_, index) => ({
        address: `person${index}@acme.test`,
      }));
      const replyAll = yield* readSentMail(access).pipe(
        withBehest((request) => {
          const { action } = bodyOf(request) as { action?: Record<string, unknown> };
          if (action?.type !== "read-thread") return busy(1, 1)(request);
          return executed({
            messages: [{ isSent: true, date: 1, cc: crowd, body: { content: "Thanks all" } }],
          });
        }),
      );
      assert.isAtMost(replyAll.threads[0]!.messages[0]!.to.length, 300);
    }),
);

it.effect("says when Behest skipped sent mail in a mailbox that asks Julio first", () =>
  Effect.gen(function* () {
    const mail = yield* readSentMail(access).pipe(
      withBehest((request) => {
        const { action } = bodyOf(request) as { action?: Record<string, unknown> };
        return action?.type === "search"
          ? executed({ threads: [], nextCursor: null, mailboxesNeedingApproval: 2 })
          : busy(0, 0)(request);
      }),
    );
    assert.include(
      mail.notes ?? [],
      "Sent mail in 2 mailbox(es) was skipped: reading it needs Julio's approval.",
    );
  }),
);

it.effect("reads only the last 14 days of a thread an old one's reply woke up", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("30 days");
    const day = (n: number) => n * 24 * 60 * 60 * 1000;
    const mail = yield* readSentMail(access).pipe(
      withBehest((request) => {
        const { action } = bodyOf(request) as { action?: Record<string, unknown> };
        if (action?.type === "search") {
          return executed({
            threads: [
              { id: "thr_old", subject: "Lease", lastMessageAt: day(29) },
              { id: "thr_new", subject: "Deck", lastMessageAt: day(25) },
            ],
            nextCursor: null,
          });
        }
        if (action?.type === "read-thread") {
          const sent = (date: number, content: string) => ({
            isSent: true,
            date,
            body: { content },
          });
          const reply = (date: number, content: string) => ({
            from: { address: "ana@acme.test" },
            date,
            body: { content },
          });
          return executed({
            messages:
              action.threadId === "thr_old"
                ? [sent(day(1), "I'll send the lease by Friday."), reply(day(29), "Any news?")]
                : [
                    sent(day(1), "Old promise."),
                    sent(day(20), "I'll send the deck."),
                    reply(day(25), "Thanks!"),
                  ],
          });
        }
        return busy(0, 0)(request);
      }),
    );
    // Read and left out on purpose: not a thread Behest failed to answer in time.
    assert.notInclude(mail.notes ?? [], "1 sent thread(s) were not read in time.");
    // The old thread holds no message of Julio's from the window: no promise or ask to list.
    assert.deepStrictEqual(
      mail.threads.map((thread) => [thread.id, thread.messages.map((message) => message.text)]),
      [["thr_new", ["I'll send the deck.", "Thanks!"]]],
    );
  }),
);

const at = (iso: string) => Date.parse(iso);
/** The quote Behest puts under a reply, as Outlook writes it. */
const quote = (answered: string) =>
  `________________________________\nFrom: Someone <someone@acme.test>\nSent: Tuesday, December 1, 2026 at 8:00 AM EST\nSubject: Re: hi\n\n${answered}`;

/** Threads with sent messages after Bots' drafts, as Behest's read-thread returns them. */
const replies = (request: HttpClientRequest.HttpClientRequest): Response => {
  const { action, taskId } = bodyOf(request) as {
    action: Record<string, unknown>;
    taskId: string;
  };
  if (!String(taskId).startsWith("nuko-voice-") || action.type !== "read-thread") {
    return new Response("not a read", { status: 400 });
  }
  const sent = (date: string, content: string) => ({
    isSent: true,
    isDraft: false,
    date: at(date),
    body: { content },
  });
  const messages: Record<string, unknown[]> = {
    // Edited: one draft, one reply after it, sent with the message it answers quoted under it.
    thr_ana: [
      { isSent: false, date: at("2026-12-01T09:00:00Z"), body: { content: "Can we meet?" } },
      sent("2026-12-01T11:00:00Z", `Ana, thanks!\n\nJ\n\n${quote("Can we meet?")}`),
    ],
    // Sent as drafted; Behest quoted the message it answers.
    // Read back from its HTML, where the quote's rule is `---`.
    thr_ben: [
      sent(
        "2026-12-01T12:00:00Z",
        "Ben, see you at 3.\n---\n\nFrom: Ben <ben@acme.test>\nSent: Tuesday\nSubject: Re: hi\n\nAt 3?",
      ),
    ],
    // Two sends after one draft: neither is clearly the edit of it.
    thr_cy: [
      sent("2026-12-01T13:00:00Z", "Cy, yes."),
      sent("2026-12-01T14:00:00Z", "Cy, also no."),
    ],
    // Two drafts, one send: it answers the later draft only.
    thr_di: [sent("2026-12-01T16:00:00Z", "Di, short version.")],
  };
  return executed({ messages: messages[String(action.threadId)] ?? [] });
};

it.effect("pairs each draft with what Julio sent after it, once, and skips the rest", () =>
  Effect.gen(function* () {
    const result = yield* readDraftReplies(access, [
      {
        bot: "Nico",
        at: "2026-12-01T10:00:00.000Z",
        thread: "thr_ana",
        text: "Dear Ana,\nThank you very much.",
      },
      {
        bot: "Nico",
        at: "2026-12-01T11:30:00.000Z",
        thread: "thr_ben",
        text: "Ben, see you at 3.",
      },
      {
        bot: "Nico",
        at: "2026-12-01T12:30:00.000Z",
        thread: "thr_cy",
        text: "Dear Cy, yes indeed.",
      },
      {
        bot: "Nico",
        at: "2026-12-01T14:30:00.000Z",
        thread: "thr_di",
        text: "Di, the long version.",
      },
      { bot: "Scout", at: "2026-12-01T15:00:00.000Z", thread: "thr_di", text: "Di, a longer one." },
      { bot: "Nico", at: "2026-12-01T17:00:00.000Z", thread: "thr_ana", text: "Never sent." },
    ]);
    assert.deepStrictEqual(
      result.pairs.map((pair) => [pair.bot, pair.thread, pair.sent]),
      [
        ["Nico", "thr_ana", "Ana, thanks!\n\nJ"],
        ["Scout", "thr_di", "Di, short version."],
      ],
    );
    assert.deepStrictEqual(result.skipped, { unsent: 2, unchanged: 1, ambiguous: 1 });
    assert.isNull(result.gap);
  }).pipe(
    Effect.provide(
      Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.sync(() => HttpClientResponse.fromWeb(request, replies(request))),
        ),
      ),
    ),
  ),
);
