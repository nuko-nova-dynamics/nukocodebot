import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { HonchoConfig } from "./config.ts";
import {
  type ChatLine,
  type EngineRecall,
  type MemoryEngine,
  type MemoryMatch,
  type RecallBudget,
  type RecallScope,
  withinDeadline,
} from "./engines.ts";
import { sendJson } from "./http.ts";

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

const WRITE_TIMEOUT_MS = 10_000;
// Honcho's default message limit is 25,000 characters.
const MESSAGE_LIMIT = 20_000;
const OUTBOX_LIMIT = 50;
const BATCH_SIZE = 20;
const ACCEPTED_LIMIT = 2_000;

const honchoName = (prefix: string, threadId: ThreadId) =>
  (prefix + threadId.replace(/[^A-Za-z0-9_-]/gu, "-")).slice(0, 100);
/** Each Bot is its own peer in the one workspace. */
const botPeer = (threadId: ThreadId) => honchoName("bot-", threadId);
/** Each Bot's chat with Julio is one session. */
const botSession = (threadId: ThreadId) => honchoName("chat-", threadId);

export function honchoEngine(config: HonchoConfig): MemoryEngine {
  const workspace = encodeURIComponent(config.workspace);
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
          observer_id: config.userPeer,
          observed_id: config.userPeer,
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
    // What Honcho knows about Julio is shared by every Bot; a Bot's chat narrows it to that chat.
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
    yield* call(`/${workspace}/peers`, { id: config.userPeer }, WRITE_TIMEOUT_MS);
    yield* call(
      `/${workspace}/peers`,
      { id: peer, configuration: { observe_me: false } },
      WRITE_TIMEOUT_MS,
    );
    // Honcho models Julio from every chat; it does not model the Bots.
    yield* call(
      `/${workspace}/sessions`,
      {
        id: botSession(bot),
        peers: {
          [config.userPeer]: { observe_me: true, observe_others: false },
          [peer]: { observe_me: false, observe_others: false },
        },
      },
      WRITE_TIMEOUT_MS,
    );
    ready.add(bot);
  });

  // Message ids Honcho already holds, so a line queued twice is sent once.
  const accepted = new Set<string>();
  const markAccepted = (ids: Iterable<string>) => {
    for (const id of ids) accepted.add(id);
    for (const id of accepted) {
      if (accepted.size <= ACCEPTED_LIMIT) break;
      accepted.delete(id);
    }
  };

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
        peer_id: author === "julio" ? config.userPeer : botPeer(bot),
        content: text.length <= MESSAGE_LIMIT ? text : `${text.slice(0, MESSAGE_LIMIT - 1)}…`,
        metadata: { nuko_message_id: id },
      }));
    if (messages.length > 0) yield* call(session, { messages }, WRITE_TIMEOUT_MS);
    markAccepted(ids);
  });

  /**
   * One ordered outbox per Bot. A turn adds its lines and, unless a send is already running, sends
   * the outbox in order. Lines leave it only once Honcho has them, so an outage keeps them for the
   * next turn; a full outbox drops its oldest lines.
   */
  const outboxes = new Map<ThreadId, { lines: ChatLine[]; sending: boolean }>();
  const observe = Effect.fn("Honcho.observe")(function* (
    bot: ThreadId,
    lines: ReadonlyArray<ChatLine>,
  ) {
    let outbox = outboxes.get(bot);
    if (outbox === undefined) {
      outbox = { lines: [], sending: false };
      outboxes.set(bot, outbox);
    }
    for (const line of lines) {
      if (line.text.trim() === "" || accepted.has(line.id)) continue;
      if (outbox.lines.some(({ id }) => id === line.id)) continue;
      outbox.lines.push(line);
    }
    const overflow = outbox.lines.length - OUTBOX_LIMIT;
    if (overflow > 0) {
      outbox.lines.splice(0, overflow);
      yield* Effect.logWarning(`Honcho is behind; dropped a Bot's ${overflow} oldest messages.`);
    }
    if (outbox.sending) return;
    outbox.sending = true;
    const box = outbox;
    yield* Effect.gen(function* () {
      while (box.lines.length > 0) {
        const batch = box.lines.slice(0, BATCH_SIZE);
        const sent = yield* Effect.result(write(bot, batch));
        if (sent._tag === "Failure") {
          return yield* Effect.logWarning(
            "Honcho did not take a Bot conversation; it stays queued.",
          );
        }
        const done = new Set(batch.map(({ id }) => id));
        box.lines = box.lines.filter(({ id }) => !done.has(id));
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          box.sending = false;
        }),
      ),
    );
  });

  return { name: "honcho", julioTurnsOnly: true, recall, observe };
}
