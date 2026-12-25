import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoOwnerOr } from "@t3tools/contracts/nuko/ownerValue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const Pending = Schema.Struct({
  runId: RunId,
  ordinal: Schema.Number,
  completedAt: Schema.String,
  origin: nukoOwnerOr(["watcher"]),
  summary: Schema.String,
  /** Kept for the end wake instead of waking the Bot on its own. */
  quiet: Schema.optional(Schema.Boolean),
  /** The reply asks something, so it skips the reply cooldown and the batch window. */
  asks: Schema.optional(Schema.Boolean),
});
const Entry = Schema.Struct({
  botThreadId: ThreadId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  observedOrdinal: Schema.Number,
  deliveredAt: Schema.Number,
  ended: Schema.Boolean,
  pending: Schema.optional(Pending),
  /** A newer quiet reply seen while `pending` may ask; it becomes pending once that is sent or read. */
  held: Schema.optional(Pending),
});
const File = Schema.fromJsonString(Schema.Record(Schema.String, Entry));
const decodeFile = Schema.decodeEffect(File);
const encodeFile = Schema.encodeEffect(File);
export type WorkerReplyEntry = typeof Entry.Type;
export const WORKER_REPLY_WINDOW_MS = 10 * 60_000;
export const workerReplyKey = (
  target: Pick<WorkerReplyEntry, "botThreadId" | "environmentId" | "threadId">,
) => JSON.stringify([target.botThreadId, target.environmentId, target.threadId]);

/** Called under the Bot service's wake lock, including across sends and watch changes. */
export const makeWorkerReplyStore = Effect.fn("Nuko.makeWorkerReplyStore")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, "worker-replies.json");
  const stored = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeFile),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed({}) : Effect.fail(error),
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read worker reply state", { cause }).pipe(Effect.as({})),
    ),
  );
  let entries: ReadonlyMap<string, WorkerReplyEntry> = new Map(Object.entries(stored));
  const set = Effect.fn("Nuko.setWorkerReply")(function* (
    key: string,
    entry: WorkerReplyEntry | undefined,
  ) {
    if (entries.get(key) === entry) return;
    const next = new Map(entries);
    if (entry === undefined) next.delete(key);
    else next.set(key, entry);
    const text = yield* encodeFile(Object.fromEntries(next));
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(`${file}.tmp`, text);
    yield* fs.rename(`${file}.tmp`, file);
    entries = next;
  }, Effect.uninterruptible);
  return { get: (key: string) => entries.get(key), all: () => entries.entries(), set };
});
