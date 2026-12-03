import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { readSentMail, type SentMail } from "./sentMail.ts";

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
