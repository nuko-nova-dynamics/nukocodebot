import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_LEGACY_OWNER_VALUE } from "@t3tools/contracts/nuko/ownerValue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { nukoOwner } from "../owner.ts";
import { honchoOwnerPeer, type HonchoConfig } from "./config.ts";
import {
  type ChatLine,
  type EngineRecall,
  type MemoryEngine,
  type MemoryMatch,
  type RecallBudget,
  type RecallScope,
  withinDeadline,
  type ForgetResult,
} from "./engines.ts";
import { sendJson } from "./http.ts";
import { clipMemoryText } from "./hygiene.ts";
import { makeOutboxes } from "./outbox.ts";

const Conclusions = Schema.Array(
  Schema.Struct({
    content: Schema.String,
    session_id: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const isConclusions = Schema.is(Conclusions);
const MessagePage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      metadata: Schema.optional(
        Schema.NullOr(Schema.Struct({ nuko_message_id: Schema.optional(Schema.Unknown) })),
      ),
    }),
  ),
});
const isMessagePage = Schema.is(MessagePage);
// Lines queued before the owner setting name the owner's author after the first owner.
const isChatLine = Schema.is(
  Schema.Struct({
    id: Schema.String,
    author: Schema.Literals(["owner", "bot", NUKO_LEGACY_OWNER_VALUE]),
    text: Schema.String,
    at: Schema.optional(Schema.String),
  }),
);

const WRITE_TIMEOUT_MS = 10_000;
// Honcho's default message limit is 25,000 characters.
const MESSAGE_LIMIT = 20_000;
const OUTBOX_LIMIT = 50;
const BATCH_SIZE = 20;

const honchoName = (prefix: string, threadId: ThreadId) =>
  (prefix + threadId.replace(/[^A-Za-z0-9_-]/gu, "-")).slice(0, 100);
/** Each Bot is its own peer in the one workspace. */
const botPeer = (threadId: ThreadId) => honchoName("bot-", threadId);
/** Each Bot's chat with the owner is one session. */
const botSession = (threadId: ThreadId) => honchoName("chat-", threadId);

export function honchoEngine(config: HonchoConfig): MemoryEngine {
  const workspace = encodeURIComponent(config.workspace);
  // Read on each call: the owner loads after this config, and NUKO_HONCHO_USER_PEER wins.
  const userPeer = () => config.userPeer ?? honchoOwnerPeer(nukoOwner().name);

  const call = (path: string, body: object, timeoutMs: number) =>
    sendJson({
      url: new URL(`v3/workspaces${path}`, config.url),
      key: config.key,
      body,
      timeoutMs,
    });

  const query = (text: string, limit: number, session: string | undefined, timeoutMs: number) =>
    call(
      `/${workspace}/conclusions/query`,
      {
        query: text,
        top_k: limit,
        filters: {
          observer_id: userPeer(),
          observed_id: userPeer(),
          ...(session === undefined ? {} : { session_id: session }),
        },
      },
      timeoutMs,
    ).pipe(Effect.filterOrFail(isConclusions, () => "unexpected response"));

  const recall = Effect.fn("Honcho.recall")(function* (
    scope: RecallScope,
    text: string,
    budget: RecallBudget,
  ) {
    const botsBySession = new Map(scope.own.map((bot) => [botSession(bot), bot]));
    // What Honcho knows about the owner is shared by every Bot; a Bot's chat narrows it to that chat.
    const sessions: ReadonlyArray<string | undefined> = scope.shared
      ? [undefined]
      : [...botsBySession.keys()];
    if (sessions.length === 0) return { groups: [], unavailable: [], down: false };
    const results = yield* withinDeadline(
      sessions,
      (session, timeoutMs) => query(text, budget.limit, session, timeoutMs),
      budget,
    );
    const groups: MemoryMatch[][] = [];
    for (const result of results) {
      if (result._tag === "None") continue;
      groups.push(
        result.value.map(({ content, session_id }) => {
          const bot = session_id == null ? undefined : botsBySession.get(session_id);
          return {
            engine: "honcho" as const,
            memory: "shared" as const,
            ...(bot === undefined ? {} : { bot }),
            text: content,
          };
        }),
      );
    }
    const down = groups.length === 0;
    return { groups, unavailable: down ? ["honcho"] : [], down } satisfies EngineRecall;
  });

  const ready = new Set<ThreadId>();
  const prepare = Effect.fn("Honcho.prepare")(function* (bot: ThreadId) {
    if (ready.has(bot)) return;
    const peer = botPeer(bot);
    yield* call("", { id: config.workspace }, WRITE_TIMEOUT_MS);
    yield* call(`/${workspace}/peers`, { id: userPeer() }, WRITE_TIMEOUT_MS);
    yield* call(
      `/${workspace}/peers`,
      { id: peer, configuration: { observe_me: false } },
      WRITE_TIMEOUT_MS,
    );
    // Honcho models the owner from every chat; it does not model the Bots.
    yield* call(
      `/${workspace}/sessions`,
      {
        id: botSession(bot),
        peers: {
          [userPeer()]: { observe_me: true, observe_others: false },
          [peer]: { observe_me: false, observe_others: false },
        },
      },
      WRITE_TIMEOUT_MS,
    );
    ready.add(bot);
  });

  /** Sends the lines Honcho does not hold yet; asking first makes a resend harmless. */
  const write = Effect.fn("Honcho.write")(function* (
    bot: ThreadId,
    lines: ReadonlyArray<ChatLine>,
  ) {
    yield* prepare(bot);
    const session = `/${workspace}/sessions/${botSession(bot)}/messages`;
    const ids = lines.map(({ id }) => id);
    const held = yield* call(
      `${session}/list?size=${lines.length}`,
      { filters: { metadata: { nuko_message_id: { in: ids } } } },
      WRITE_TIMEOUT_MS,
    ).pipe(Effect.filterOrFail(isMessagePage, () => "unexpected response"));
    const present = new Set(held.items.map(({ metadata }) => metadata?.nuko_message_id));
    const messages = lines
      .filter(({ id }) => !present.has(id))
      .map(({ id, author, text }) => ({
        peer_id: author === "bot" ? botPeer(bot) : userPeer(),
        content: clipMemoryText(text, MESSAGE_LIMIT),
        metadata: { nuko_message_id: id },
      }));
    if (messages.length > 0) yield* call(session, { messages }, WRITE_TIMEOUT_MS);
  });

  const send = makeOutboxes({
    engine: "Honcho",
    destination: `${config.url.href} ${config.workspace}`,
    limit: OUTBOX_LIMIT,
    batchSize: BATCH_SIZE,
    isItem: isChatLine as (value: unknown) => value is ChatLine,
    send: write,
  });
  const observe = (bot: ThreadId, lines: ReadonlyArray<ChatLine>) =>
    send(
      bot,
      lines.filter(({ text }) => text.trim() !== ""),
    );

  const unlearn = Effect.fn("Honcho.unlearn")(function* (
    bot: ThreadId,
    messageIds: ReadonlyArray<string>,
  ) {
    const waiting = yield* Effect.forEach(messageIds, (id) => send.cancel(bot, id));
    const mayStillArrive = waiting.some((state) => state === "sending" || state === "kept");
    const holdsNone = yield* call(
      `/${workspace}/sessions/${botSession(bot)}/messages/list?size=1`,
      { filters: { metadata: { nuko_message_id: { in: messageIds } } } },
      WRITE_TIMEOUT_MS,
    ).pipe(
      Effect.map((page) => isMessagePage(page) && page.items.length === 0),
      Effect.orElseSucceed(() => false),
    );
    return holdsNone && !mayStillArrive
      ? ({ removed: true } as ForgetResult)
      : ({
          removed: false,
          reason: "it cannot delete a single message, so it may keep what it learned from this one",
        } as ForgetResult);
  });

  return { name: "honcho", ownerTurnsOnly: true, recall, observe, unlearn };
}
