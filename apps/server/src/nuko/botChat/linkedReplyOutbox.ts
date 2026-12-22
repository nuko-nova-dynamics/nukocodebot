import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { nukoAutoReplySkipped } from "./autoReplyGuard.ts";
import type { NukoLinkedBotReply } from "./linkedReply.ts";

const Entry = Schema.Struct({
  botThreadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  text: Schema.String,
  whole: Schema.optional(Schema.Boolean),
  closedByBot: Schema.optional(Schema.Boolean),
  refusal: Schema.optional(Schema.String),
  requestId: Schema.String,
  firstAt: Schema.Number,
  attempts: Schema.Number,
  nextAt: Schema.Number,
});
type Entry = typeof Entry.Type;
const File = Schema.fromJsonString(Schema.Record(Schema.String, Entry));
const decodeFile = Schema.decodeEffect(File);
const encodeFile = Schema.encodeEffect(File);

/** How long a reply waits for its machine to come back before it is given up and logged. */
export const LINKED_REPLY_GIVE_UP_MS = 24 * 60 * 60_000;
const FIRST_RETRY_MS = 10_000;
const MAX_RETRY_MS = 15 * 60_000;

/**
 * Bot answers owed to threads on linked machines. Each is saved before delivery starts, so the
 * outbox effect that hands one over can finish at once, and a restart or an offline machine
 * resumes it from this file instead of holding up the Bot's later work.
 */
export const makeLinkedReplyOutbox = Effect.fn("Nuko.makeLinkedReplyOutbox")(function* (
  dir: string | undefined,
  deliver: (reply: NukoLinkedBotReply) => Effect.Effect<unknown, OrchestratorMcpFailure>,
  tellBotRefused: (reply: NukoLinkedBotReply, refusal: string) => Effect.Effect<boolean> = () =>
    Effect.succeed(true),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = dir === undefined ? undefined : path.join(dir, "linked-bot-replies.json");
  const stored =
    file === undefined
      ? {}
      : yield* fs.readFileString(file).pipe(
          // A fresh install has no file yet: nothing is owed, so there is nothing to warn about.
          Effect.catchTags({
            PlatformError: (error) =>
              error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
          }),
          Effect.flatMap(decodeFile),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not read owed linked Bot answers", { cause }).pipe(
              Effect.as({}),
            ),
          ),
        );
  let entries: ReadonlyMap<string, Entry> = new Map(Object.entries(stored));
  const inFlight = new Set<string>();

  const save = Effect.fn("Nuko.saveLinkedReplies")(function* (next: Map<string, Entry>) {
    if (dir !== undefined && file !== undefined) {
      const text = yield* encodeFile(Object.fromEntries(next));
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(`${file}.tmp`, text);
      yield* fs.rename(`${file}.tmp`, file);
    }
    entries = next;
  }, Effect.uninterruptible);

  // One write at a time, each from the entries as they are then: two writes that each copied
  // the map earlier would let the later one drop the other's answer.
  const lock = yield* Semaphore.make(1);
  const change = (key: string, update: (current: Entry | undefined) => Entry | undefined) =>
    lock.withPermit(
      Effect.suspend(() => {
        const next = new Map(entries);
        const entry = update(entries.get(key));
        if (entry === undefined) next.delete(key);
        else next.set(key, entry);
        return save(next);
      }),
    );
  const put = (key: string, entry: Entry | undefined) => change(key, () => entry);

  const retryLater = (key: string, entry: Entry, now: number) => {
    const delay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** entry.attempts);
    return put(key, { ...entry, attempts: entry.attempts + 1, nextAt: now + delay });
  };

  const tellOfRefusal = Effect.fn("Nuko.tellBotOfRefusal")(function* (
    key: string,
    entry: Entry,
    refusal: string,
  ) {
    const told = yield* tellBotRefused(entry, refusal);
    const now = yield* Clock.currentTimeMillis;
    if (told || now - entry.firstAt >= LINKED_REPLY_GIVE_UP_MS) return yield* put(key, undefined);
    yield* retryLater(key, entry, now);
  });

  const deliverEntry = Effect.fn("Nuko.deliverLinkedReply")(function* (key: string, entry: Entry) {
    if (entry.refusal !== undefined) return yield* tellOfRefusal(key, entry, entry.refusal);
    const result = yield* Effect.exit(deliver(entry));
    const now = yield* Clock.currentTimeMillis;
    if (result._tag === "Success") return yield* put(key, undefined);
    const failure = result.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
    // Only an unreachable machine is worth asking again; a refusal there will not change.
    const transient = failure === undefined || failure.code === "orchestration_error";
    if (!transient || now - entry.firstAt >= LINKED_REPLY_GIVE_UP_MS) {
      const skipped =
        failure?.code === "thread_not_sendable" && nukoAutoReplySkipped(failure.message);
      if (skipped) {
        if (entry.whole === true && entry.closedByBot !== true) {
          const refused = { ...entry, refusal: failure.message, firstAt: now, attempts: 0 };
          yield* put(key, refused);
          return yield* tellOfRefusal(key, refused, failure.message);
        }
      } else {
        yield* Effect.logWarning("A Bot's answer did not reach a thread on a linked machine.", {
          environmentId: entry.environmentId,
          threadId: entry.threadId,
          error: failure?.message,
        });
      }
      return yield* put(key, undefined);
    }
    yield* retryLater(key, entry, now);
  });

  const attempt = (key: string) =>
    Effect.suspend(() => {
      const entry = entries.get(key);
      if (entry === undefined || inFlight.has(key)) return Effect.void;
      inFlight.add(key);
      return deliverEntry(key, entry).pipe(
        Effect.ensuring(Effect.sync(() => inFlight.delete(key))),
      );
    });

  return {
    /** Saves the answer, then tries it once; resolves once it is saved. */
    send: Effect.fn("Nuko.sendLinkedReply")(function* (reply: NukoLinkedBotReply) {
      const now = yield* Clock.currentTimeMillis;
      yield* change(
        reply.requestId,
        (existing) => existing ?? { ...reply, firstAt: now, attempts: 0, nextAt: now },
      );
      return reply.requestId;
    }),
    attempt,
    /** Tries every saved answer whose wait is over. */
    retryDue: Effect.fn("Nuko.retryLinkedReplies")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const due = [...entries].flatMap(([key, entry]) => (entry.nextAt <= now ? [key] : []));
      yield* Effect.forEach(due, (key) => attempt(key).pipe(Effect.ignoreCause), {
        concurrency: 4,
        discard: true,
      });
    }),
    pending: () => [...entries.values()],
  };
});
