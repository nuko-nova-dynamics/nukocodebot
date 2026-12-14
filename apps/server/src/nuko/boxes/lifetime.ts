import type { EnvironmentId, OrchestratorMcpThreadReadResult, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import { formatGitState, gitCheckCommand, lostWork, parseGitCheck } from "./boxGit.ts";
import {
  boxThreadsCommand,
  closeBoxCommand,
  makeBoxSettle,
  threadsUnchanged,
  openBoxCommand,
  parseBoxThreads,
} from "./boxThreads.ts";
import { type InstaboxBox, type InstaboxClientShape, redact } from "./instabox.ts";
import { runOnBox } from "./boxShell.ts";
import {
  upperBoundCostUsd,
  type DeleteReason,
  deleteReason,
  pullRequestUrl,
  pullRequestState,
} from "./lifetimeRules.ts";
import {
  type BoxLifetimeRow,
  ensureLifetimeTables,
  pullRequestsOf,
  readLifetime,
  forgetOrphanCard,
  orphanCards,
  readOrphanCard,
  recordOrphanCard,
  updateLifetime,
  recordLinkedPullRequest,
  upsertPullRequest,
} from "./lifetimeStore.ts";
import { boxClosing, managedBoxes } from "./registry.ts";
import { readBoxUsage, recordGone, windowUsage } from "./usage.ts";
import { boxesIn, type BoxRow, readBox, updateBox } from "./store.ts";
import { renderOwnerText } from "../owner.ts";

/** A box thread is read this often while a turn runs there; never while idle. */
export const WATCH_EVERY_MS = 60_000;
/** Pull request state comes from GitHub on the owner this often, waking no box. */
export const PR_CHECK_EVERY_MS = 10 * 60_000;
/** A box with no ledger row is left alone this long after it was made. */
const ORPHAN_MIN_AGE_MS = 15 * 60_000;
const ARCHIVE_PAGES_MAX = 200;
const GIT_CHECK_TIMEOUT_MS = 2 * 60_000;
const BOX_SSH_TIMEOUT_MS = 60_000;
/** How long a delete waits for calls already on their way to a box. */
const DRAIN_MAX_MS = 60_000;
/** A nested box whose delete had to try again waits this long before the next try. */
const NESTED_RETRY_MS = 60 * 60_000;
/**
 * A box kept for its work is its Bot's to sort out this long (it ran the box and knows whether the
 * work matters); only a box that still holds work after it reaches the owner, on one card.
 */
export const BOT_DECIDES_MS = 60 * 60_000;
/** While its Bot decides, a kept box is checked again this often (each check wakes it). */
const HELD_CHECK_EVERY_MS = 10 * 60_000;

interface Failure {
  readonly message: string;
}

/** Everything the lifetime touches, so tests swap each part. */
export interface BoxLifetimeDeps {
  readonly sql: SqlClient.SqlClient;
  readonly instabox: InstaboxClientShape;
  readonly ownerEnvironmentId: EnvironmentId;
  /** `t3_thread_read` on the box, as this server's own full-access link. */
  readonly readThread: (
    environmentId: EnvironmentId,
    input: {
      readonly threadId: string;
      readonly view: "messages" | "activity";
      readonly limit: number;
      readonly afterPosition?: number;
      readonly maxCharsPerItem?: number;
    },
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, Failure>;
  /** Every pull request the box thread linked, in any state. */
  readonly listPullRequests: (
    environmentId: EnvironmentId,
    threadId: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly url: string; readonly state: string | null }>,
    Failure
  >;
  /** `gh` on this device. */
  readonly gh: (args: ReadonlyArray<string>) => Effect.Effect<string, Failure>;
  readonly unlink: (environmentId: EnvironmentId) => Effect.Effect<unknown, Failure>;
  /** Whether this server still holds a link to the environment (`PeerLinks.get`). */
  readonly isLinked: (environmentId: EnvironmentId) => Effect.Effect<boolean, Failure>;
  /**
   * `t3_thread_list` on the box: busy by the server's own rules, background commands included.
   * It leaves side chats out; the box's own projection over ssh adds them.
   */
  readonly listThreads: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<ReadonlyArray<BoxThreadState>, Failure>;
  /** Writes the files under `<base dir>/boxes/archive/<box>/`; answers the folder. */
  readonly writeArchive: (
    boxName: string,
    files: Readonly<Record<string, string>>,
  ) => Effect.Effect<string, Failure>;
  /** Whether a thread on this server is settled, archived or gone. */
  readonly localThreadSettled: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Puts a question card on the owner's Needs you list (in the caller's Bot chat, else the chief's).
   * Answers the card id, or null when no Bot here can hold it.
   */
  readonly raiseNeedsOwner: (input: {
    readonly key: string;
    readonly callerThreadId: string | null;
    readonly question: string;
    /** Default: Delete the box / Keep it (`NEEDS_OWNER_OPTIONS`), which Nuko acts on. */
    readonly options?: ReadonlyArray<{ readonly label: string; readonly detail?: string }>;
  }) => Effect.Effect<string | null>;
  /**
   * The answer on that card, the owner's or the chief of staff's for {{them}}: option 0 deletes,
   * any other keeps; `closed` when it was dismissed or closed unanswered.
   */
  readonly needsOwnerAnswer: (
    questionId: string,
  ) => Effect.Effect<"pending" | "delete" | "keep" | "closed">;
  /** Takes a card that no longer applies (its box is gone) off the owner's list; no-op once answered. */
  readonly closeNeedsOwner: (input: {
    readonly questionId: string;
    readonly callerThreadId: string | null;
    readonly reason: string;
  }) => Effect.Effect<void>;
  readonly wake: (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly text: string;
    readonly outcome: "completed" | "failed";
  }) => Effect.Effect<void>;
  /** Runs work past the call that asked for it (hooks from forwarded tools). */
  readonly fork: (effect: Effect.Effect<void>) => Effect.Effect<void>;
}

/** One thread on a box, as the delete compares it before and after it closes the box. */
export interface BoxThreadState {
  readonly threadId: string;
  readonly updatedAt: string;
  /** A turn runs there, or background work that can start one. */
  readonly busy: boolean;
}

export const NEEDS_OWNER_OPTIONS = [
  { label: "Delete the box", detail: "Archive the thread and git state, then delete it" },
  { label: "Keep it", detail: "Nuko stops deleting it; delete it by hand later" },
] as const;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** Archive files are plain JSON of ledger rows and a thread read, which always serialize. */
const prettyJson = (value: unknown) => JSON.stringify(value, null, 2);

const decodeGhState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ state: Schema.String })),
);

/** A turn runs there, or background work that can start one. */
const threadBusy = (thread: OrchestratorMcpThreadReadResult["thread"]) =>
  thread.activeRunId !== null || (thread.pendingBackgroundTasks ?? []).length > 0;

/** The card the owner gets for a box kept because deleting it would lose work. */
const keptQuestion = (
  row: Pick<BoxRow, "box_name">,
  lost: string,
  repositories: ReadonlyArray<string>,
  link: string | undefined,
) =>
  [
    `Box ${row.box_name} was not deleted: ${lost} would be lost${repositories.length === 0 ? "" : ` in ${repositories.join(", ")}`}.`,
    link === undefined ? "" : `Thread: ${link}.`,
    "Delete it anyway?",
  ]
    .filter((part) => part !== "")
    .join(" ");

type Outcome = "deleted" | "held" | "changed" | "retry" | "gone" | "skipped";

export const makeBoxLifetime = (deps: BoxLifetimeDeps) => {
  const { sql, instabox } = deps;
  // One lifetime step at a time: the watch, the GitHub check, the sweep and the hooks share rows.
  const lock = Semaphore.makeUnsafe(1);
  /** When a kept box was last checked while its Bot decides; a restart checks it once at once. */
  const heldCheckedAt = new Map<string, number>();
  /** Kept boxes whose thread a settle just reached: the next pass looks at them at once. */
  const lookNow = new Set<string>();

  const now = Clock.currentTimeMillis;
  const env = (row: BoxRow) => row.environment_id as EnvironmentId;

  /** The box's card, when it has one, leaves the owner's list: there is nothing left to decide. */
  const closeCard = Effect.fn("Nuko.boxCloseCard")(function* (row: BoxRow, reason: string) {
    heldCheckedAt.delete(row.id);
    const questionId = (yield* readLifetime(sql, row.id)).held_question_id;
    if (questionId === null) return;
    yield* deps.closeNeedsOwner({ questionId, callerThreadId: row.caller_thread_id, reason });
  });

  // A nested box is linked to its parent box, not here: the deps reach it through that box, and
  // it joins once the reader learned its thread (reader.ts). The reader also retires it with its
  // parent box, which these reads can no longer reach then.
  const ready = boxesIn(sql, "ready").pipe(
    Effect.map((rows) => rows.filter((row) => row.kind !== "nested" || row.thread_id !== null)),
  );

  /**
   * What the box cost: its recorded running time where the usage looks saw it (the badge's
   * figure), else every hour it existed priced as running.
   */
  const finalCostUsd = (row: BoxRow, nowMs: number) =>
    (row.box_id === null ? Effect.succeed(null) : readBoxUsage(sql, row.box_id)).pipe(
      Effect.map((recorded) =>
        recorded === null
          ? upperBoundCostUsd(row, nowMs)
          : Math.round(
              windowUsage(recorded.usage, recorded.runs, { fromMs: 0, toMs: nowMs, nowMs })
                .costUsd * 10_000,
            ) / 10_000,
      ),
      Effect.orElseSucceed(() => upperBoundCostUsd(row, nowMs)),
    );

  /**
   * The row as it is now, or null once it is no longer ready: a pass works from a list read before
   * it, and a parent's delete may have removed a child box on that list already.
   */
  const stillReady = (row: BoxRow) =>
    readBox(sql, row.id).pipe(
      Effect.map((current) => (current?.state === "ready" ? current : null)),
    );

  /** The box is gone (deleted by hand, or its delete finished elsewhere): stop costing. */
  const markGone = Effect.fn("Nuko.boxMarkGone")(function* (stale: BoxRow, detail: string) {
    const row = yield* stillReady(stale);
    if (row === null) return;
    const nowMs = yield* now;
    if (row.environment_id !== null) {
      managedBoxes.delete(row.environment_id);
      yield* deps.unlink(env(row)).pipe(Effect.ignore);
    }
    yield* updateBox(sql, row.id, { state: "deleted", step: "deleted", ended_at: iso(nowMs) });
    yield* closeCard(row, "The box is gone.");
    yield* updateLifetime(sql, row.id, {
      watching: 0,
      tail_read: 0,
      delete_reason: "gone",
      final_cost_usd: yield* finalCostUsd(row, nowMs),
      last_error: detail,
    });
    // Its child boxes are checked at the next rule tick, under the lock.
    yield* Effect.logInfo("A Nuko box is gone.", { box: row.box_name, detail });
  });

  /** After a failed read: the box gone means the row is done; anything else is tried again. */
  const afterReadFailure = Effect.fn("Nuko.boxAfterReadFailure")(function* (
    row: BoxRow,
    message: string,
  ) {
    yield* updateLifetime(sql, row.id, { last_error: redact(message) });
    if (row.box_id === null) return "retry" as const;
    const box = yield* instabox.get(row.box_id).pipe(Effect.orElseSucceed(() => undefined));
    if (box === null) {
      yield* markGone(row, "the box is no longer on instabox");
      return "gone" as const;
    }
    return "retry" as const;
  });

  /** Records the box thread's pull requests; false when the list could not be read. */
  const recordPullRequests = Effect.fn("Nuko.boxRecordPullRequests")(function* (row: BoxRow) {
    if (row.thread_id === null || row.environment_id === null) return false;
    const answer = yield* deps.listPullRequests(env(row), row.thread_id).pipe(Effect.result);
    if (answer._tag === "Failure") return false;
    const listed = answer.success;
    const checkedAt = iso(yield* now);
    for (const pr of listed) {
      const url = pullRequestUrl(pr.url);
      if (url === null) continue;
      yield* recordLinkedPullRequest(
        sql,
        row.id,
        url,
        pr.state,
        pr.state === null ? null : checkedAt,
      );
    }
    return true;
  });

  /** What one read of the box thread shows: running or not, settled or not, its `updatedAt`. */
  const applyRead = Effect.fn("Nuko.boxApplyRead")(function* (
    row: BoxRow,
    life: BoxLifetimeRow,
    read: OrchestratorMcpThreadReadResult,
  ) {
    const nowMs = yield* now;
    const thread = read.thread;
    const running = threadBusy(thread);
    const settledAt = thread.settled ? (thread.settledAt ?? iso(nowMs)) : null;
    const turnEnded = read.recentRuns[0]?.completedAt ?? iso(nowMs);
    yield* updateLifetime(sql, row.id, {
      last_read_at: iso(nowMs),
      thread_updated_at: thread.updatedAt,
      settled_at: settledAt,
      last_error: null,
      // A nested box is never watched, and its task's end comes only from its parent box's
      // ledger (reader.ts): a read here can stop its delete, never start its clock.
      ...(row.kind === "nested"
        ? { watching: 0, tail_read: 0, ...(running ? { turn_ended_at: null } : {}) }
        : running
          ? { watching: 1, tail_read: 0, turn_ended_at: null }
          : life.watching === 1
            ? { watching: 0, tail_read: 1, turn_ended_at: life.turn_ended_at ?? turnEnded }
            : { tail_read: 0, turn_ended_at: life.turn_ended_at ?? turnEnded }),
    });
  });

  const readOnce = (row: BoxRow) =>
    deps.readThread(env(row), { threadId: row.thread_id!, view: "messages", limit: 1 });

  /** Reads a watched box thread once and records what it shows. */
  const watchRow = Effect.fn("Nuko.boxWatchRow")(function* (stale: BoxRow) {
    const row = yield* stillReady(stale);
    if (row === null || row.thread_id === null || row.environment_id === null) return;
    const life = yield* readLifetime(sql, row.id);
    if (life.watching === 0 && life.tail_read === 0) return;
    // A nested box is read through its parent box, which would wake that box every minute, and
    // its end comes from that box's ledger. A row an older Nuko made as watching stops here.
    if (row.kind === "nested") {
      yield* updateLifetime(sql, row.id, { watching: 0, tail_read: 0 });
      return;
    }
    const read = yield* readOnce(row).pipe(Effect.result);
    if (read._tag === "Failure") {
      yield* afterReadFailure(row, read.failure.message);
      return;
    }
    yield* applyRead(row, life, read.success);
    // A pull request list that failed leaves the rules waiting for one more read.
    if (!(yield* recordPullRequests(row))) yield* updateLifetime(sql, row.id, { tail_read: 1 });
  });

  /** Whether a child box's parent thread settled: a box thread here, or a thread on this server. */
  const parentSettled = Effect.fn("Nuko.boxParentSettled")(function* (row: BoxRow) {
    const parent = row.parent_thread_id;
    if (parent === null) return false;
    const rows = yield* sql<BoxRow>`SELECT * FROM nuko_boxes WHERE thread_id = ${parent}`;
    const parentRow = rows[0];
    if (parentRow !== undefined) {
      if (parentRow.state === "deleted" || parentRow.state === "failed") return true;
      return (yield* readLifetime(sql, parentRow.id)).settled_at !== null;
    }
    // A nested box's parent thread is on its parent box, not here; reading it there would wake
    // that box at every rule pass. Its task's end, and its parent box's delete, cover it.
    if (row.kind === "nested") return false;
    return yield* deps.localThreadSettled(parent);
  });

  /**
   * The delete found work it would lose. The first time, the box is kept and its Bot (the thread
   * that asked for it) is told to sort the work out itself; the rules look again every ten minutes
   * and delete the box once nothing would be lost. Only a box that still holds work an hour later
   * reaches the owner, on one card for its life: no later look raises another.
   */
  const hold = Effect.fn("Nuko.boxHold")(function* (
    row: BoxRow,
    lost: string,
    repositories: ReadonlyArray<string>,
    link: string | undefined,
  ) {
    const life = yield* readLifetime(sql, row.id);
    const nowMs = yield* now;
    const question = keptQuestion(row, lost, repositories, link);
    if (life.held_reason === null) {
      heldCheckedAt.set(row.id, nowMs);
      yield* updateLifetime(sql, row.id, { held_reason: lost, held_at: iso(nowMs) });
      yield* deps.wake({
        threadId: row.caller_thread_id as ThreadId,
        key: `nuko-box:${row.id}:held`,
        outcome: "failed",
        text: [
          question.replace(/ Delete it anyway\?$/u, ""),
          renderOwnerText(
            "It is yours to sort out, not {{owner's}}: on the box, commit and push what matters and discard the rest (an agent harness's own edit to a config file is not work). Nuko looks at the box again every ten minutes, and at once when you settle its thread, and deletes it once nothing would be lost. If it still holds work in an hour, Nuko asks {{owner}} on one Delete / Keep card.",
          ),
        ].join("\n"),
      });
      return;
    }
    if (life.held_question_id !== null) return;
    const heldMs = life.held_at === null ? Number.NaN : Date.parse(life.held_at);
    if (Number.isFinite(heldMs) && nowMs - heldMs < BOT_DECIDES_MS) return;
    const questionId = yield* deps.raiseNeedsOwner({
      key: `nuko-box-kept/${row.id}`,
      callerThreadId: row.caller_thread_id,
      question,
    });
    if (questionId === null) {
      yield* Effect.logWarning(
        renderOwnerText("No Bot here can hold the card for a kept box; {{owner}} was not asked."),
        { box: row.box_name },
      );
      return;
    }
    yield* updateLifetime(sql, row.id, { held_question_id: questionId });
  });

  /** Every item of the box thread, oldest first, for the archive. */
  const fullRead = Effect.fn("Nuko.boxFullRead")(function* (row: BoxRow) {
    const pages: Array<OrchestratorMcpThreadReadResult> = [];
    let after = -1;
    for (let page = 0; page < ARCHIVE_PAGES_MAX; page++) {
      const read = yield* deps.readThread(env(row), {
        threadId: row.thread_id!,
        view: "activity",
        limit: 100,
        afterPosition: after,
        maxCharsPerItem: 20_000,
      });
      pages.push(read);
      if (!read.hasMore || read.nextPosition === null || read.nextPosition <= after) break;
      after = read.nextPosition;
    }
    return {
      thread: pages[0]?.thread ?? null,
      recentRuns: pages[0]?.recentRuns ?? [],
      items: pages.flatMap((page) => page.items),
      complete:
        pages.length < ARCHIVE_PAGES_MAX &&
        pages.every((page) => page.items.every((item) => !item.textTruncated)),
    };
  });

  /** Unlinks and removes the box, and closes its row. Shared by the delete and its resume. */
  const finish = Effect.fn("Nuko.boxFinish")(function* (
    row: BoxRow,
    reason: DeleteReason,
    archivePath: string,
  ) {
    // Saved before the unlink, so a failed unlink or a restart leaves a resume that removes the box
    // by id. A kept box whose card waits goes only by its Bot's settle; the same write marks that
    // delete to be finished, so a stop anywhere past here leaves it in the ledger.
    const before = yield* readLifetime(sql, row.id);
    const finishing =
      reason !== "owner" && before.held_reason !== null && before.held_question_id !== null ? 1 : 0;
    yield* updateLifetime(sql, row.id, {
      delete_reason: reason,
      archive_path: archivePath,
      finishing,
    });
    if (row.environment_id !== null) {
      managedBoxes.delete(row.environment_id);
      const unlinked = yield* deps.unlink(env(row)).pipe(Effect.result);
      if (unlinked._tag === "Failure") {
        const error = `unlink: ${unlinked.failure.message}`;
        const linked = yield* deps.isLinked(env(row)).pipe(Effect.result);
        if (linked._tag === "Failure") {
          // Unknown: the checkpoint stays, and the resume asks again.
          yield* updateLifetime(sql, row.id, { last_error: error });
          return "retry" as const;
        }
        if (linked.success) {
          // The link is still there, so the box can still take work: no checkpoint.
          if (row.box_url !== null) managedBoxes.set(row.environment_id, row.box_url);
          yield* updateLifetime(sql, row.id, {
            delete_reason: null,
            archive_path: null,
            finishing: 0,
            last_error: error,
          });
          return "retry" as const;
        }
        // The link is gone: nothing here can reach the box, so its removal goes on.
        yield* updateLifetime(sql, row.id, { last_error: error });
      }
    }
    if (row.box_id !== null) {
      // One try: an automatic delete's next pass checks git again before it tries once more.
      const removed = yield* instabox.remove(row.box_id).pipe(Effect.result);
      if (removed._tag === "Failure") {
        yield* updateLifetime(sql, row.id, {
          last_error: `instabox rm: ${removed.failure.message}`,
        });
        return "retry" as const;
      }
    }
    const nowMs = yield* now;
    yield* updateBox(sql, row.id, { state: "deleted", step: "deleted", ended_at: iso(nowMs) });
    if (row.box_id !== null) yield* recordGone(sql, row.box_id, nowMs, nowMs).pipe(Effect.ignore);
    const cost = yield* finalCostUsd(row, nowMs);
    yield* closeCard(row, "Nuko deleted the box: nothing in it would be lost.");
    yield* updateLifetime(sql, row.id, {
      watching: 0,
      tail_read: 0,
      finishing: 0,
      delete_reason: reason,
      archive_path: archivePath,
      final_cost_usd: cost,
      last_error: null,
    });
    yield* Effect.logInfo("Deleted a Nuko box.", {
      box: row.box_name,
      reason,
      archive: archivePath,
      costUsd: cost,
    });
    yield* evaluateChildren(row);
    return "deleted" as const;
  });

  /** When GitHub last failed to answer for a box's pull requests; such boxes wait ten minutes. */
  const ghFailedAt = new Map<string, number>();

  /**
   * For a rule that rests on pull requests: their list as it is now (from the box when `fromBox`,
   * which needs it awake) and GitHub's state for each one not merged. Null when the rule still
   * holds, else what the delete should answer.
   */
  const pullRequestRule = Effect.fn("Nuko.boxPullRequestRule")(function* (
    row: BoxRow,
    reason: DeleteReason,
    fromBox: boolean,
  ) {
    if (reason !== "merged" && reason !== "child-finished") return null;
    if (fromBox && !(yield* recordPullRequests(row))) return "retry" as Outcome;
    for (const pr of yield* pullRequestsOf(sql, row.id))
      if (pr.state !== "merged" && !(yield* checkPullRequest(row.id, pr.url))) {
        ghFailedAt.set(row.id, yield* now);
        return "retry" as Outcome;
      }
    ghFailedAt.delete(row.id);
    const still = deleteReason({
      row,
      life: yield* readLifetime(sql, row.id),
      pullRequests: yield* pullRequestsOf(sql, row.id),
      parentSettled: yield* parentSettled(row),
      nowMs: yield* now,
    });
    return still === reason ? null : ("changed" as Outcome);
  });

  /** Runs a command on the box over ssh; true when its output carries `marker`. */
  const onBox = (boxId: string, command: string, marker: string) =>
    runOnBox(instabox, boxId, command, BOX_SSH_TIMEOUT_MS).pipe(
      Effect.map((result) => result.stdout.includes(marker)),
      Effect.orElseSucceed(() => false),
    );

  const settle = makeBoxSettle(instabox);

  /** Every thread on the box, side chats included, from its own projection over ssh. */
  const boxThreads = Effect.fn("Nuko.boxThreads")(function* (boxId: string) {
    const read = yield* runOnBox(instabox, boxId, boxThreadsCommand, BOX_SSH_TIMEOUT_MS).pipe(
      Effect.mapError((error): Failure => ({ message: `thread list: ${error.message}` })),
    );
    const threads = parseBoxThreads(read.stdout);
    if (threads === null)
      return yield* Effect.fail<Failure>({ message: "thread list did not finish on the box" });
    return threads;
  });

  /**
   * Closes the box to forwarded work, drains, takes the last look (`check`), then closes it to
   * every client and lists its threads once more. A change since `before`, or a stop before the
   * checkpoint, opens it again; after the checkpoint it stays closed through the retries.
   */
  const closeAndFinish = (
    row: BoxRow & { readonly environment_id: string; readonly box_id: string },
    reason: DeleteReason,
    archivePath: string,
    check: Effect.Effect<Outcome | null>,
    before: ReadonlyArray<BoxThreadState>,
    gitAgain: Effect.Effect<Outcome | null>,
  ) => {
    const boxEnv = row.environment_id;
    const reopen = onBox(row.box_id, openBoxCommand, "@@OPENED").pipe(
      Effect.flatMap((opened) =>
        opened
          ? Effect.void
          : Effect.logWarning("Could not open a Nuko box again after its delete stopped.", {
              box: row.box_name,
            }),
      ),
    );
    boxClosing.start(boxEnv);
    return Effect.gen(function* () {
      const drainStarted = yield* now;
      while (boxClosing.inFlight(boxEnv) > 0 && (yield* now) - drainStarted < DRAIN_MAX_MS)
        yield* Effect.sleep(Duration.seconds(1));
      if (boxClosing.inFlight(boxEnv) > 0) return "retry" as Outcome;
      const stop = yield* check;
      if (stop !== null) return stop;
      if (boxClosing.inFlight(boxEnv) > 0) return "retry" as Outcome;
      if (!(yield* onBox(row.box_id, closeBoxCommand, "@@CLOSED"))) {
        yield* reopen;
        yield* updateLifetime(sql, row.id, { last_error: "could not close the box to clients" });
        return "retry" as Outcome;
      }
      const after = yield* boxThreads(row.box_id).pipe(Effect.result);
      if (after._tag === "Failure" || !threadsUnchanged(before, after.success)) {
        yield* reopen;
        return after._tag === "Failure" ? ("retry" as Outcome) : ("changed" as Outcome);
      }
      // A file saved through a terminal already open there leaves the threads as they were.
      const changed = yield* gitAgain;
      if (changed !== null) {
        yield* reopen;
        return changed;
      }
      const done = yield* finish(row, reason, archivePath);
      if (done !== "deleted" && (yield* readLifetime(sql, row.id)).delete_reason === null)
        yield* reopen;
      return done;
    }).pipe(Effect.ensuring(Effect.sync(() => boxClosing.end(boxEnv))));
  };

  /**
   * The delete sequence: re-read the thread and stop if it changed since the read the decision
   * came from; check git on the box and keep it, with a card for the owner, if work would be lost;
   * archive on the owner; unlink; `instabox rm` by id; mark the row deleted with its cost.
   */
  const deleteBox = Effect.fn("Nuko.boxDelete")(
    function* (stale: BoxRow, reason: DeleteReason) {
      const row = yield* stillReady(stale);
      if (row === null) return "skipped" as Outcome;
      const life = yield* readLifetime(sql, row.id);
      // A delete cut short at its last steps (an unlink or instabox rm that failed, a restart).
      if (life.delete_reason !== null && life.archive_path !== null) {
        const linked =
          row.environment_id === null
            ? false
            : yield* deps.isLinked(env(row)).pipe(Effect.orElseSucceed(() => null));
        if (linked === null) return "retry" as Outcome;
        // The link is gone: nothing here can reach the box, so only its removal is left. It may
        // have restarted since, and a client paired there may have worked on it: it is closed
        // again first and every check runs again.
        if (!linked) {
          // the owner's Delete, given on a card for this box, is what the removal goes on with.
          const resumed = reason === "owner" ? reason : (life.delete_reason as DeleteReason);
          if (resumed === "owner") {
            yield* updateLifetime(sql, row.id, { delete_reason: resumed });
            if (row.box_id !== null && !(yield* onBox(row.box_id, closeBoxCommand, "@@CLOSED")))
              return "retry" as Outcome;
          } else if (row.box_id !== null) {
            const settled = yield* settle(row.id, row.box_id, true);
            if (settled._tag === "later") return "retry" as Outcome;
            if (settled._tag === "keep") {
              if (settled.git === null) {
                yield* updateLifetime(sql, row.id, { last_error: settled.reason });
                return "retry" as Outcome;
              }
              // New work there: the box opens again and is held, its caller told once, until
              // The owner decides.
              yield* onBox(row.box_id, openBoxCommand, "@@OPENED");
              yield* hold(
                row,
                lostWork(settled.git) ?? settled.reason,
                settled.git.repositories,
                undefined,
              );
              return "held" as Outcome;
            }
          }
          return yield* finish(row, resumed, life.archive_path);
        }
        // It stopped before the unlink: the box opens again, and the next pass decides from the
        // rules as they are now and runs every check again.
        if (row.box_id !== null && !(yield* onBox(row.box_id, openBoxCommand, "@@OPENED")))
          return "retry" as Outcome;
        yield* updateLifetime(sql, row.id, { delete_reason: null, archive_path: null });
        return "changed" as Outcome;
      }
      if (row.thread_id === null || row.environment_id === null || row.box_id === null)
        return "skipped" as Outcome;
      // GitHub first: a pull request rule that no longer holds needs no word with the box.
      const early = yield* pullRequestRule(row, reason, false);
      if (early !== null) return early;

      const reread = yield* readOnce(row).pipe(Effect.result);
      if (reread._tag === "Failure") return yield* afterReadFailure(row, reread.failure.message);
      const thread = reread.success.thread;
      if (thread.updatedAt !== life.thread_updated_at || threadBusy(thread)) {
        // Something happened since the decision, or a turn runs: look again at the next tick.
        yield* applyRead(row, life, reread.success);
        return "changed" as Outcome;
      }
      // A rule that rests on pull requests needs the box's list as it is now.
      const listed = yield* pullRequestRule(row, reason, true);
      if (listed !== null) return listed;
      // Every thread on the box, not only its own: another one or a side chat there may run.
      const threadsBefore = yield* boxThreads(row.box_id).pipe(Effect.result);
      if (threadsBefore._tag === "Failure") {
        yield* updateLifetime(sql, row.id, {
          last_error: `thread list: ${redact(threadsBefore.failure.message)}`,
        });
        return "retry" as Outcome;
      }
      const listedBefore = yield* deps.listThreads(env(row)).pipe(Effect.result);
      if (listedBefore._tag === "Failure") {
        yield* updateLifetime(sql, row.id, {
          last_error: `thread list: ${redact(listedBefore.failure.message)}`,
        });
        return "retry" as Outcome;
      }
      if ([...threadsBefore.success, ...listedBefore.success].some((other) => other.busy))
        return "changed" as Outcome;

      const checked = yield* runOnBox(
        instabox,
        row.box_id,
        gitCheckCommand(row.id, thread.worktreePath),
        GIT_CHECK_TIMEOUT_MS,
      ).pipe(Effect.result);
      const git = checked._tag === "Success" ? parseGitCheck(checked.success.stdout) : null;
      if (git === null) {
        yield* updateLifetime(sql, row.id, {
          last_error:
            checked._tag === "Failure"
              ? `git check: ${checked.failure.message}`
              : "git check did not finish on the box",
        });
        return "retry" as Outcome;
      }
      // This delete archives git.txt, harness churn and its diff included.
      const lost = lostWork(git, true);
      if (lost !== null && reason !== "owner") {
        yield* hold(row, lost, git.repositories, thread.link);
        return "held" as Outcome;
      }

      const archived = yield* Effect.gen(function* () {
        const full = yield* fullRead(row);
        const pullRequests = yield* pullRequestsOf(sql, row.id);
        const saved = yield* readBox(sql, row.id);
        return yield* deps.writeArchive(row.box_name, {
          "thread.json": prettyJson(full),
          "pull-requests.json": prettyJson(pullRequests),
          "git.txt": formatGitState(git),
          "box.json": prettyJson({
            box: saved ?? row,
            lifetime: life,
            reason,
            archivedAt: iso(yield* now),
          }),
        });
      }).pipe(Effect.result);
      if (archived._tag === "Failure") {
        yield* updateLifetime(sql, row.id, { last_error: `archive: ${archived.failure.message}` });
        return "retry" as Outcome;
      }
      // From here the box takes no new work until it is gone or the delete stops; one last look
      // at the thread and its pull requests, which may have changed during the check and archive.
      const lastLook = Effect.gen(function* () {
        const last = yield* readOnce(row).pipe(Effect.result);
        if (last._tag === "Failure") return yield* afterReadFailure(row, last.failure.message);
        if (last.success.thread.updatedAt !== thread.updatedAt || threadBusy(last.success.thread)) {
          yield* applyRead(row, life, last.success);
          return "changed" as Outcome;
        }
        return yield* pullRequestRule(row, reason, true);
      });
      const boxId = row.box_id;
      // An automatic delete checks git once more with the box closed; the owner's Delete does not.
      const gitAgain = Effect.gen(function* () {
        if (reason === "owner") return null;
        const again = yield* runOnBox(
          instabox,
          boxId,
          gitCheckCommand(row.id, thread.worktreePath),
          GIT_CHECK_TIMEOUT_MS,
        ).pipe(Effect.result);
        const state = again._tag === "Success" ? parseGitCheck(again.success.stdout) : null;
        if (state === null) {
          yield* updateLifetime(sql, row.id, {
            last_error: "git check after closing the box did not finish",
          });
          return "retry" as Outcome;
        }
        const lostNow = lostWork(state, true);
        if (lostNow === null) return null;
        yield* hold(row, lostNow, state.repositories, thread.link);
        return "held" as Outcome;
      });
      return yield* closeAndFinish(
        { ...row, environment_id: row.environment_id, box_id: row.box_id },
        reason,
        archived.success,
        lastLook.pipe(Effect.catchCause(() => Effect.succeed("retry" as Outcome))),
        threadsBefore.success,
        gitAgain.pipe(Effect.catchCause(() => Effect.succeed("retry" as Outcome))),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("A Nuko box delete step failed.", { cause }).pipe(
        Effect.as("retry" as Outcome),
      ),
    ),
  );

  /**
   * When a nested box's delete last had to stop and try again. Its reads go through its parent
   * box and wake it, so a parent box or child link that cannot answer is asked once an hour, not
   * at every rule pass.
   */
  const nestedRetryAt = new Map<string, number>();

  const deleteNestedAware = Effect.fn("Nuko.boxDeleteNestedAware")(function* (
    row: BoxRow,
    reason: DeleteReason,
  ) {
    if (row.kind !== "nested") return yield* deleteBox(row, reason);
    const failedAt = nestedRetryAt.get(row.id);
    if (failedAt !== undefined && (yield* now) - failedAt < NESTED_RETRY_MS)
      return "skipped" as Outcome;
    const outcome = yield* deleteBox(row, reason);
    if (outcome === "retry") nestedRetryAt.set(row.id, yield* now);
    else nestedRetryAt.delete(row.id);
    return outcome;
  });

  /** Applies the rules to one idle box, and the owner's answer to one he was asked about. */
  /**
   * Why a kept box would go now: a delete past its checkpoint goes on from there; else the rules
   * as they are now, its expiry included.
   */
  const heldReason = Effect.fn("Nuko.boxHeldReason")(function* (
    row: BoxRow,
    life: BoxLifetimeRow,
    nowMs: number,
  ) {
    if (life.delete_reason !== null && life.archive_path !== null)
      return life.delete_reason as DeleteReason;
    return (
      deleteReason({
        row,
        life,
        pullRequests: yield* pullRequestsOf(sql, row.id),
        parentSettled: yield* parentSettled(row),
        nowMs,
      }) ?? (Date.parse(row.expires_at) <= nowMs ? ("expired" as const) : null)
    );
  });

  const evaluate = Effect.fn("Nuko.boxEvaluate")(function* (stale: BoxRow) {
    const row = yield* stillReady(stale);
    if (row === null) return "skipped" as const;
    const life = yield* readLifetime(sql, row.id);
    if (life.kept_by_owner === 1) return "skipped" as const;
    if (life.held_reason !== null) {
      if (life.held_question_id === null) {
        // Its Bot decides: the guarded delete runs again every ten minutes from the rules as they
        // are now. Nothing lost now deletes the box; past the hour, the look raises the card.
        const nowMs = yield* now;
        const checked = heldCheckedAt.get(row.id);
        if (checked !== undefined && nowMs - checked < HELD_CHECK_EVERY_MS)
          return "skipped" as const;
        lookNow.delete(row.id);
        heldCheckedAt.set(row.id, nowMs);
        const reason = yield* heldReason(row, life, nowMs);
        if (reason === null) {
          // The rules no longer delete it (its thread unsettled, a pull request reopened): there
          // is nothing to keep it against, and a later delete checks its work again.
          yield* updateLifetime(sql, row.id, { held_reason: null, held_at: null });
          heldCheckedAt.delete(row.id);
          return "skipped" as const;
        }
        return yield* deleteNestedAware(row, reason);
      }
      const answer = yield* deps.needsOwnerAnswer(life.held_question_id);
      if (answer === "delete") return yield* deleteNestedAware(row, "owner");
      if (answer === "keep" || answer === "closed") {
        yield* updateLifetime(sql, row.id, { kept_by_owner: 1 });
        return "skipped" as const;
      }
      // While the card waits the box is not woken, except when its Bot settles the thread again
      // (that says the work is sorted out, so the guarded delete runs once more and its card
      // closes if the box goes), and to finish such a delete that stopped past its checkpoint.
      if (life.finishing === 1 || lookNow.delete(row.id)) {
        const reason = yield* heldReason(row, life, yield* now);
        if (reason === null) {
          yield* updateLifetime(sql, row.id, { finishing: 0 });
          return "skipped" as const;
        }
        const outcome = yield* deleteNestedAware(row, reason);
        const after = yield* readLifetime(sql, row.id);
        // Held again (new work found) or gone: no more tries until the next settle or answer.
        const finishing =
          outcome === "retry" && after.delete_reason !== null && after.archive_path !== null
            ? 1
            : 0;
        if (after.finishing !== finishing) yield* updateLifetime(sql, row.id, { finishing });
        return outcome;
      }
      return "skipped" as const;
    }
    if (life.delete_reason !== null && life.archive_path !== null)
      return yield* deleteNestedAware(row, life.delete_reason as DeleteReason);
    if (life.watching === 1 || life.tail_read === 1) return "skipped" as const;
    const reason = deleteReason({
      row,
      life,
      pullRequests: yield* pullRequestsOf(sql, row.id),
      parentSettled: yield* parentSettled(row),
      nowMs: yield* now,
    });
    if (reason === null) return "skipped" as const;
    const failedAt = ghFailedAt.get(row.id);
    if (
      (reason === "merged" || reason === "child-finished") &&
      failedAt !== undefined &&
      (yield* now) - failedAt < PR_CHECK_EVERY_MS
    )
      return "skipped" as const;
    return yield* deleteNestedAware(row, reason);
  });

  /** Child boxes of a box that just went: their parent thread is gone with it. */
  const evaluateChildren = (row: BoxRow): Effect.Effect<void> =>
    row.thread_id === null
      ? Effect.void
      : sql<BoxRow>`
          SELECT * FROM nuko_boxes WHERE parent_thread_id = ${row.thread_id} AND state = 'ready'
        `.pipe(
          Effect.flatMap((children) => Effect.forEach(children, evaluate, { discard: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check child boxes.", { cause }),
          ),
        );

  const each = <A, E>(rows: ReadonlyArray<BoxRow>, step: (row: BoxRow) => Effect.Effect<A, E>) =>
    Effect.forEach(
      rows,
      (row) =>
        step(row).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A Nuko box lifetime step failed.", { box: row.box_name, cause }),
          ),
        ),
      { discard: true },
    );

  /**
   * Every minute: reads each box thread with a running turn (that read also keeps the box awake),
   * then applies the rules to the idle ones from the ledger alone.
   */
  /** Outside the lock: a slow sweep or delete must not stop the reads that keep a turn awake. */
  const readTick = Effect.fn("Nuko.boxReadTick")(function* () {
    yield* each(yield* ready, watchRow);
  });

  const ruleTick = Effect.fn("Nuko.boxRuleTick")(function* () {
    yield* each(yield* ready, evaluate);
  }, lock.withPermits(1));

  /** One read pass, then one rule pass; the layer runs the two on their own schedules. */
  const watchTick = Effect.fn("Nuko.boxWatchTick")(function* () {
    yield* readTick();
    yield* ruleTick();
  });

  const checkPullRequest = Effect.fn("Nuko.boxCheckPullRequest")(function* (
    rowId: string,
    url: string,
  ) {
    const answer = yield* deps.gh(["pr", "view", url, "--json", "state"]).pipe(Effect.result);
    if (answer._tag === "Failure") return false;
    const decoded = yield* decodeGhState(answer.success).pipe(Effect.result);
    const state = decoded._tag === "Success" ? pullRequestState(decoded.success.state) : null;
    if (state === null) return false;
    yield* upsertPullRequest(sql, rowId, url, state, iso(yield* now));
    return true;
  });

  /** Boxes past `expires-at`, and this server's boxes with no ledger row; never another's. */
  const sweepInstabox = Effect.fn("Nuko.boxSweepInstabox")(function* () {
    // Read before the listing, so a box made while it runs is never taken for a missing one.
    const rows = yield* sql<BoxRow>`SELECT * FROM nuko_boxes`;
    // A row is written before its box and never removed: none means this server made no box.
    if (rows.length === 0) return;
    const listed = yield* instabox
      .list({ "managed-by": "nuko", "owner-env": deps.ownerEnvironmentId })
      .pipe(Effect.result);
    if (listed._tag === "Failure") {
      yield* Effect.logWarning("Could not list Nuko boxes for the sweep.", {
        error: listed.failure.message,
      });
      return;
    }
    const nowMs = yield* now;
    const mine = listed.success.filter(
      (box) =>
        box.metadata["managed-by"] === "nuko" &&
        box.metadata["owner-env"] === deps.ownerEnvironmentId &&
        box.state !== "deleting" &&
        box.state !== "deleted",
    );
    const byBox = new Map(rows.flatMap((row) => (row.box_id === null ? [] : [[row.box_id, row]])));
    const byRequest = new Map(rows.map((row) => [row.id, row]));
    const listedIds = new Set(mine.map((box) => box.id));

    for (const row of rows) {
      if (row.state !== "ready" || row.box_id === null || listedIds.has(row.box_id)) continue;
      // Only instabox's own "no such box" counts; a failed lookup leaves the row for next time.
      const box = yield* instabox.get(row.box_id).pipe(Effect.orElseSucceed(() => undefined));
      if (box === null) yield* markGone(row, "the box is no longer on instabox");
    }

    for (const row of rows) {
      if (row.state !== "ready") continue;
      const expires = Date.parse(row.expires_at);
      if (!Number.isFinite(expires) || expires > nowMs) continue;
      const life = yield* readLifetime(sql, row.id);
      // A box the owner keeps, or one waiting on his answer, stays his call.
      if (life.kept_by_owner === 1 || life.held_reason !== null) continue;
      const current = yield* readBox(sql, row.id);
      if (current?.state === "ready") yield* deleteNestedAware(current, "expired");
    }

    // An orphan's card leaves the list once its box is gone, deleted here or by hand.
    for (const card of yield* orphanCards(sql)) {
      if (listedIds.has(card.box_id)) continue;
      const gone = yield* instabox.get(card.box_id).pipe(Effect.orElseSucceed(() => undefined));
      if (gone !== null) continue;
      yield* deps.closeNeedsOwner({
        questionId: card.question_id,
        callerThreadId: card.caller_thread_id,
        reason: "The box is gone.",
      });
      yield* forgetOrphanCard(sql, card.box_id);
    }

    for (const box of mine) {
      const request = box.metadata["nuko-request"];
      if (byBox.has(box.id) || (request !== undefined && byRequest.has(request))) continue;
      // A box of unknown age may be one a launch is still making.
      const created = box.createdAt === null ? Number.NaN : Date.parse(box.createdAt);
      if (!Number.isFinite(created) || nowMs - created < ORPHAN_MIN_AGE_MS) continue;
      const tracked = yield* sql<{ id: string }>`
        SELECT id FROM nuko_boxes WHERE box_id = ${box.id} OR id = ${request ?? ""}
      `;
      if (tracked.length === 0) yield* deleteOrphan(box);
    }
  });

  /** A box this server made with no ledger row: the same guard as every delete, then delete. */
  const deleteOrphan = Effect.fn("Nuko.boxDeleteOrphan")(function* (box: InstaboxBox) {
    const request = box.metadata["nuko-request"] ?? "none";
    // Its git state goes in the archive before removal, harness churn and its diff included.
    const settled = yield* settle(request, box.id, false, true);
    if (settled._tag === "later") return;
    if (settled._tag === "keep") {
      // One card for the box's life, kept in the ledger: a restart or a later pass never asks again.
      if (!settled.lost || (yield* readOrphanCard(sql, box.id)) !== null) return;
      const callerThreadId = box.metadata.thread ?? null;
      const questionId = yield* deps.raiseNeedsOwner({
        key: `nuko-box-orphan/${box.id}`,
        callerThreadId,
        question: `Box ${box.name} (${box.id}) has no record in Nuko's ledger and was not deleted: ${settled.reason}. Nuko deletes it once the work is saved; delete it by hand sooner (instabox rm by id).`,
        options: [{ label: "Got it", detail: "Nuko deletes it once its work is saved" }],
      });
      if (questionId !== null)
        yield* recordOrphanCard(sql, {
          box_id: box.id,
          question_id: questionId,
          caller_thread_id: callerThreadId,
          raised_at: iso(yield* now),
        });
      return;
    }
    const archived = yield* deps
      .writeArchive(box.name || box.id, {
        "git.txt": formatGitState(settled.git),
        "box.json": prettyJson({ box, reason: "no ledger row" }),
      })
      .pipe(Effect.result);
    const tracked = yield* sql<{ id: string }>`
      SELECT id FROM nuko_boxes WHERE box_id = ${box.id} OR id = ${request}
    `;
    if (archived._tag === "Failure" || tracked.length > 0) return yield* settled.reopen;
    const removed = yield* instabox.remove(box.id).pipe(Effect.result);
    if (removed._tag === "Failure") {
      yield* settled.reopen;
      return yield* Effect.logWarning("Could not delete a Nuko box with no ledger row.", {
        box: box.name,
        id: box.id,
        error: removed.failure.message,
      });
    }
    yield* Effect.logInfo("Deleted a Nuko box with no ledger row.", { box: box.name, id: box.id });
  });

  /**
   * Every ten minutes: pull request state from GitHub for idle boxes (waking none), the rules
   * again, and the instabox sweep.
   */
  const prTick = Effect.fn("Nuko.boxPrTick")(function* () {
    const nowMs = yield* now;
    for (const row of yield* ready) {
      const life = yield* readLifetime(sql, row.id);
      if (life.watching === 1) continue;
      // One backoff for GitHub, shared with the delete rules.
      const failedAt = ghFailedAt.get(row.id);
      if (failedAt !== undefined && nowMs - failedAt < PR_CHECK_EVERY_MS) continue;
      for (const pr of yield* pullRequestsOf(sql, row.id))
        if (pr.state !== "merged" && !(yield* checkPullRequest(row.id, pr.url))) {
          ghFailedAt.set(row.id, nowMs);
          break;
        }
      yield* updateLifetime(sql, row.id, { last_pr_check_at: iso(nowMs) });
    }
    yield* each(yield* ready, evaluate);
    yield* sweepInstabox();
  }, lock.withPermits(1));

  const rowFor = Effect.fn("Nuko.boxRowFor")(function* (
    environmentId: string,
    threadId: string | undefined,
  ) {
    const rows = yield* ready;
    return rows.find(
      (row) =>
        row.environment_id === environmentId &&
        (threadId === undefined || row.thread_id === threadId),
    );
  });

  /** A turn started on a box thread (a message sent there, a task handed to it): watch it. */
  const noteTurnStarted = Effect.fn("Nuko.boxNoteTurnStarted")(function* (
    environmentId: string,
    threadId?: string,
  ) {
    const row = yield* rowFor(environmentId, threadId);
    if (row === undefined) return;
    yield* updateLifetime(sql, row.id, { watching: 1, tail_read: 0, turn_ended_at: null });
  });

  /** Reads one box thread now and applies the rules: a settle the owner forwarded is seen at once. */
  const checkNow = Effect.fn("Nuko.boxCheckNow")(function* (
    environmentId: string,
    threadId: string | undefined,
  ) {
    const row = yield* rowFor(environmentId, threadId);
    if (row === undefined || row.thread_id === null) return;
    const life = yield* readLifetime(sql, row.id);
    const read = yield* readOnce(row).pipe(Effect.result);
    if (read._tag === "Failure") {
      yield* afterReadFailure(row, read.failure.message);
      return;
    }
    yield* applyRead(row, life, read.success);
    // A settle forwarded from its Bot is how it says it sorted a kept box out: look now.
    heldCheckedAt.delete(row.id);
    lookNow.add(row.id);
    // Not a turn end: the tail read is for a watch that saw one.
    yield* updateLifetime(sql, row.id, { tail_read: 0 });
    yield* recordPullRequests(row);
    yield* evaluate((yield* readBox(sql, row.id)) ?? row);
  }, lock.withPermits(1));

  /**
   * A T3 tool this server forwarded to a box succeeded. A send starts a turn there; a settle is
   * checked at once (or watched to its turn end when it applies then); an unsettle clears it.
   */
  const noteForwarded = (
    environmentId: string,
    tool: string,
    params: unknown,
    result: unknown,
  ): Effect.Effect<void> => {
    const input = (params ?? {}) as { readonly threadId?: unknown; readonly action?: unknown };
    const threadId = typeof input.threadId === "string" ? input.threadId : undefined;
    const run = <E>(effect: Effect.Effect<void, E>) =>
      deps.fork(
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A Nuko box hook failed.", { environmentId, tool, cause }),
          ),
        ),
      );
    if (tool === "t3_thread_send" && threadId !== undefined)
      return run(noteTurnStarted(environmentId, threadId));
    if (tool !== "t3_thread_organize" || threadId === undefined) return Effect.void;
    if (input.action === "settle") {
      const later =
        typeof result === "object" && result !== null && "settlesWhenTurnEnds" in result;
      return run(
        later ? noteTurnStarted(environmentId, threadId) : checkNow(environmentId, threadId),
      );
    }
    if (input.action === "unsettle")
      return run(
        rowFor(environmentId, threadId).pipe(
          Effect.flatMap((row) =>
            row === undefined ? Effect.void : updateLifetime(sql, row.id, { settled_at: null }),
          ),
        ),
      );
    return Effect.void;
  };

  /** For delegation on boxes: a parent thread settled, so its child boxes are checked now. */
  const onParentSettled = Effect.fn("Nuko.boxOnParentSettled")(function* (parentThreadId: string) {
    const children = yield* sql<BoxRow>`
      SELECT * FROM nuko_boxes WHERE parent_thread_id = ${parentThreadId} AND state = 'ready'
    `;
    yield* each(children, evaluate);
  }, lock.withPermits(1));

  /** The ledger rows of a parent thread's child boxes, any state. */
  const childBoxesOf = (parentThreadId: string) =>
    sql<BoxRow>`SELECT * FROM nuko_boxes WHERE parent_thread_id = ${parentThreadId}`;

  return {
    init: ensureLifetimeTables(sql),
    watchTick,
    readTick,
    ruleTick,
    prTick,
    noteTurnStarted,
    noteForwarded,
    checkNow,
    onParentSettled,
    childBoxesOf,
    /** Exposed for tests and a hand-run delete; takes the lifetime lock. */
    deleteBox: (row: BoxRow, reason: DeleteReason) => lock.withPermits(1)(deleteBox(row, reason)),
    /**
     * Runs another step on box rows (the parent-gone fallback) only while no lifetime step runs,
     * so it never acts between a delete's checks and its checkpoint; skipped when one runs.
     */
    exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      lock.withPermitsIfAvailable(1)(effect).pipe(Effect.asVoid),
  };
};

export type BoxLifetime = ReturnType<typeof makeBoxLifetime>;
