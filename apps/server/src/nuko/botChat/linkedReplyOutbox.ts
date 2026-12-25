import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { NukoGaveUp } from "../undeliveredAnswer.ts";
import type { NukoLinkedBotReply } from "./linkedReply.ts";

const Entry = Schema.Struct({
  botThreadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  text: Schema.String,
  whole: Schema.optional(Schema.Boolean),
  requestId: Schema.String,
  needsAnswer: Schema.optional(Schema.Literal(false)),
  firstAt: Schema.Number,
  attempts: Schema.Number,
  nextAt: Schema.Number,
  gaveUp: Schema.optional(Schema.Literals(["refused", "unreachable"])),
  told: Schema.optional(Schema.Boolean),
  aboveModes: Schema.optional(Schema.Boolean),
});
type Entry = typeof Entry.Type;
const File = Schema.fromJsonString(Schema.Record(Schema.String, Entry));
const decodeFile = Schema.decodeEffect(File);
const encodeFile = Schema.encodeEffect(File);

/** How long a reply waits for its machine to come back before it is given up and logged. */
export const LINKED_REPLY_GIVE_UP_MS = 24 * 60 * 60_000;
const TELL_AGAIN_MS = 15 * 60_000;
const OPEN_CALL_LIMIT = "25 seconds";
const callLeftOpen = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment left the call open, as a machine that falls asleep does.",
});
const needsNoAnswer = ({ code, message }: OrchestratorMcpFailure) =>
  code === "thread_not_found" ||
  (code === "thread_not_sendable" && message.startsWith("Skipped automatic Bot reply:"));
const isAboveModes = ({ code }: OrchestratorMcpFailure) =>
  code === "runtime_mode_escalation_denied" || code === "interaction_mode_escalation_denied";
const laneOf = ({ environmentId, threadId }: Entry) => JSON.stringify([environmentId, threadId]);

/**
 * Bot answers owed to threads on linked machines, saved before delivery so that a restart or an
 * offline machine never holds up the Bot's later work. Each thread has one lane, oldest first: an
 * unreachable machine holds it, and an answer that is refused or given up leaves it.
 */
export const makeLinkedReplyOutbox = Effect.fn("Nuko.makeLinkedReplyOutbox")(function* (
  dir: string | undefined,
  deliver: (reply: NukoLinkedBotReply) => Effect.Effect<unknown, OrchestratorMcpFailure>,
  tellBot: (reply: NukoLinkedBotReply, why: NukoGaveUp) => Effect.Effect<boolean>,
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
  let entries: ReadonlyMap<string, Entry> = new Map(
    Object.entries(stored).filter(([, entry]) => entry.whole !== true),
  );
  const busyLanes = new Set<string>();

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

  const tell = Effect.fn("Nuko.tellLinkedReplyLost")(function* (
    key: string,
    entry: Entry,
    gaveUp: NonNullable<Entry["gaveUp"]>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const refusesASecondHandoverUntil = now + LINKED_REPLY_GIVE_UP_MS;
    yield* put(
      key,
      (yield* tellBot(entry, entry.aboveModes === true ? "above-modes" : gaveUp))
        ? { ...entry, gaveUp, told: true, nextAt: refusesASecondHandoverUntil }
        : { ...entry, gaveUp, nextAt: now + TELL_AGAIN_MS },
    );
  });

  const attemptOnce = Effect.fn("Nuko.deliverLinkedReply")(function* (key: string, entry: Entry) {
    if (entry.told === true) return yield* put(key, undefined);
    if (entry.gaveUp !== undefined) return yield* tell(key, entry, entry.gaveUp);
    const result = yield* deliver(entry).pipe(
      Effect.timeoutOrElse({
        duration: OPEN_CALL_LIMIT,
        orElse: () => Effect.fail(callLeftOpen),
      }),
      Effect.exit,
    );
    const now = yield* Clock.currentTimeMillis;
    if (result._tag === "Success") return yield* put(key, undefined);
    const failure = result.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
    // Only an unreachable machine is worth asking again; a refusal there will not change.
    const transient = failure === undefined || failure.code === "orchestration_error";
    if (!transient || now - entry.firstAt >= LINKED_REPLY_GIVE_UP_MS) {
      const unneeded = failure !== undefined && needsNoAnswer(failure);
      yield* (unneeded ? Effect.logInfo : Effect.logWarning)(
        "A Bot's answer did not reach a thread on a linked machine.",
        {
          environmentId: entry.environmentId,
          threadId: entry.threadId,
          error: failure?.message,
        },
      );
      if (unneeded) return yield* put(key, undefined);
      const gaveUp = transient ? "unreachable" : "refused";
      const lost: Entry =
        failure !== undefined && isAboveModes(failure)
          ? { ...entry, gaveUp, aboveModes: true }
          : { ...entry, gaveUp };
      yield* put(key, lost);
      return yield* tell(key, lost, gaveUp);
    }
    yield* put(key, { ...entry, attempts: entry.attempts + 1 });
  });
  const isUndelivered = (entry: Entry | undefined) =>
    entry !== undefined && entry.gaveUp === undefined;
  const isDue = (entry: Entry, now: number) => isUndelivered(entry) || entry.nextAt <= now;
  const drain = Effect.fn("Nuko.drainLinkedReplyLane")(function* (lane: string) {
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      const oldest = [...entries].find(([, entry]) => laneOf(entry) === lane && isDue(entry, now));
      if (oldest === undefined) return;
      yield* attemptOnce(...oldest);
      const machineIsUnreachable = isUndelivered(entries.get(oldest[0]));
      if (machineIsUnreachable) return;
    }
  });
  const runLane = (lane: string) =>
    Effect.suspend(() => {
      if (busyLanes.has(lane)) return Effect.void;
      busyLanes.add(lane);
      return drain(lane).pipe(Effect.ensuring(Effect.sync(() => busyLanes.delete(lane))));
    });

  return {
    /** Resolves once the answer is saved, last in its thread's lane. */
    send: Effect.fn("Nuko.sendLinkedReply")(function* (reply: NukoLinkedBotReply) {
      const now = yield* Clock.currentTimeMillis;
      yield* change(
        reply.requestId,
        (existing) => existing ?? { ...reply, firstAt: now, attempts: 0, nextAt: now },
      );
      return reply.requestId;
    }),
    attempt: (key: string) =>
      Effect.suspend(() => {
        const entry = entries.get(key);
        return entry === undefined ? Effect.void : runLane(laneOf(entry));
      }),
    /** Goes on with every lane that is not busy, so passes may overlap. */
    retryDue: Effect.fn("Nuko.retryLinkedReplies")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const lanes = new Set(
        [...entries.values()].flatMap((entry) => (isDue(entry, now) ? [laneOf(entry)] : [])),
      );
      yield* Effect.forEach(lanes, (lane) => runLane(lane).pipe(Effect.ignoreCause), {
        concurrency: "unbounded",
        discard: true,
      });
    }),
    pending: () => [...entries.values()].filter(({ told }) => told !== true),
  };
});
