import {
  EnvironmentId,
  maxStandbyFailureReasonLength,
  type StandbyBotRef,
  type StandbyChatCopy,
  type StandbyChatGetInput,
  type StandbyChatSendInput,
  type StandbyChatSendResult,
  type StandbyChatView,
  type StandbyEnrollmentDecision,
  type StandbyExchange,
  type StandbyHandBack,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { SqlClient } from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { forkParked } from "../../serverActivation.ts";
import {
  addExchange,
  clearReturnedJournal,
  ensureChatTables,
  finishExchange,
  interruptPendingExchanges,
  readJournal,
  saveChatSupport,
  sealOpenJournal,
  wasReturned,
} from "./chatStore.ts";
import type { StandbyCopyRow } from "./copyStore.ts";
import { ensureHandBackTables, readHandBackHistory } from "./handBack.ts";
import {
  applyProbe,
  canAnswerFromStandby,
  type Contact,
  heardHome,
  initialContact,
} from "./homeContact.ts";
import {
  isStandbyError,
  maxHandBackBytes,
  probeHome,
  sendCopyRequest,
  standbyError,
  type Enrollment,
} from "./peerCopy.ts";
import { StandbySnapshot } from "./snapshot.ts";
import { standbyApprovals } from "./standbyApproval.ts";
import { ensureStandInThread, generateStandbyReply, standbyReplyModel } from "./standbyReply.ts";

type CopyOwner = Pick<StandbyCopyRow, "home" | "bot"> & { readonly enrollment_id: string };
interface ReceivedCopy extends StandbyCopyRow {
  readonly enrollment_id: string;
}

const decodeSnapshot = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(StandbySnapshot)),
);
const storageError = () => standbyError("This machine could not read or save the standby chat.");
const keyOf = (pair: Enrollment) => JSON.stringify([pair.home, pair.bot]);
const chatBytes = (history: readonly StandbyExchange[]) =>
  Buffer.byteLength(JSON.stringify(history), "utf8");
const unavailable = () => standbyError("No usable copy is available for this bot.");
const POLL_INTERVAL = "5 seconds";
const ACTIVE_WATCH_MS = 45_000;
const IDLE_CONTACT_GAP_MS = 25_000;

const activitySummary = (exchanges: readonly StandbyExchange[]) => {
  const answered = exchanges.filter((exchange) => exchange.status === "answered").length;
  return `Standby received ${exchanges.length} messages and answered ${answered}. No work or routines were started by standby.`;
};

export const makeStandbyChat = Effect.fn("StandbyChat.make")(function* (
  sql: SqlClient,
  local: EnvironmentId,
  requireLinks: Effect.Effect<void, import("@t3tools/contracts").StandbyError>,
) {
  yield* ensureChatTables(sql).pipe(Effect.mapError(storageError));
  yield* ensureHandBackTables(sql).pipe(Effect.mapError(storageError));
  yield* interruptPendingExchanges(sql).pipe(Effect.mapError(storageError));
  const scope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof probeHome>>
    | Effect.Services<ReturnType<typeof sendCopyRequest>>
    | Effect.Services<ReturnType<typeof ensureStandInThread>>
    | Effect.Services<ReturnType<typeof generateStandbyReply>>
    | Effect.Services<ReturnType<typeof standbyReplyModel>>
  >();
  const lock = yield* Semaphore.make(1);
  const returnLock = yield* Semaphore.make(1);
  const approvals = yield* standbyApprovals(sql);
  const contacts = new Map<string, Contact>();
  const lastContactChecks = new Map<string, number>();
  const clock = yield* Clock.Clock;
  const monotonicNow = () => Number(clock.currentTimeNanosUnsafe() / 1_000_000n);
  let hasPendingJournals = true;
  let journalEpoch = 0;
  const pendingJournalIds = new Set<string>();
  const activeWatches = new Map<string, { readonly pair: Enrollment; readonly until: number }>();
  const oneShotProbes = new Map<string, Enrollment>();
  let wakeDeferred = Deferred.makeUnsafe<void>();
  let wakeRequested = false;

  const wakePoll = () => {
    wakeRequested = true;
    Deferred.doneUnsafe(wakeDeferred, Exit.void);
  };
  const resetIdleContact = (id: string, at: number) => {
    if (pendingJournalIds.has(id) || activeWatches.has(id)) return;
    lastContactChecks.delete(id);
    const existing = contacts.get(id);
    if (existing !== undefined && existing.state !== "rejected") {
      contacts.set(id, { ...initialContact(at), revision: existing.revision + 1 });
    }
  };
  const expireWatch = (id: string, now: number) => {
    const existing = activeWatches.get(id);
    if (existing !== undefined && existing.until <= now) {
      activeWatches.delete(id);
      resetIdleContact(id, now);
    }
  };
  const notePendingJournal = (id: string) => {
    journalEpoch += 1;
    hasPendingJournals = true;
    pendingJournalIds.add(id);
    wakePoll();
  };
  const watchCopy = (pair: Enrollment, immediate: boolean) => {
    const now = monotonicNow();
    expireWatch(pair.enrollmentId, now);
    const wasActive = activeWatches.has(pair.enrollmentId);
    activeWatches.set(pair.enrollmentId, { pair, until: now + ACTIVE_WATCH_MS });
    if (immediate || !wasActive || getContact(pair.enrollmentId).state === "checking") wakePoll();
  };

  const getContact = (id: string) => {
    const contact = contacts.get(id);
    if (contact !== undefined) return contact;
    const created = initialContact(monotonicNow());
    contacts.set(id, created);
    return created;
  };
  const markHome = (id: string, supportsChat: boolean) =>
    Effect.sync(() => {
      const now = monotonicNow();
      const current = getContact(id);
      const wasReachable = current.state === "reachable";
      contacts.set(id, heardHome(current, now));
      lastContactChecks.set(id, now);
      if (hasPendingJournals && !wasReachable) wakePoll();
    }).pipe(Effect.andThen(saveChatSupport(sql, id, supportsChat)), Effect.mapError(storageError));
  const retire = (id: string) =>
    lock
      .withPermit(
        sql`INSERT OR IGNORE INTO nuko_standby_chat_retiring (enrollment_id) VALUES (${id})`,
      )
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            activeWatches.delete(id);
            oneShotProbes.delete(id);
          }),
        ),
        Effect.asVoid,
        Effect.mapError(storageError),
      );
  const cleanup = (id: string) =>
    Effect.sync(() => {
      contacts.delete(id);
      lastContactChecks.delete(id);
      pendingJournalIds.delete(id);
      activeWatches.delete(id);
      oneShotProbes.delete(id);
    }).pipe(
      Effect.andThen(saveChatSupport(sql, id, false)),
      Effect.andThen(sql`DELETE FROM nuko_standby_chat_approval WHERE enrollment_id = ${id}`),
      Effect.andThen(sql`DELETE FROM nuko_standby_chat_retiring WHERE enrollment_id = ${id}`),
      Effect.asVoid,
      Effect.mapError(storageError),
    );

  const enrollment = (row: CopyOwner): Enrollment => ({
    home: EnvironmentId.make(row.home),
    standby: local,
    bot: ThreadId.make(row.bot),
    enrollmentId: row.enrollment_id,
  });

  const journalCopies = sql<CopyOwner>`
    SELECT copy.enrollment_id, copy.home, copy.bot
    FROM nuko_standby_copy AS copy
    INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
    WHERE copy.snapshot_json IS NOT NULL AND EXISTS (
      SELECT 1 FROM nuko_standby_chat AS chat WHERE chat.enrollment_id = copy.enrollment_id
    )
  `;

  const selectCopy = (ref: StandbyBotRef) =>
    sql<ReceivedCopy>`
    SELECT copy.* FROM nuko_standby_copy AS copy
    INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
    INNER JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
    WHERE copy.home = ${ref.homeEnvironmentId} AND copy.bot = ${ref.botThreadId}
      AND NOT EXISTS (SELECT 1 FROM nuko_standby_chat_retiring WHERE enrollment_id = copy.enrollment_id)
      AND copy.snapshot_json IS NOT NULL AND decision.approved = 1 ORDER BY copy.rowid DESC LIMIT 1
  `.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(storageError),
    );

  const readCopy = Effect.fn("StandbyChat.readCopy")(function* (row: ReceivedCopy) {
    if (row.snapshot_json === null) return yield* unavailable();
    const snapshot = yield* decodeSnapshot(row.snapshot_json).pipe(Effect.mapError(unavailable));
    if (snapshot.archivedAt !== null) return yield* unavailable();
    return snapshot;
  });

  const list = Effect.fn("StandbyChat.list")(function* () {
    const rows = yield* sql<
      CopyOwner & { readonly name: string | null; readonly archived: string | null }
    >`
      SELECT copy.enrollment_id, copy.home, copy.bot, json_extract(copy.snapshot_json, '$.name') AS name,
        json_extract(copy.snapshot_json, '$.archivedAt') AS archived
      FROM nuko_standby_copy AS copy
      INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
      INNER JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
      WHERE copy.snapshot_json IS NOT NULL AND decision.approved = 1 ORDER BY copy.rowid DESC
    `.pipe(Effect.mapError(storageError));
    const copies = new Map<string, StandbyChatCopy | null>();
    for (const row of rows) {
      const target = enrollment(row);
      const key = keyOf(target);
      if (copies.has(key)) continue;
      copies.set(
        key,
        row.archived === null && row.name !== null
          ? {
              homeEnvironmentId: target.home,
              botThreadId: target.bot,
              standbyEnvironmentId: local,
              name: row.name,
            }
          : null,
      );
    }
    return { copies: [...copies.values()].filter((copy) => copy !== null) };
  });

  const get = Effect.fn("StandbyChat.get")(function* (
    input: StandbyChatGetInput,
  ): Effect.fn.Return<StandbyChatView, import("@t3tools/contracts").StandbyError> {
    if (input.homeEnvironmentId === local) {
      const exchanges = yield* readHandBackHistory(sql, input.botThreadId).pipe(
        Effect.mapError(storageError),
      );
      return { ...input, state: "home", reason: null, summary: null, exchanges };
    }
    const row = yield* selectCopy(input);
    if (row === undefined) return yield* unavailable();
    const snapshot = yield* readCopy(row);
    const journals = yield* readJournal(sql, row.enrollment_id).pipe(Effect.mapError(storageError));
    if (journals.length > 0) notePendingJournal(row.enrollment_id);
    watchCopy(enrollment(row), false);
    const contact = getContact(row.enrollment_id);
    const permission = yield* requireLinks.pipe(
      Effect.match({ onSuccess: () => null, onFailure: (error) => error.message }),
    );
    const replyModelError =
      permission === null && canAnswerFromStandby(contact, monotonicNow())
        ? yield* standbyReplyModel(snapshot).pipe(
            Effect.provideContext(context),
            Effect.match({ onSuccess: () => null, onFailure: (error) => error.message }),
          )
        : null;
    const reason = permission ?? contact.reason ?? replyModelError;
    const state =
      reason !== null
        ? "unavailable"
        : canAnswerFromStandby(contact, monotonicNow())
          ? journals.length === 0
            ? "ready"
            : "serving"
          : contact.state === "reachable" && journals.length > 0
            ? "returning"
            : "waiting";
    return {
      ...input,
      state,
      reason,
      summary: snapshot.summary.text,
      exchanges: journals.map(({ exchange }) => exchange),
    };
  });

  const checkHome = Effect.fn("StandbyChat.checkHome")(function* (pair: Enrollment) {
    const startedAt = monotonicNow();
    expireWatch(pair.enrollmentId, startedAt);
    const before = getContact(pair.enrollmentId);
    const lastChecked = lastContactChecks.get(pair.enrollmentId);
    const stale =
      before.state !== "rejected" &&
      (lastChecked === undefined || startedAt - lastChecked > IDLE_CONTACT_GAP_MS);
    const baseline = stale
      ? { ...initialContact(startedAt), revision: before.revision + 1 }
      : before;
    if (stale) {
      contacts.set(pair.enrollmentId, baseline);
      lastContactChecks.set(pair.enrollmentId, startedAt);
    }
    const probe = yield* probeHome(pair).pipe(Effect.provideContext(context));
    const finishedAt = monotonicNow();
    const current = getContact(pair.enrollmentId);
    const contact = applyProbe(current, baseline.revision, probe, finishedAt);
    contacts.set(pair.enrollmentId, contact);
    lastContactChecks.set(pair.enrollmentId, finishedAt);
    return contact;
  });

  const returnPending = Effect.fn("StandbyChat.returnPending")((pair: Enrollment) =>
    returnLock.withPermit(
      Effect.gen(function* () {
        const journals = yield* lock.withPermit(
          sealOpenJournal(sql, pair.enrollmentId).pipe(
            Effect.andThen(readJournal(sql, pair.enrollmentId)),
            Effect.mapError(storageError),
          ),
        );
        const grouped = Map.groupBy(journals, ({ handBackId }) => handBackId);
        for (const [handBackId, entries] of grouped) {
          const head = entries[0]!;
          const exchanges = entries.map(({ exchange }) => exchange);
          if (exchanges.some(({ status }) => status === "pending"))
            return yield* standbyError("A standby reply is still finishing.");
          const record: StandbyHandBack = {
            handBackId,
            standbyEnvironmentId: local,
            homeRevision: head.homeRevision,
            summary: activitySummary(exchanges),
            exchanges,
          };
          yield* sendCopyRequest(pair.home, { ...pair, op: "handBack", record }).pipe(
            Effect.provideContext(context),
          );
          yield* clearReturnedJournal(sql, pair, handBackId).pipe(Effect.mapError(storageError));
        }
        pendingJournalIds.delete(pair.enrollmentId);
      }),
    ),
  );

  const send = Effect.fn("StandbyChat.send")(function* (
    input: StandbyChatSendInput,
  ): Effect.fn.Return<StandbyChatSendResult, import("@t3tools/contracts").StandbyError> {
    yield* requireLinks;
    if (input.text.trim() === "") return yield* standbyError("Write a message first.");
    const current = yield* selectCopy(input);
    if (current === undefined) return yield* unavailable();
    const pair = enrollment(current);
    const returned = () => ({ messageId: input.messageId, status: "returned" }) as const;
    if (yield* wasReturned(sql, pair, input.messageId).pipe(Effect.mapError(storageError)))
      return returned();
    const before = yield* readJournal(sql, pair.enrollmentId).pipe(Effect.mapError(storageError));
    const previous = before.find(
      ({ exchange }) => exchange.messageId === input.messageId,
    )?.exchange;
    if (previous !== undefined) {
      if (previous.text !== input.text)
        return yield* standbyError("This message ID was already used.");
      return previous;
    }
    yield* checkHome(pair);
    return yield* lock
      .withPermit(
        Effect.gen(function* () {
          const row = yield* selectCopy(input);
          if (row?.enrollment_id !== pair.enrollmentId) return yield* unavailable();
          if (yield* wasReturned(sql, pair, input.messageId)) return returned();
          const journal = yield* readJournal(sql, pair.enrollmentId);
          const history = journal.map(({ exchange }) => exchange);
          const duplicate = history.find((exchange) => exchange.messageId === input.messageId);
          if (duplicate !== undefined) {
            if (duplicate.text !== input.text)
              return yield* standbyError("This message ID was already used.");
            return duplicate;
          }
          const waiting = () =>
            standbyError("Standby is waiting to confirm that home is unavailable.");
          const contact = getContact(pair.enrollmentId);
          if (!canAnswerFromStandby(contact, monotonicNow())) {
            watchCopy(pair, false);
            return yield* standbyError(contact.reason ?? waiting().message);
          }
          if (history.some(({ status }) => status === "pending"))
            return yield* standbyError("Wait for the previous standby reply before sending again.");
          const open = journal.filter((entry) => !entry.sealed);
          // The spare budget is for this reply and its JSON encoding.
          if (
            open.length >= 200 ||
            chatBytes(open.map(({ exchange }) => exchange)) > maxHandBackBytes - 160_000
          )
            return yield* standbyError(
              "The standby chat is full. It can continue after home receives these messages.",
            );
          const copy = yield* readCopy(row);
          yield* standbyReplyModel(copy).pipe(Effect.provideContext(context));
          const localThread = yield* ensureStandInThread(pair, copy).pipe(
            Effect.provideContext(context),
          );
          const journalId = open[0]?.handBackId ?? (yield* random.uuidV4());
          const exchange: StandbyExchange = {
            messageId: input.messageId,
            text: input.text,
            receivedAt: DateTime.formatIso(yield* DateTime.now),
            reply: null,
            status: "pending",
            memoryUnavailable: false,
          };
          if (!canAnswerFromStandby(getContact(pair.enrollmentId), monotonicNow())) {
            watchCopy(pair, false);
            return yield* waiting();
          }
          yield* Effect.uninterruptible(
            addExchange(
              sql,
              pair.enrollmentId,
              journalId,
              open[0]?.homeRevision ?? row.revision,
              localThread,
              exchange,
            ).pipe(
              Effect.tap(() => Effect.sync(() => notePendingJournal(pair.enrollmentId))),
              Effect.andThen(
                generateStandbyReply(copy, history, input.text).pipe(
                  Effect.provideContext(context),
                  Effect.match({
                    onFailure: (error): StandbyExchange => ({
                      ...exchange,
                      status: "failed",
                      failureReason: error.message.slice(0, maxStandbyFailureReasonLength),
                    }),
                    onSuccess: ({ reply, memoryUnavailable }): StandbyExchange => ({
                      ...exchange,
                      reply,
                      memoryUnavailable,
                      status: "answered",
                    }),
                  }),
                  Effect.flatMap((result) => finishExchange(sql, pair.enrollmentId, result)),
                  Effect.tap(() => Effect.sync(wakePoll)),
                  Effect.catch(() => Effect.logWarning("A standby reply could not be saved.")),
                  Effect.interruptible,
                  Effect.forkIn(scope),
                ),
              ),
            ),
          );
          return exchange;
        }),
      )
      .pipe(Effect.mapError((error) => (isStandbyError(error) ? error : storageError())));
  });

  const poll = Effect.fn("StandbyChat.poll")(function* () {
    const enabled = yield* requireLinks.pipe(Effect.isSuccess);
    if (!enabled) {
      oneShotProbes.clear();
      activeWatches.clear();
      return false;
    }
    const epoch = journalEpoch;
    const journalRows = hasPendingJournals ? yield* journalCopies : [];
    const journalIds = new Set<string>();
    const targets = new Map<string, Enrollment>();
    for (const row of journalRows) {
      const pair = enrollment(row);
      journalIds.add(pair.enrollmentId);
      pendingJournalIds.add(pair.enrollmentId);
      targets.set(pair.enrollmentId, pair);
    }
    const now = monotonicNow();
    for (const [id, watch] of activeWatches) {
      if (watch.until <= now) {
        expireWatch(id, now);
        continue;
      }
      targets.set(id, watch.pair);
    }
    const oneShotIds: string[] = [];
    for (const [id, pair] of oneShotProbes) {
      oneShotProbes.delete(id);
      oneShotIds.push(id);
      targets.set(id, pair);
    }
    let stillPending = false;
    yield* Effect.forEach(
      targets.values(),
      (pair) =>
        checkHome(pair).pipe(
          Effect.flatMap((contact) => {
            if (!journalIds.has(pair.enrollmentId)) return Effect.void;
            if (contact.state !== "reachable") {
              stillPending = true;
              return Effect.void;
            }
            return returnPending(pair).pipe(
              Effect.catch(() =>
                Effect.sync(() => {
                  stillPending = true;
                }),
              ),
            );
          }),
        ),
      { concurrency: 4, discard: true },
    );
    if (!stillPending && journalEpoch === epoch) {
      hasPendingJournals = false;
      pendingJournalIds.clear();
    }
    const after = monotonicNow();
    for (const id of activeWatches.keys()) {
      expireWatch(id, after);
    }
    for (const id of oneShotIds) {
      resetIdleContact(id, after);
    }
    return hasPendingJournals || activeWatches.size > 0 || oneShotProbes.size > 0;
  });

  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        const nextWake = Deferred.makeUnsafe<void>();
        wakeDeferred = nextWake;
        wakeRequested = false;
        const keepPolling = yield* poll().pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not check home for standby chat.").pipe(Effect.as(true)),
          ),
        );
        if (wakeRequested) return;
        if (!keepPolling) {
          yield* Deferred.await(nextWake);
        } else {
          yield* Deferred.await(nextWake).pipe(
            Effect.timeoutOrElse({ duration: POLL_INTERVAL, orElse: () => Effect.void }),
          );
        }
      }),
    ),
  );

  const decideEnrollment = Effect.fn("StandbyChat.approveOnStandby")(function* (
    input: StandbyEnrollmentDecision,
  ) {
    if (input.approved) yield* requireLinks;
    return yield* lock.withPermit(
      approvals.decide(input).pipe(
        Effect.tap(() => {
          // Approval starts a fresh observation window, and revocation closes admission.
          return Effect.sync(() => {
            const before = getContact(input.enrollmentId);
            contacts.set(input.enrollmentId, {
              ...initialContact(monotonicNow()),
              revision: before.revision + 1,
            });
            lastContactChecks.delete(input.enrollmentId);
            const pair: Enrollment = {
              home: input.homeEnvironmentId,
              standby: local,
              bot: input.botThreadId,
              enrollmentId: input.enrollmentId,
            };
            if (!input.approved) activeWatches.delete(input.enrollmentId);
            oneShotProbes.set(input.enrollmentId, pair);
            wakePoll();
          });
        }),
      ),
    );
  });
  return {
    list,
    get,
    send,
    markHome,
    returnPending,
    retire,
    cleanup,
    enrollments: approvals.list,
    approvalOf: approvals.approvalOf,
    decideEnrollment,
  };
});
