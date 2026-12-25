import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  BRIEF_MAIL_EXTRACTION_PROMPT_VERSION,
  briefMailExtractionCacheKey,
  deletePendingBriefMailThreads,
  ensureBriefMailExtractionsTable,
  hashSentMailThread,
  loadBriefMailExtractionCache,
  loadPendingBriefMailThreads,
  MAIL_CACHE_RETENTION_DAYS,
  partitionSentMailByCache,
  readDraftReplies,
  readSentMail,
  savePendingBriefMailThreads,
  type SentMail,
  type SentMailThread,
  upsertBriefMailExtractions,
} from "./sentMail.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const access = { apiBase: "https://behest.test/api", authorization: "Bearer agent-token" };

const bodyOf = (request: HttpClientRequest.HttpClientRequest): Record<string, unknown> => {
  const body = request.body;
  return body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : {};
};

const executed = (result: unknown) => new Response(JSON.stringify({ status: "executed", result }));

const withBehest = (answer: (request: HttpClientRequest.HttpClientRequest) => Response) =>
  Effect.provide(
    Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) =>
        Effect.sync(() => HttpClientResponse.fromWeb(request, answer(request))),
      ),
    ),
  );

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
  const { action, taskId } = bodyOf(request) as { action: Record<string, unknown>; taskId: string };
  if (!String(taskId).startsWith("nuko-brief-")) return new Response("no task", { status: 400 });
  if (action.type === "search") {
    return action.cursor === undefined
      ? executed({
          threads: [{ id: "thr_a", subject: "Re: hi", lastMessageAt: 10, mailboxId: "mb_1" }],
          nextCursor: "c2",
          mailboxesNeedingApproval: 2,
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
              from: { address: "sam@acme.test" },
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
          from: { address: "sam@acme.test" },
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

it.effect(
  "pages sent mail, keeps recipients, and reports held threads and approval-gated mailboxes",
  () =>
    Effect.gen(function* () {
      const mail: SentMail = yield* readSentMail(access);
      assert.deepStrictEqual(
        mail.threads.map((t) => [t.id, t.messages[0]?.to]),
        [["thr_a", "Lena Park <lena@park.test>, ops@acme.test"]],
      );
      assert.deepStrictEqual(mail.events, [
        { title: "Call with Dana", start: "2026-12-01T15:00:00Z" },
      ]);
      assert.deepStrictEqual(mail.notes, [
        "Sent mail in 2 mailbox(es) was skipped: reading it needs Alex's approval.",
        "1 sent thread(s) could not be read.",
        "1 calendar(s) were skipped: reading them needs Alex's approval.",
      ]);
      assert.isNull(mail.gap);
    }).pipe(withBehest(behest)),
);

it.effect("caps brief mail text, honors the deadline, and reads calendars when search fails", () =>
  Effect.gen(function* () {
    const capped = yield* readSentMail(access).pipe(withBehest(busy(20, 20)));
    assert.deepStrictEqual(
      capped.threads.map((t) => t.messages.length),
      [12, 12, 12, 12, 12],
    );
    assert.isTrue(capped.threads[0]?.messages[0]?.text.startsWith("8 "));
    assert.lengthOf(capped.notes ?? [], 3);

    const fiber = yield* readSentMail(access).pipe(
      Effect.provide(
        Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) =>
            Effect.sleep("19 seconds").pipe(
              Effect.as(HttpClientResponse.fromWeb(request, busy(60, 1)(request))),
            ),
          ),
        ),
      ),
      Effect.forkChild,
    );
    yield* SlowClock.adjust("5 minutes");
    const timedOut = yield* Fiber.join(fiber);
    assert.strictEqual(timedOut.threads.length, 44);
    assert.isNull(timedOut.gap);
    assert.deepStrictEqual(timedOut.events, [{ title: "Call", start: "2026-12-01" }]);
    assert.include(timedOut.notes ?? [], "Behest did not finish within 240 seconds.");

    const failedSearch = yield* readSentMail(access).pipe(
      withBehest((request) =>
        (bodyOf(request) as { action?: Record<string, unknown> }).action?.type === "search"
          ? new Response("down", { status: 503 })
          : busy(1, 1)(request),
      ),
    );
    assert.strictEqual(failedSearch.gap, "Behest could not be read (Behest answered 503.)");
    assert.deepStrictEqual(failedSearch.events, [{ title: "Call", start: "2026-12-01" }]);

    const crowd = Array.from({ length: 100 }, (_, i) => ({ address: `person${i}@acme.test` }));
    const replyAll = yield* readSentMail(access).pipe(
      withBehest((request) =>
        (bodyOf(request) as { action?: Record<string, unknown> }).action?.type === "read-thread"
          ? executed({
              messages: [{ isSent: true, date: 1, cc: crowd, body: { content: "Thanks" } }],
            })
          : busy(1, 1)(request),
      ),
    );
    assert.isAtMost(replyAll.threads[0]!.messages[0]!.to.length, 300);
  }),
);

it.effect.each([
  { search: "70 seconds" as const, read: 2 },
  { search: "1 hour" as const, read: 0 },
])("when each page of a mail search takes $search, $read threads are read", (expected) =>
  Effect.gen(function* () {
    const fiber = yield* readSentMail(access).pipe(
      Effect.provide(
        Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) => {
            const { action } = bodyOf(request) as { action?: { type: string; cursor?: string } };
            const page = Number(action?.cursor ?? 0);
            return action?.type === "search"
              ? Effect.sleep(expected.search).pipe(
                  Effect.as(
                    HttpClientResponse.fromWeb(
                      request,
                      executed({
                        threads: [{ id: `thr_${page}`, subject: "Lease", lastMessageAt: 10 }],
                        nextCursor: String(page + 1),
                      }),
                    ),
                  ),
                )
              : Effect.succeed(HttpClientResponse.fromWeb(request, busy(1, 1)(request)));
          }),
        ),
      ),
      Effect.forkChild,
    );
    yield* SlowClock.adjust("5 minutes");
    const mail = yield* Fiber.join(fiber);
    assert.strictEqual(mail.threads.length, expected.read);
    if (expected.read === 0) assert.include(mail.gap, "Behest did not answer within 180 seconds");
    else assert.include(mail.notes ?? [], "Only the newest 2 sent threads were read.");
    assert.deepStrictEqual(mail.events, [{ title: "Call", start: "2026-12-01" }]);
  }),
);

it.effect("merges calendars that failed the same way into one note with a count", () =>
  Effect.gen(function* () {
    const mail = yield* readSentMail(access).pipe(
      withBehest((request) => {
        if (request.url.endsWith("/v1/mailboxes")) {
          return new Response(
            JSON.stringify({ mailboxes: [{ id: "mb_1" }, { id: "mb_2" }, { id: "mb_3" }] }),
          );
        }
        const { action } = bodyOf(request) as { action: Record<string, unknown> };
        if (action.type === "search") return executed({ threads: [], nextCursor: null });
        if (action.type === "list-events" && action.mailboxId === "mb_3") {
          return executed({ events: [] });
        }
        return new Response("bad gateway", { status: 502 });
      }),
    );
    assert.deepStrictEqual(mail.notes, ["2 calendars could not be read (Behest answered 502.)"]);
  }),
);

it.effect("reads only the last 14 days of a thread an old one's reply woke up", () =>
  Effect.gen(function* () {
    yield* SlowClock.adjust("30 days");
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
          return executed({
            messages:
              action.threadId === "thr_old"
                ? [
                    { isSent: true, date: day(1), body: { content: "I'll send the lease." } },
                    {
                      from: { address: "ana@acme.test" },
                      date: day(29),
                      body: { content: "News?" },
                    },
                  ]
                : [
                    { isSent: true, date: day(1), body: { content: "Old promise." } },
                    { isSent: true, date: day(20), body: { content: "I'll send the deck." } },
                    {
                      from: { address: "ana@acme.test" },
                      date: day(25),
                      body: { content: "Thanks!" },
                    },
                  ],
          });
        }
        return busy(0, 0)(request);
      }),
    );
    assert.notInclude(mail.notes ?? [], "1 sent thread(s) were not read in time.");
    assert.deepStrictEqual(
      mail.threads.map((t) => [t.id, t.messages.map((m) => m.text)]),
      [["thr_new", ["I'll send the deck.", "Thanks!"]]],
    );
  }),
);

it.effect("pairs each draft with what Alex sent after it, once, and strips quoted replies", () =>
  Effect.gen(function* () {
    const at = (iso: string) => Date.parse(iso);
    const sent = (date: string, content: string) => ({
      isSent: true,
      isDraft: false,
      date: at(date),
      body: { content },
    });
    const quote = `________________________________\nFrom: Someone <someone@acme.test>\nSent: Tuesday, December 1, 2026 at 8:00 AM EST\nSubject: Re: hi\n\nCan we meet?`;
    const messages: Record<string, unknown[]> = {
      thr_ana: [
        { isSent: false, date: at("2026-12-01T09:00:00Z"), body: { content: "Can we meet?" } },
        sent("2026-12-01T11:00:00Z", `Ana, thanks!\n\nJ\n\n${quote}`),
      ],
      thr_ben: [
        sent(
          "2026-12-01T12:00:00Z",
          "Ben, see you at 3.\n---\n\nFrom: Ben <ben@acme.test>\nSent: Tuesday\nSubject: Re: hi\n\nAt 3?",
        ),
      ],
      thr_cy: [
        sent("2026-12-01T13:00:00Z", "Cy, yes."),
        sent("2026-12-01T14:00:00Z", "Cy, also no."),
      ],
      thr_di: [sent("2026-12-01T16:00:00Z", "Di, short version.")],
    };
    const result = yield* readDraftReplies(access, [
      {
        bot: "Nico",
        at: "2026-12-01T10:00:00.000Z",
        thread: "thr_ana",
        text: "Dear Ana,\nThank you.",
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
    ]).pipe(
      withBehest((request) => {
        const { action, taskId } = bodyOf(request) as {
          action: Record<string, unknown>;
          taskId: string;
        };
        return String(taskId).startsWith("nuko-voice-") && action.type === "read-thread"
          ? executed({ messages: messages[String(action.threadId)] ?? [] })
          : new Response("not a read", { status: 400 });
      }),
    );
    assert.deepStrictEqual(
      result.pairs.map((p) => [p.bot, p.thread, p.sent]),
      [
        ["Nico", "thr_ana", "Ana, thanks!\n\nJ"],
        ["Scout", "thr_di", "Di, short version."],
      ],
    );
    assert.deepStrictEqual(result.skipped, { unsent: 2, unchanged: 1, ambiguous: 1, gone: 0 });
    assert.isNull(result.gap);
  }),
);

it.effect(
  "a draft whose thread Behest no longer has (404) is left out as gone, and the rest are still paired",
  () =>
    Effect.gen(function* () {
      const draft = (thread: string, at: string, text: string) => ({
        bot: "Nico",
        at,
        thread,
        text,
      });
      const read = (drafts: ReadonlyArray<ReturnType<typeof draft>>) =>
        readDraftReplies(access, drafts).pipe(
          withBehest((request) => {
            const { action } = bodyOf(request) as { action: Record<string, unknown> };
            if (action.threadId === "thr_gone") return new Response("{}", { status: 404 });
            if (action.threadId === "thr_down") return new Response("{}", { status: 503 });
            return executed({
              messages: [
                {
                  isSent: true,
                  isDraft: false,
                  date: Date.parse("2026-12-01T11:00:00Z"),
                  body: { content: "Ana, thanks!" },
                },
              ],
            });
          }),
        );
      const mixed = yield* read([
        draft("thr_gone", "2026-12-01T09:00:00.000Z", "Dear Ben."),
        draft("thr_ana", "2026-12-01T10:00:00.000Z", "Dear Ana, thank you."),
      ]);
      assert.deepStrictEqual(
        mixed.pairs.map((pair) => [pair.thread, pair.sent]),
        [["thr_ana", "Ana, thanks!"]],
      );
      assert.deepStrictEqual(mixed.skipped, { unsent: 0, unchanged: 0, ambiguous: 0, gone: 1 });
      assert.isNull(mixed.gap);

      const allGone = yield* read([draft("thr_gone", "2026-12-01T09:00:00.000Z", "Dear Ben.")]);
      assert.deepStrictEqual(allGone.skipped, { unsent: 0, unchanged: 0, ambiguous: 0, gone: 1 });
      assert.isNull(allGone.gap);

      const down = yield* read([
        draft("thr_gone", "2026-12-01T09:00:00.000Z", "Dear Ben."),
        draft("thr_down", "2026-12-01T09:30:00.000Z", "Dear Cy."),
      ]);
      assert.deepStrictEqual(down.skipped, { unsent: 0, unchanged: 0, ambiguous: 0, gone: 1 });
      assert.strictEqual(down.gap, "1 thread(s) could not be read.");
    }),
);

it.effect(
  "stores content-addressed mail extractions keyed by (threadId, contentHash) and fails open on corrupt JSON or prompt bumps",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(Date.parse("2026-12-09T08:00:00.000Z"));
      yield* ensureBriefMailExtractionsTable(sql);

      const threadA: SentMailThread = {
        id: "thr_a",
        subject: "Contract",
        messages: [
          {
            from: "sam@acme.test",
            to: "ana@acme.test",
            sentByOwner: true,
            at: "2026-12-08T10:00:00.000Z",
            text: "I will send the signed contract tomorrow.",
          },
        ],
      };
      const threadAReply: SentMailThread = {
        ...threadA,
        messages: [
          ...threadA.messages,
          {
            from: "ana@acme.test",
            to: "sam@acme.test",
            sentByOwner: false,
            at: "2026-12-09T07:00:00.000Z",
            text: "Received, thanks!",
          },
        ],
      };
      const hash1 = hashSentMailThread(threadA);
      const hash2 = hashSentMailThread(threadAReply);
      assert.notStrictEqual(hash1, hash2);

      yield* upsertBriefMailExtractions(sql, [
        {
          threadId: threadA.id,
          contentHash: hash1,
          promptVersion: BRIEF_MAIL_EXTRACTION_PROMPT_VERSION,
          subject: threadA.subject,
          promises: ["Send Ana the signed contract"],
          unansweredAsks: [],
          isSpamOrNoise: false,
          updatedAt: "2026-12-09T08:00:00.000Z",
        },
      ]);

      // Insert a corrupt row to verify fail-open loading.
      yield* sql`
        INSERT INTO nuko_brief_mail_extractions (
          thread_id, content_hash, prompt_version, subject, extracted_json, updated_at
        ) VALUES (
          'thr_corrupt', 'deadbeef', ${BRIEF_MAIL_EXTRACTION_PROMPT_VERSION},
          'Corrupt', '{not-json', '2026-12-09T08:00:00.000Z'
        )
      `;

      const cache = yield* loadBriefMailExtractionCache(sql);
      assert.strictEqual(cache.size, 1);
      assert.isDefined(cache.get(briefMailExtractionCacheKey(threadA.id, hash1)));

      // Unchanged thread hits cache; replied thread misses cache; bumped prompt version misses cache.
      const hitPartition = partitionSentMailByCache([threadA], cache);
      assert.lengthOf(hitPartition.cached, 1);
      assert.lengthOf(hitPartition.uncached, 0);

      const missPartition = partitionSentMailByCache([threadAReply], cache);
      assert.lengthOf(missPartition.cached, 0);
      assert.lengthOf(missPartition.uncached, 1);

      const versionBump = partitionSentMailByCache([threadA], cache, "v2");
      assert.lengthOf(versionBump.cached, 0);
      assert.lengthOf(versionBump.uncached, 1);

      // Retention is aligned to 14 days, secrets are masked before SQLite persistence, and pending
      // extraction inputs persist in SQLite keyed by occurrenceId.
      assert.strictEqual(MAIL_CACHE_RETENTION_DAYS, 14);
      yield* savePendingBriefMailThreads(
        sql,
        "occ:test-1",
        [{ threadId: "thr_sec", contentHash: "h1", subject: "Key api_key=sk-topsecret123456" }],
        "2026-12-09T08:00:00.000Z",
      );
      const pending = yield* loadPendingBriefMailThreads(sql, "occ:test-1");
      assert.lengthOf(pending, 1);
      assert.notInclude(pending[0]!.subject, "sk-topsecret123456");
      yield* deletePendingBriefMailThreads(sql, "occ:test-1");
      assert.lengthOf(yield* loadPendingBriefMailThreads(sql, "occ:test-1"), 0);

      // 15-day-old cache entry is pruned on upsert (retention = 14 days).
      yield* upsertBriefMailExtractions(sql, [
        {
          threadId: "thr_old",
          contentHash: "h_old",
          promptVersion: BRIEF_MAIL_EXTRACTION_PROMPT_VERSION,
          subject: "Old",
          promises: [],
          unansweredAsks: [],
          isSpamOrNoise: true,
          updatedAt: "2026-11-20T08:00:00.000Z",
        },
        {
          threadId: "thr_secret_out",
          contentHash: "h_sec",
          promptVersion: BRIEF_MAIL_EXTRACTION_PROMPT_VERSION,
          subject: "Token token=sk-secret987654321",
          promises: ["Share token=sk-secret987654321 with Bob"],
          unansweredAsks: [],
          isSpamOrNoise: false,
          updatedAt: "2026-12-09T08:00:00.000Z",
        },
      ]);
      const afterPrune = yield* loadBriefMailExtractionCache(sql);
      assert.isUndefined(afterPrune.get(briefMailExtractionCacheKey("thr_old", "h_old")));
      const maskedEntry = afterPrune.get(briefMailExtractionCacheKey("thr_secret_out", "h_sec"));
      assert.isDefined(maskedEntry);
      assert.notInclude(maskedEntry!.subject, "sk-secret987654321");
      assert.notInclude(maskedEntry!.promises[0] ?? "", "sk-secret987654321");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "filters out expired extractions and expired pending rows on READ even without a subsequent write",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(Date.parse("2026-12-09T08:00:00.000Z"));
      yield* ensureBriefMailExtractionsTable(sql);

      // Persist valid extraction and pending rows at T0.
      yield* upsertBriefMailExtractions(sql, [
        {
          threadId: "thr_expiring",
          contentHash: "hash_exp",
          promptVersion: BRIEF_MAIL_EXTRACTION_PROMPT_VERSION,
          subject: "Expiring thread",
          promises: ["Follow up with Ana"],
          unansweredAsks: [],
          isSpamOrNoise: false,
          updatedAt: "2026-12-09T08:00:00.000Z",
        },
      ]);
      yield* savePendingBriefMailThreads(
        sql,
        "occ:expiring-1",
        [{ threadId: "thr_expiring", contentHash: "hash_exp", subject: "Expiring thread" }],
        "2026-12-09T08:00:00.000Z",
      );

      // Confirm both are readable before expiration.
      assert.strictEqual((yield* loadBriefMailExtractionCache(sql)).size, 1);
      assert.lengthOf(yield* loadPendingBriefMailThreads(sql, "occ:expiring-1"), 1);

      // Advance clock past MAIL_CACHE_RETENTION_DAYS (14 days) WITHOUT performing any subsequent write.
      yield* SlowClock.adjust("15 days");

      // Neither expired extractions nor expired pending rows may be returned on read.
      const expiredCache = yield* loadBriefMailExtractionCache(sql);
      assert.strictEqual(expiredCache.size, 0);
      assert.isUndefined(expiredCache.get(briefMailExtractionCacheKey("thr_expiring", "hash_exp")));
      const expiredPending = yield* loadPendingBriefMailThreads(sql, "occ:expiring-1");
      assert.lengthOf(expiredPending, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
