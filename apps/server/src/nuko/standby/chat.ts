import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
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
} from "@t3tools/contracts/nuko/standbyChat";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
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
const POLL_INTERVAL_MS = 5_000;
const CONFIRMED_OUTAGE_POLL_MS = 10_000;
const IDLE_HOME_POLL_MS = 5_000;
const JOURNAL_SAFETY_NET_MS = 2 * 60_000;
const ACTIVE_WATCH_MS = 45_000;
const IDLE_CONTACT_GAP_MS = 25_000;

const activitySummary = (exchanges: readonly StandbyExchange[]) => {
  const answered = exchanges.filter((exchange) => exchange.status === "answered").length;
  return `Standby received ${exchanges.length} messages and answered ${answered}. No work or routines were started by standby.`;
};

export const makeStandbyChat = Effect.fn("StandbyChat.make")(function* (
  sql: SqlClient.SqlClient,
  local: EnvironmentId,
  requireLinks: Effect.Effect<void, import("@t3tools/contracts/nuko/standby").StandbyError>,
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
  let startupSeeded = false;
  let hasPendingJournals = true;
  let lastJournalScanAt = monotonicNow();
  let journalEpoch = 0;
  const pendingJournalIds = new Set<string>();
  const approvedByHome = new Map<EnvironmentId, Map<string, Enrollment>>();
  const enrollmentHome = new Map<string, EnvironmentId>();
  const homeLastProbeAt = new Map<EnvironmentId, number>();
  const inFlightProbeStarted = new Map<string, number>();
  const directRevisions = new Map<string, number>();
  const knownChatSupport = new Map<string, boolean>();
  const inFlightHomeGroups = new Set<EnvironmentId>();
  const activeWatches = new Map<string, { readonly pair: Enrollment; readonly until: number }>();
  const oneShotProbes = new Map<string, Enrollment>();
  let wakeDeferred = Deferred.makeUnsafe<void>();
  let wakeRequested = false;

  const wakePoll = () => {
    wakeRequested = true;
    Deferred.doneUnsafe(wakeDeferred, Exit.void);
  };
  const trackApproved = (pair: Enrollment) => {
    let group = approvedByHome.get(pair.home);
    if (group === undefined) {
      group = new Map();
      approvedByHome.set(pair.home, group);
    }
    group.set(pair.enrollmentId, pair);
    enrollmentHome.set(pair.enrollmentId, pair.home);
  };
  const untrackApproved = (id: string) => {
    const home = enrollmentHome.get(id);
    if (home === undefined) return;
    enrollmentHome.delete(id);
    const group = approvedByHome.get(home);
    if (group === undefined) return;
    group.delete(id);
    if (group.size === 0) {
      approvedByHome.delete(home);
      homeLastProbeAt.delete(home);
    }
  };
  const lastContinuousActivity = (id: string) => {
    const checked = lastContactChecks.get(id);
    const inFlight = inFlightProbeStarted.get(id);
    if (checked === undefined) return inFlight;
    if (inFlight === undefined) return checked;
    return Math.max(checked, inFlight);
  };
  const hasContinuousOutage = (id: string, at: number) => {
    const home = enrollmentHome.get(id);
    if (home === undefined) return false;
    const contact = contacts.get(id);
    const activity = lastContinuousActivity(id);
    return (
      contact?.state === "unreachable" &&
      activity !== undefined &&
      at - activity <= IDLE_CONTACT_GAP_MS
    );
  };
  const resetIdleContact = (id: string, at: number) => {
    if (pendingJournalIds.has(id) || activeWatches.has(id) || hasContinuousOutage(id, at)) return;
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
    if (!wasActive) resetIdleContact(pair.enrollmentId, now);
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
      directRevisions.set(id, (directRevisions.get(id) ?? 0) + 1);
      const home = enrollmentHome.get(id);
      if (home !== undefined) {
        homeLastProbeAt.set(home, now);
        const group = approvedByHome.get(home);
        if (group !== undefined) {
          for (const memberId of group.keys()) {
            if (memberId === id) continue;
            const member = getContact(memberId);
            if (member.state !== "rejected") {
              contacts.set(memberId, heardHome(member, now));
              lastContactChecks.set(memberId, now);
            }
          }
        }
      }
      return wasReachable;
    }).pipe(
      Effect.flatMap((wasReachable) =>
        saveChatSupport(sql, id, supportsChat).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const restoredSupport = supportsChat && knownChatSupport.get(id) !== true;
              knownChatSupport.set(id, supportsChat);
              if (restoredSupport) notePendingJournal(id);
              else if (hasPendingJournals && !wasReachable) wakePoll();
            }),
          ),
        ),
      ),
      Effect.mapError(storageError),
    );
  const retire = (id: string) =>
    lock
      .withPermit(
        sql`INSERT OR IGNORE INTO nuko_standby_chat_retiring (enrollment_id) VALUES (${id})`,
      )
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            untrackApproved(id);
            activeWatches.delete(id);
            oneShotProbes.delete(id);
          }),
        ),
        Effect.asVoid,
        Effect.mapError(storageError),
      );
  const cleanup = (id: string) =>
    Effect.sync(() => {
      untrackApproved(id);
      contacts.delete(id);
      lastContactChecks.delete(id);
      inFlightProbeStarted.delete(id);
      directRevisions.delete(id);
      knownChatSupport.delete(id);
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

  const startupCopies = sql<
    CopyOwner & { readonly approved: number | null; readonly has_journal: number }
  >`
    SELECT copy.enrollment_id, copy.home, copy.bot, decision.approved,
      EXISTS (SELECT 1 FROM nuko_standby_chat AS chat WHERE chat.enrollment_id = copy.enrollment_id) AS has_journal
    FROM nuko_standby_copy AS copy
    INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
    LEFT JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
    WHERE copy.snapshot_json IS NOT NULL AND (
      decision.approved = 1 OR EXISTS (
        SELECT 1 FROM nuko_standby_chat AS chat WHERE chat.enrollment_id = copy.enrollment_id
      )
    )
  `.pipe(NodeSqliteClient.readOnly);

  const journalCopies = () =>
    sql<CopyOwner>`
    SELECT copy.enrollment_id, copy.home, copy.bot
    FROM nuko_standby_copy AS copy
    INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
    WHERE copy.snapshot_json IS NOT NULL AND EXISTS (
      SELECT 1 FROM nuko_standby_chat AS chat WHERE chat.enrollment_id = copy.enrollment_id
    )
  `.pipe(NodeSqliteClient.readOnly);

  const selectCopy = (ref: StandbyBotRef) =>
    sql<ReceivedCopy>`
    SELECT copy.* FROM nuko_standby_copy AS copy
    INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
    INNER JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
    WHERE copy.home = ${ref.homeEnvironmentId} AND copy.bot = ${ref.botThreadId}
      AND NOT EXISTS (SELECT 1 FROM nuko_standby_chat_retiring WHERE enrollment_id = copy.enrollment_id)
      AND copy.snapshot_json IS NOT NULL AND decision.approved = 1 ORDER BY copy.rowid DESC LIMIT 1
  `.pipe(
      NodeSqliteClient.readOnly,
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
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storageError));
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
  ): Effect.fn.Return<StandbyChatView, import("@t3tools/contracts/nuko/standby").StandbyError> {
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

  const prepareContactForProbe = (id: string, startedAt: number) => {
    expireWatch(id, startedAt);
    const before = getContact(id);
    const lastActivity = lastContinuousActivity(id);
    const activelyMonitoredOutage =
      before.state === "unreachable" && (activeWatches.has(id) || pendingJournalIds.has(id));
    const stale =
      before.state !== "rejected" &&
      !activelyMonitoredOutage &&
      (lastActivity === undefined || startedAt - lastActivity > IDLE_CONTACT_GAP_MS);
    const baseline = stale
      ? { ...initialContact(startedAt), revision: before.revision + 1 }
      : before;
    if (stale) {
      contacts.set(id, baseline);
      lastContactChecks.set(id, startedAt);
    }
    return baseline;
  };

  const checkHome = Effect.fn("StandbyChat.checkHome")(function* (pair: Enrollment) {
    const startedAt = monotonicNow();
    const baseline = prepareContactForProbe(pair.enrollmentId, startedAt);
    const ownRev = directRevisions.get(pair.enrollmentId) ?? 0;
    const prevInFlight = inFlightProbeStarted.get(pair.enrollmentId);
    inFlightProbeStarted.set(pair.enrollmentId, startedAt);
    const probe = yield* probeHome(pair).pipe(
      Effect.provideContext(context),
      Effect.ensuring(
        Effect.sync(() => {
          if (inFlightProbeStarted.get(pair.enrollmentId) === startedAt) {
            if (prevInFlight === undefined) inFlightProbeStarted.delete(pair.enrollmentId);
            else inFlightProbeStarted.set(pair.enrollmentId, prevInFlight);
          }
        }),
      ),
    );
    const finishedAt = monotonicNow();
    const current = getContact(pair.enrollmentId);
    const contact =
      probe.state === "rejected" && (directRevisions.get(pair.enrollmentId) ?? 0) === ownRev
        ? { ...current, since: finishedAt, state: "rejected" as const, reason: probe.reason }
        : applyProbe(current, baseline.revision, probe, finishedAt);
    contacts.set(pair.enrollmentId, contact);
    lastContactChecks.set(pair.enrollmentId, finishedAt);
    if (probe.state === "reachable") {
      directRevisions.set(pair.enrollmentId, (directRevisions.get(pair.enrollmentId) ?? 0) + 1);
      homeLastProbeAt.set(pair.home, finishedAt);
      const group = approvedByHome.get(pair.home);
      if (group !== undefined) {
        for (const memberId of group.keys()) {
          if (memberId === pair.enrollmentId) continue;
          const member = getContact(memberId);
          if (member.state !== "rejected") {
            contacts.set(memberId, heardHome(member, finishedAt));
            lastContactChecks.set(memberId, finishedAt);
          }
        }
      }
    }
    return contact;
  });

  const checkHomeGroup = Effect.fn("StandbyChat.checkHomeGroup")(function* (
    representative: Enrollment,
    group: readonly Enrollment[],
  ) {
    const startedAt = monotonicNow();
    const repOwnRev = directRevisions.get(representative.enrollmentId) ?? 0;
    const baselines = new Map<string, Contact>();
    const prevInFlight = new Map<string, number | undefined>();
    for (const member of group) {
      baselines.set(member.enrollmentId, prepareContactForProbe(member.enrollmentId, startedAt));
      prevInFlight.set(member.enrollmentId, inFlightProbeStarted.get(member.enrollmentId));
      inFlightProbeStarted.set(member.enrollmentId, startedAt);
    }
    const probe = yield* probeHome(representative).pipe(
      Effect.provideContext(context),
      Effect.ensuring(
        Effect.sync(() => {
          for (const [id, prev] of prevInFlight) {
            if (inFlightProbeStarted.get(id) === startedAt) {
              if (prev === undefined) inFlightProbeStarted.delete(id);
              else inFlightProbeStarted.set(id, prev);
            }
          }
        }),
      ),
    );
    const finishedAt = monotonicNow();
    homeLastProbeAt.set(representative.home, finishedAt);
    if (probe.state === "rejected") {
      const repBaseline = baselines.get(representative.enrollmentId)!;
      const currentRep = getContact(representative.enrollmentId);
      const repContact =
        (directRevisions.get(representative.enrollmentId) ?? 0) === repOwnRev
          ? { ...currentRep, since: finishedAt, state: "rejected" as const, reason: probe.reason }
          : applyProbe(currentRep, repBaseline.revision, probe, finishedAt);
      contacts.set(representative.enrollmentId, repContact);
      lastContactChecks.set(representative.enrollmentId, finishedAt);
      const siblings = group.filter(
        (member) => member.enrollmentId !== representative.enrollmentId,
      );
      if (siblings.length > 0) {
        yield* Effect.forEach(siblings, (member) => checkHome(member), {
          concurrency: 4,
          discard: true,
        }).pipe(Effect.forkIn(scope));
      }
      return repContact;
    }
    if (probe.state === "reachable") {
      directRevisions.set(
        representative.enrollmentId,
        (directRevisions.get(representative.enrollmentId) ?? 0) + 1,
      );
    }
    let repContact = getContact(representative.enrollmentId);
    for (const member of group) {
      const current = getContact(member.enrollmentId);
      if (member.enrollmentId !== representative.enrollmentId && current.state === "rejected") {
        continue;
      }
      const baseline = baselines.get(member.enrollmentId)!;
      const updated = applyProbe(current, baseline.revision, probe, finishedAt);
      contacts.set(member.enrollmentId, updated);
      lastContactChecks.set(member.enrollmentId, finishedAt);
      if (member.enrollmentId === representative.enrollmentId) repContact = updated;
    }
    return repContact;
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
  ): Effect.fn.Return<
    StandbyChatSendResult,
    import("@t3tools/contracts/nuko/standby").StandbyError
  > {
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

  const homeIntervalMs = (group: ReadonlyMap<string, Enrollment>, now: number) => {
    let confirmedOutage = false;
    for (const id of group.keys()) {
      const contact = contacts.get(id);
      if (contact?.state !== "unreachable") continue;
      if (!canAnswerFromStandby(contact, now)) return POLL_INTERVAL_MS;
      confirmedOutage = true;
    }
    return confirmedOutage ? CONFIRMED_OUTAGE_POLL_MS : IDLE_HOME_POLL_MS;
  };

  const poll = Effect.fn("StandbyChat.poll")(function* (): Effect.fn.Return<
    number | null,
    import("effect/sql/SqlError").SqlError
  > {
    const enabled = yield* requireLinks.pipe(Effect.isSuccess);
    if (!enabled) {
      oneShotProbes.clear();
      activeWatches.clear();
      approvedByHome.clear();
      enrollmentHome.clear();
      return null;
    }
    const now = monotonicNow();
    const epoch = journalEpoch;
    const journalIds = new Set<string>();
    const targets = new Map<string, Enrollment>();
    if (!startupSeeded) {
      startupSeeded = true;
      lastJournalScanAt = now;
      const rows = yield* startupCopies;
      for (const row of rows) {
        const pair = enrollment(row);
        knownChatSupport.set(pair.enrollmentId, true);
        if (row.approved === 1) trackApproved(pair);
        if (row.has_journal !== 0) {
          journalIds.add(pair.enrollmentId);
          pendingJournalIds.add(pair.enrollmentId);
          targets.set(pair.enrollmentId, pair);
        }
      }
    } else if (hasPendingJournals || now - lastJournalScanAt >= JOURNAL_SAFETY_NET_MS) {
      lastJournalScanAt = now;
      const journalRows = yield* journalCopies();
      for (const row of journalRows) {
        const pair = enrollment(row);
        journalIds.add(pair.enrollmentId);
        pendingJournalIds.add(pair.enrollmentId);
        targets.set(pair.enrollmentId, pair);
      }
    }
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
    const coveredHomes = new Set<EnvironmentId>();
    for (const pair of targets.values()) {
      if (approvedByHome.get(pair.home)?.has(pair.enrollmentId)) coveredHomes.add(pair.home);
    }
    const homeGroupProbes: Array<{
      readonly home: EnvironmentId;
      readonly representative: Enrollment;
      readonly group: readonly Enrollment[];
    }> = [];
    for (const [home, group] of approvedByHome) {
      if (group.size === 0 || coveredHomes.has(home) || inFlightHomeGroups.has(home)) continue;
      const lastProbe = homeLastProbeAt.get(home);
      const interval = homeIntervalMs(group, now);
      if (lastProbe !== undefined && now - lastProbe < interval) continue;
      const members = [...group.values()];
      const representative =
        members.find((member) => contacts.get(member.enrollmentId)?.state !== "rejected") ??
        members[0]!;
      homeGroupProbes.push({ home, representative, group: members });
    }
    for (const { home, representative, group } of homeGroupProbes) {
      inFlightHomeGroups.add(home);
      yield* checkHomeGroup(representative, group).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightHomeGroups.delete(home);
            wakePoll();
          }),
        ),
        Effect.forkIn(scope),
      );
    }
    const groupProbed = new Set<EnvironmentId>();
    let stillPending = false;
    yield* Effect.forEach(
      targets.values(),
      (pair) => {
        const group = approvedByHome.get(pair.home);
        const useGroup =
          group !== undefined &&
          group.size > 1 &&
          group.has(pair.enrollmentId) &&
          !groupProbed.has(pair.home);
        if (useGroup) groupProbed.add(pair.home);
        const probeEffect = useGroup ? checkHomeGroup(pair, [...group.values()]) : checkHome(pair);
        return probeEffect.pipe(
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
        );
      },
      { concurrency: 4, discard: true },
    );
    if (stillPending) {
      hasPendingJournals = true;
    } else if (journalEpoch === epoch) {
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
    if (hasPendingJournals || activeWatches.size > 0 || oneShotProbes.size > 0) {
      return POLL_INTERVAL_MS;
    }
    let nextDelay = Math.max(1, lastJournalScanAt + JOURNAL_SAFETY_NET_MS - after);
    for (const [home, group] of approvedByHome) {
      if (group.size === 0 || inFlightHomeGroups.has(home)) continue;
      const interval = homeIntervalMs(group, after);
      const lastProbe = homeLastProbeAt.get(home) ?? after;
      const remaining = Math.max(1, lastProbe + interval - after);
      nextDelay = Math.min(nextDelay, remaining);
    }
    return nextDelay;
  });

  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        const nextWake = Deferred.makeUnsafe<void>();
        wakeDeferred = nextWake;
        wakeRequested = false;
        const nextDelayMs = yield* poll().pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not check home for standby chat.").pipe(
              Effect.as(POLL_INTERVAL_MS),
            ),
          ),
        );
        if (wakeRequested) return;
        if (nextDelayMs === null) {
          yield* Deferred.await(nextWake);
        } else {
          yield* Deferred.await(nextWake).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(nextDelayMs),
              orElse: () => Effect.void,
            }),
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
          const pair: Enrollment = {
            home: input.homeEnvironmentId,
            standby: local,
            bot: input.botThreadId,
            enrollmentId: input.enrollmentId,
          };
          return Effect.sync(() => {
            const before = getContact(input.enrollmentId);
            contacts.set(input.enrollmentId, {
              ...initialContact(monotonicNow()),
              revision: before.revision + 1,
            });
            lastContactChecks.delete(input.enrollmentId);
            directRevisions.set(
              input.enrollmentId,
              (directRevisions.get(input.enrollmentId) ?? 0) + 1,
            );
            if (input.approved) {
              trackApproved(pair);
              oneShotProbes.set(input.enrollmentId, pair);
              wakePoll();
            } else {
              untrackApproved(input.enrollmentId);
              activeWatches.delete(input.enrollmentId);
            }
          }).pipe(
            Effect.andThen(
              input.approved
                ? Effect.void
                : Effect.all(
                    [checkHome(pair), probeHome(pair).pipe(Effect.provideContext(context))],
                    { concurrency: 2, discard: true },
                  ).pipe(Effect.forkIn(scope)),
            ),
          );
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
