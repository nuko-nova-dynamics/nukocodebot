import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type {
  StandbyError,
  StandbyGetInput,
  StandbySetInput,
  StandbyStatus,
} from "@t3tools/contracts/nuko/standby";
import {
  StandbyHandBack,
  type StandbyChatCopy,
  type StandbyChatGetInput,
  type StandbyChatSendInput,
  type StandbyChatView,
  type StandbyChatSendResult,
  type StandbyEnrollment,
  type StandbyEnrollmentDecision,
} from "@t3tools/contracts/nuko/standbyChat";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeStandbyChat } from "./chat.ts";
import { ensureCopyTables, type HomeCopyRow, type StandbyCopyRow } from "./copyStore.ts";
import {
  type CopyAnswer,
  copyChunkChars,
  copyChunkCount,
  type CopyRequest,
  type Enrollment,
  isStandbyError,
  maxHandBackBytes,
  openCopyConnection,
  sendCopyRequest,
  standbyError,
  verifyStandbyLink,
} from "./peerCopy.ts";
import { importHandBack } from "./handBack.ts";
import { homeStandbyStatus } from "./homeStatus.ts";
import { checkStandbyReadiness } from "./readiness.ts";
import { buildStandbySnapshot, StandbySnapshot } from "./snapshot.ts";
import { assembleCopy, stageChunk, type StagedCopy } from "./stagedCopy.ts";
import { clearSummaryBackoff } from "./summary.ts";

export class StandbyService extends Context.Service<
  StandbyService,
  {
    readonly get: (input: StandbyGetInput) => Effect.Effect<StandbyStatus, StandbyError>;
    readonly set: (input: StandbySetInput) => Effect.Effect<StandbyStatus, StandbyError>;
    readonly chat: {
      readonly enrollments: () => Effect.Effect<
        { readonly enrollments: readonly StandbyEnrollment[] },
        StandbyError
      >;
      readonly decideEnrollment: (
        input: StandbyEnrollmentDecision,
      ) => Effect.Effect<StandbyEnrollment, StandbyError>;
      readonly list: () => Effect.Effect<
        { readonly copies: readonly StandbyChatCopy[] },
        StandbyError
      >;
      readonly get: (input: StandbyChatGetInput) => Effect.Effect<StandbyChatView, StandbyError>;
      readonly send: (
        input: StandbyChatSendInput,
      ) => Effect.Effect<StandbyChatSendResult, StandbyError>;
    };
    readonly receive: (
      request: CopyRequest,
      sessionId: string,
      digest: string,
    ) => Effect.Effect<CopyAnswer, StandbyError>;
  }
>()("t3/nuko/standby/StandbyService") {}

const SnapshotJson = Schema.fromJsonString(Schema.toCodecJson(StandbySnapshot));
const decodeSnapshot = Schema.decodeEffect(SnapshotJson);
const encodeHandBack = Schema.encodeEffect(Schema.fromJsonString(StandbyHandBack));
const encodeSnapshot = Schema.encodeEffect(SnapshotJson);
const storageFailed = () => standbyError("The server could not read or save the standby copy.");
const wrongEnrollment = () =>
  standbyError("This standby enrollment no longer matches. Choose the standby again.");
const invalidCopy = () => standbyError("The standby copy is incomplete or incompatible.");
const STANDBY_STATUS_HEARTBEAT_MS = 15 * 60_000;
const STANDBY_APPROVAL_VIEW_REFRESH_MS = 2 * 60_000;

interface PendingEnrollment {
  readonly request: Enrollment;
  reverseSessionId: string | null;
}

interface SyncedStatus {
  readonly revision: number;
  readonly syncedAt: number;
  readonly peerState: string | undefined;
  readonly approval: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const identity = yield* ServerEnvironment.ServerEnvironment;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const scope = yield* Effect.scope;
  const home = yield* identity.getEnvironmentId;
  const dependencies = yield* Effect.context<
    | Effect.Services<ReturnType<typeof buildStandbySnapshot>>
    | Effect.Services<ReturnType<typeof sendCopyRequest>>
    | Effect.Services<ReturnType<typeof checkStandbyReadiness>>
  >();
  const lock = yield* Semaphore.make(1);
  const pending = new Map<string, PendingEnrollment>();
  const staging = new Map<string, StagedCopy>();
  const syncedStatus = new Map<string, SyncedStatus>();
  const forcedStatusSync = new Set<string>();
  const inFlightExpectedConfirms = new Map<string, number>();
  const pendingResync = new Set<string>();
  const lastConfirmAt = new Map<string, number>();
  const activeStatusChecks = new Set<string>();
  yield* ensureCopyTables(sql).pipe(Effect.mapError(storageFailed));

  // Only a managed policy turns links off, and it holds while this server runs.
  const linksDisabled = managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments");
  const requireLinks =
    linksDisabled === undefined ? Effect.void : Effect.fail(standbyError(linksDisabled));

  const chat = yield* makeStandbyChat(sql, home, requireLinks);

  const find = (bot: ThreadId) =>
    sql<HomeCopyRow>`
      SELECT copy.*, answer.approval, answer.checked_at AS approval_checked_at
      FROM nuko_standby_home AS copy
      LEFT JOIN nuko_standby_home_approval AS answer USING(enrollment_id)
      WHERE copy.bot = ${bot}
    `.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(storageFailed),
    );

  const enrollmentOf = (row: HomeCopyRow): Enrollment => ({
    home,
    standby: EnvironmentId.make(row.standby),
    bot: ThreadId.make(row.bot),
    enrollmentId: row.enrollment_id,
  });

  const statusOf = (row: HomeCopyRow | undefined): StandbyStatus => homeStandbyStatus(home, row);

  const tell = (target: EnvironmentId, request: CopyRequest) =>
    sendCopyRequest(target, request).pipe(Effect.provideContext(dependencies));

  const readPeerState = (standby: EnvironmentId, nowMs: number) =>
    Effect.suspend(() => {
      const generation =
        peerLinks.generation === undefined
          ? Effect.undefined
          : peerLinks.generation(standby).pipe(
              Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
              Effect.catchCause(() => Effect.undefined),
            );
      const link = peerLinks.get(standby).pipe(
        Effect.map((option) =>
          Option.isSome(option)
            ? JSON.stringify([
                option.value.lastError,
                option.value.expiresAt.epochMilliseconds,
                option.value.expiresAt.epochMilliseconds <= nowMs,
                option.value.urls,
              ])
            : "missing",
        ),
        Effect.catchCause(() => Effect.undefined),
      );
      return Effect.zipWith(generation, link, (gen, info) =>
        gen === undefined && info === undefined
          ? undefined
          : JSON.stringify([gen ?? null, info ?? null]),
      );
    }).pipe(Effect.catchCause(() => Effect.undefined));

  const withInFlightSync = <A, E, R>(
    enrollmentId: string,
    expectedConfirms: number,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        inFlightExpectedConfirms.set(enrollmentId, expectedConfirms);
        pendingResync.delete(enrollmentId);
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          inFlightExpectedConfirms.delete(enrollmentId);
        }),
    );

  const saveAnswer = (enrollmentId: string, answer: CopyAnswer, checkedAt: string) =>
    answer.approval === undefined
      ? sql`DELETE FROM nuko_standby_home_approval WHERE enrollment_id = ${enrollmentId}`
      : sql`
          INSERT INTO nuko_standby_home_approval (enrollment_id, approval, checked_at)
          VALUES (${enrollmentId}, ${answer.approval}, ${checkedAt})
          ON CONFLICT(enrollment_id) DO UPDATE SET approval = excluded.approval,
            checked_at = excluded.checked_at
        `;
  const forgetAnswer = (enrollmentId: string) =>
    sql`DELETE FROM nuko_standby_home_approval WHERE enrollment_id = ${enrollmentId}`;

  const prepare = Effect.fn("StandbyCopy.prepare")(
    function* (bot: ThreadId, json: string | undefined) {
      const previous = json === undefined ? null : (yield* decodeSnapshot(json)).summary;
      const snapshot = yield* buildStandbySnapshot(bot, previous).pipe(
        Effect.provideContext(dependencies),
      );
      return yield* encodeSnapshot(snapshot);
    },
    Effect.mapError((error) =>
      isStandbyError(error) ? error : standbyError("Home could not prepare this bot's copy."),
    ),
  );

  const push = Effect.fn("StandbyCopy.push")(
    function* (request: Enrollment, json: string, revision: number) {
      const total = Math.ceil(json.length / copyChunkChars);
      if (total > copyChunkCount) return yield* standbyError("This bot's copy is too large.");
      const send = yield* openCopyConnection(request.standby).pipe(
        Effect.provideContext(dependencies),
      );
      for (let index = 0; index < total; index++) {
        yield* send({
          ...request,
          op: "chunk",
          revision,
          index,
          total,
          text: json.slice(index * copyChunkChars, (index + 1) * copyChunkChars),
        });
      }
      return yield* send({ ...request, op: "apply", revision });
    },
    Effect.mapError((error) => standbyError(error.message)),
  );

  const retire = Effect.fn("StandbyCopy.retire")(function* (request: Enrollment) {
    yield* tell(request.standby, { ...request, op: "retire" });
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM nuko_standby_retire WHERE enrollment_id = ${request.enrollmentId}`;
          yield* sql`DELETE FROM nuko_standby_retire_session WHERE enrollment_id = ${request.enrollmentId}`;
        }),
      )
      .pipe(Effect.mapError(storageFailed));
  });

  const queueRetire = Effect.fn("StandbyCopy.queueRetire")(function* (row: HomeCopyRow) {
    yield* sql`
      INSERT OR IGNORE INTO nuko_standby_retire (enrollment_id, home, standby, bot)
      VALUES (${row.enrollment_id}, ${home}, ${row.standby}, ${row.bot})
    `;
    yield* sql`
      INSERT OR IGNORE INTO nuko_standby_retire_session (enrollment_id, reverse_session_id)
      VALUES (${row.enrollment_id}, ${row.reverse_session_id})
    `;
  }, Effect.mapError(storageFailed));

  const returnOwner = (request: Enrollment) =>
    sql<{ readonly reverse_session_id: string; readonly retired: number }>`
      SELECT reverse_session_id, 0 AS retired FROM nuko_standby_home
      WHERE enrollment_id = ${request.enrollmentId} AND bot = ${request.bot}
        AND standby = ${request.standby}
      UNION ALL
      SELECT reverse_session_id, 1 AS retired FROM nuko_standby_retire AS entry
      INNER JOIN nuko_standby_retire_session USING(enrollment_id)
      WHERE entry.enrollment_id = ${request.enrollmentId} AND entry.home = ${request.home}
        AND entry.bot = ${request.bot} AND entry.standby = ${request.standby}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([row]) => row),
      Effect.mapError(storageFailed),
    );

  const verifyReplacement = (target: EnvironmentId, request: Enrollment, digest: string) =>
    tell(target, { ...request, op: "verifyLink", digest }).pipe(Effect.mapError(wrongEnrollment));

  const mayReturn = Effect.fn("StandbyCopy.mayReturn")(function* (
    request: Enrollment,
    sessionId: string,
    digest: string,
  ) {
    if (home !== request.home) return false;
    const owner = yield* returnOwner(request);
    if (owner === undefined) return false;
    if (owner.reverse_session_id !== sessionId) {
      yield* verifyReplacement(request.standby, request, digest);
      yield* (
        owner.retired
          ? sql`UPDATE nuko_standby_retire_session SET reverse_session_id = ${sessionId}
          WHERE enrollment_id = ${request.enrollmentId} AND reverse_session_id = ${owner.reverse_session_id}`
          : sql`UPDATE nuko_standby_home SET reverse_session_id = ${sessionId}
          WHERE enrollment_id = ${request.enrollmentId} AND reverse_session_id = ${owner.reverse_session_id}`
      ).pipe(Effect.mapError(storageFailed));
      if (!owner.retired) forcedStatusSync.add(request.enrollmentId);
    }
    return true;
  });

  const syncStatus = Effect.fn("StandbyCopy.syncStatus")(function* (
    row: HomeCopyRow,
    revision: number,
    peerState: string | undefined,
  ) {
    const request = enrollmentOf(row);
    const answer = yield* withInFlightSync(
      request.enrollmentId,
      1,
      tell(request.standby, { ...request, op: "status", revision }),
    );
    const now = yield* DateTime.now;
    yield* saveAnswer(request.enrollmentId, answer, DateTime.formatIso(now));
    yield* sql`UPDATE nuko_standby_home SET reason = NULL WHERE enrollment_id = ${request.enrollmentId}`;
    const needsResync = pendingResync.delete(request.enrollmentId);
    if (!needsResync) forcedStatusSync.delete(request.enrollmentId);
    syncedStatus.set(request.enrollmentId, {
      revision,
      syncedAt: now.epochMilliseconds,
      peerState,
      approval: answer.approval ?? null,
    });
    return needsResync;
  });

  const recordSyncFailure = (enrollmentId: string, error: unknown) =>
    Effect.sync(() => {
      syncedStatus.delete(enrollmentId);
    }).pipe(
      Effect.andThen(
        sql`UPDATE nuko_standby_home
        SET reason = ${isStandbyError(error) ? error.message : storageFailed().message}
        WHERE enrollment_id = ${enrollmentId}`,
      ),
    );

  const triggerImmediateStatusSync = (bot: ThreadId, enrollmentId: string) =>
    Effect.sync(() => {
      if (activeStatusChecks.has(enrollmentId)) return false;
      activeStatusChecks.add(enrollmentId);
      return true;
    }).pipe(
      Effect.flatMap((started) =>
        started
          ? lock
              .withPermit(
                Effect.gen(function* () {
                  yield* requireLinks;
                  for (let attempt = 0; attempt < 2; attempt++) {
                    const row = yield* find(bot);
                    if (
                      row === undefined ||
                      row.enrollment_id !== enrollmentId ||
                      row.acknowledged_revision !== row.revision
                    ) {
                      return;
                    }
                    const nowMs = (yield* DateTime.now).epochMilliseconds;
                    const peerState = yield* readPeerState(EnvironmentId.make(row.standby), nowMs);
                    const needsResync = yield* syncStatus(row, row.revision, peerState).pipe(
                      Effect.catch((error) =>
                        recordSyncFailure(row.enrollment_id, error).pipe(Effect.as(false)),
                      ),
                    );
                    if (!needsResync) return;
                  }
                }),
              )
              .pipe(
                Effect.ignoreCause,
                Effect.ensuring(Effect.sync(() => activeStatusChecks.delete(enrollmentId))),
                Effect.forkIn(scope),
                Effect.asVoid,
              )
          : Effect.void,
      ),
    );

  const set: StandbyService["Service"]["set"] = Effect.fn("StandbyCopy.set")(function* (input) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const old = yield* find(input.botThreadId);
        if (input.standbyEnvironmentId === null) {
          if (old === undefined) return statusOf(undefined);
          const target = enrollmentOf(old);
          yield* sql
            .withTransaction(
              queueRetire(old).pipe(
                Effect.andThen(sql`DELETE FROM nuko_standby_home WHERE bot = ${input.botThreadId}`),
                Effect.andThen(forgetAnswer(old.enrollment_id)),
              ),
            )
            .pipe(Effect.mapError(storageFailed));
          syncedStatus.delete(old.enrollment_id);
          forcedStatusSync.delete(old.enrollment_id);
          pendingResync.delete(old.enrollment_id);
          lastConfirmAt.delete(old.enrollment_id);
          yield* retire(target).pipe(Effect.ignore);
          return statusOf(undefined);
        }
        if (!input.serviceInstalled)
          return yield* standbyError("Confirm that Nuko runs as a service on both machines.");
        if (input.standbyEnvironmentId === home)
          return yield* standbyError("Choose a different machine as standby.");
        yield* requireLinks;
        yield* clearSummaryBackoff(input.botThreadId);
        const json = yield* prepare(input.botThreadId, old?.snapshot_json);
        const enrollmentId = yield* random.uuidV4().pipe(Effect.mapError(storageFailed));
        const request = {
          home,
          standby: input.standbyEnvironmentId,
          bot: input.botThreadId,
          enrollmentId,
        };
        const claim: PendingEnrollment = { request, reverseSessionId: null };
        const copied = yield* Effect.gen(function* () {
          pending.set(enrollmentId, claim);
          yield* tell(request.standby, { ...request, op: "enroll" });
          if (claim.reverseSessionId === null) return yield* wrongEnrollment();
          const nowBeforePush = (yield* DateTime.now).epochMilliseconds;
          const peerState = yield* readPeerState(request.standby, nowBeforePush);
          const answer = yield* withInFlightSync(enrollmentId, 1, push(request, json, 1));
          const nowDt = yield* DateTime.now;
          const now = DateTime.formatIso(nowDt);
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                if (old !== undefined) {
                  yield* queueRetire(old);
                  yield* forgetAnswer(old.enrollment_id);
                }
                yield* saveAnswer(enrollmentId, answer, now);
                const [row] = yield* sql<HomeCopyRow>`
                INSERT OR REPLACE INTO nuko_standby_home
                  (bot, standby, enrollment_id, snapshot_json, revision, acknowledged_revision,
                    last_copied_at, reason, reverse_session_id)
                VALUES (${request.bot}, ${request.standby}, ${enrollmentId}, ${json}, 1, 1,
                  ${now}, NULL, ${claim.reverseSessionId})
                RETURNING *
              `;
                return statusOf(
                  row === undefined
                    ? row
                    : { ...row, approval: answer.approval ?? null, approval_checked_at: now },
                );
              }),
            )
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (old !== undefined) {
                    syncedStatus.delete(old.enrollment_id);
                    forcedStatusSync.delete(old.enrollment_id);
                    pendingResync.delete(old.enrollment_id);
                    lastConfirmAt.delete(old.enrollment_id);
                  }
                  syncedStatus.set(enrollmentId, {
                    revision: 1,
                    syncedAt: nowDt.epochMilliseconds,
                    peerState,
                    approval: answer.approval ?? null,
                  });
                }),
              ),
              Effect.mapError(storageFailed),
            );
        }).pipe(
          Effect.tapError(() => retire(request).pipe(Effect.ignore)),
          Effect.ensuring(Effect.sync(() => pending.delete(enrollmentId))),
        );
        if (old !== undefined) yield* retire(enrollmentOf(old)).pipe(Effect.ignore);
        return copied;
      }),
    );
  });

  const get: StandbyService["Service"]["get"] = (input) =>
    find(input.botThreadId).pipe(
      NodeSqliteClient.readOnly,
      Effect.tap((row) =>
        Effect.gen(function* () {
          if (
            row === undefined ||
            row.reason !== null ||
            row.acknowledged_revision !== row.revision ||
            row.approval == null
          ) {
            return;
          }
          const checkedAt =
            row.approval_checked_at == null ? Number.NaN : Date.parse(row.approval_checked_at);
          const nowMs = (yield* DateTime.now).epochMilliseconds;
          if (Number.isNaN(checkedAt) || nowMs - checkedAt >= STANDBY_APPROVAL_VIEW_REFRESH_MS) {
            yield* triggerImmediateStatusSync(input.botThreadId, row.enrollment_id);
          }
        }),
      ),
      Effect.map(statusOf),
    );

  const incomingOwner = (request: Enrollment) =>
    selectIncomingStandbyOwner(sql, request).pipe(
      Effect.map(([row]) => row),
      Effect.mapError(storageFailed),
    );

  const findIncoming = Effect.fn("StandbyCopy.findIncoming")(function* (
    request: Enrollment,
    sessionId: string,
    digest: string,
  ) {
    const row = yield* incomingOwner(request);
    if (row === undefined) return yield* wrongEnrollment();
    if (row.session_id === sessionId) return row;
    yield* verifyReplacement(request.home, request, digest);
    const [updated] = yield* sql<StandbyCopyRow>`
      UPDATE nuko_standby_copy SET session_id = ${sessionId}
      WHERE enrollment_id = ${request.enrollmentId} AND session_id = ${row.session_id}
      RETURNING *
    `.pipe(Effect.mapError(storageFailed));
    if (updated === undefined) return yield* wrongEnrollment();
    return updated;
  });

  const finishCopy = Effect.fn("StandbyCopy.apply")(function* (
    request: Extract<CopyRequest, { readonly op: "apply" }>,
    row: StandbyCopyRow,
    sessionId: string,
    digest: string,
  ) {
    if (row.revision === request.revision) return;
    if (row.revision > request.revision) return yield* wrongEnrollment();
    const staged = staging.get(request.enrollmentId);
    const now = (yield* DateTime.now).epochMilliseconds;
    const json = assembleCopy(staged, request.revision, now);
    if (json === undefined) return yield* invalidCopy();
    const snapshot = yield* decodeSnapshot(json).pipe(Effect.mapError(invalidCopy));
    if (snapshot.homeEnvironmentId !== request.home || snapshot.botThreadId !== request.bot)
      return yield* wrongEnrollment();
    yield* checkStandbyReadiness(snapshot).pipe(Effect.provideContext(dependencies));
    yield* tell(request.home, { ...request, op: "confirm" });
    const [updated] = yield* sql<{ revision: number }>`
      UPDATE nuko_standby_copy SET revision = ${request.revision}, snapshot_json = ${json}
        WHERE enrollment_id = ${request.enrollmentId} AND session_id = ${sessionId}
          AND revision < ${request.revision}
        RETURNING revision
    `.pipe(Effect.mapError(storageFailed));
    if (updated === undefined) {
      const current = yield* findIncoming(request, sessionId, digest);
      if (current.revision !== request.revision) return yield* wrongEnrollment();
    }
    if (staging.get(request.enrollmentId) === staged) staging.delete(request.enrollmentId);
  });

  const answerFor = (enrollmentId: string) =>
    chat.approvalOf(enrollmentId).pipe(Effect.map((approval): CopyAnswer => ({ approval })));

  const handle = Effect.fn("StandbyCopy.receive")(function* (
    request: CopyRequest,
    sessionId: string,
    digest: string,
  ) {
    yield* requireLinks;
    if (request.home === request.standby) return yield* wrongEnrollment();
    if (request.op === "verifyLink") {
      const isHome = home === request.home;
      const known = isHome
        ? (yield* returnOwner(request)) !== undefined
        : home === request.standby && (yield* incomingOwner(request)) !== undefined;
      if (
        !known ||
        !(yield* verifyStandbyLink(isHome ? request.standby : request.home, request.digest).pipe(
          Effect.provideContext(dependencies),
          Effect.mapError(wrongEnrollment),
        ))
      )
        return yield* wrongEnrollment();
      if (isHome) forcedStatusSync.add(request.enrollmentId);
      return;
    }
    if (request.op === "confirm") {
      if (home !== request.home) return yield* wrongEnrollment();
      const claim = pending.get(request.enrollmentId);
      if (claim === undefined) {
        if (yield* mayReturn(request, sessionId, digest)) {
          const expected = inFlightExpectedConfirms.get(request.enrollmentId);
          if (expected !== undefined) {
            if (expected > 0) {
              inFlightExpectedConfirms.set(request.enrollmentId, expected - 1);
            } else {
              pendingResync.add(request.enrollmentId);
              forcedStatusSync.add(request.enrollmentId);
            }
          } else {
            const nowMs = (yield* DateTime.now).epochMilliseconds;
            const prevConfirm = lastConfirmAt.get(request.enrollmentId);
            const confirmBurst = prevConfirm !== undefined && nowMs - prevConfirm < 3_000;
            const synced = syncedStatus.get(request.enrollmentId);
            if (
              confirmBurst ||
              forcedStatusSync.has(request.enrollmentId) ||
              synced === undefined ||
              synced.approval !== "approved"
            ) {
              lastConfirmAt.delete(request.enrollmentId);
              forcedStatusSync.add(request.enrollmentId);
              yield* triggerImmediateStatusSync(request.bot, request.enrollmentId);
            } else {
              lastConfirmAt.set(request.enrollmentId, nowMs);
            }
          }
          return;
        }
        return yield* wrongEnrollment();
      }
      if (
        request.standby !== claim.request.standby ||
        request.bot !== claim.request.bot ||
        (claim.reverseSessionId !== null && claim.reverseSessionId !== sessionId)
      )
        return yield* wrongEnrollment();
      claim.reverseSessionId = sessionId;
      return;
    }

    if (request.op === "handBack") {
      if (
        request.record.standbyEnvironmentId !== request.standby ||
        Buffer.byteLength(
          yield* encodeHandBack(request.record).pipe(Effect.mapError(invalidCopy)),
          "utf8",
        ) > maxHandBackBytes ||
        !(yield* mayReturn(request, sessionId, digest))
      )
        return yield* wrongEnrollment();
      yield* importHandBack(sql, request.bot, request.record).pipe(
        Effect.mapError((error) => (isStandbyError(error) ? error : storageFailed())),
      );
      forcedStatusSync.add(request.enrollmentId);
      yield* triggerImmediateStatusSync(request.bot, request.enrollmentId);
      return;
    }

    if (home !== request.standby) return yield* wrongEnrollment();
    if (request.op === "enroll") {
      yield* tell(request.home, { ...request, op: "confirm" });
      yield* sql`
        INSERT OR IGNORE INTO nuko_standby_copy (enrollment_id, home, bot, session_id)
        VALUES (${request.enrollmentId}, ${request.home}, ${request.bot}, ${sessionId})
      `.pipe(Effect.mapError(storageFailed));
      yield* findIncoming(request, sessionId, digest);
      yield* chat.markHome(request.enrollmentId, request.chatProtocol === 1);
      return;
    }

    if (request.op === "retire") {
      const current = yield* findIncoming(request, sessionId, digest).pipe(Effect.option);
      if (current._tag === "None") {
        const [existing] = yield* sql<StandbyCopyRow>`
            SELECT * FROM nuko_standby_copy WHERE enrollment_id = ${request.enrollmentId}
          `.pipe(Effect.mapError(storageFailed));
        if (existing !== undefined) return yield* wrongEnrollment();
        return;
      }
      yield* chat.markHome(request.enrollmentId, request.chatProtocol === 1);
      yield* chat.retire(request.enrollmentId);
      yield* chat.returnPending(request);
      const [removed] = yield* sql<{ enrollment_id: string }>`
        DELETE FROM nuko_standby_copy WHERE enrollment_id = ${request.enrollmentId}
          AND home = ${request.home} AND bot = ${request.bot} AND session_id = ${sessionId}
        RETURNING enrollment_id
      `.pipe(Effect.mapError(storageFailed));
      if (removed !== undefined) {
        staging.delete(request.enrollmentId);
        yield* chat.cleanup(request.enrollmentId);
      }
      return;
    }

    const row = yield* findIncoming(request, sessionId, digest);
    yield* chat.markHome(request.enrollmentId, request.chatProtocol === 1);
    if (request.op === "status") {
      if (row.revision !== request.revision || row.snapshot_json === null)
        return yield* invalidCopy();
      const snapshot = yield* decodeSnapshot(row.snapshot_json).pipe(Effect.mapError(invalidCopy));
      yield* checkStandbyReadiness(snapshot).pipe(Effect.provideContext(dependencies));
      yield* tell(request.home, { ...request, op: "confirm" });
      return yield* answerFor(request.enrollmentId);
    }
    if (request.op === "apply") {
      yield* finishCopy(request, row, sessionId, digest);
      return yield* answerFor(request.enrollmentId);
    }
    if (request.revision === row.revision) return;
    if (request.revision < row.revision || request.index >= request.total)
      return yield* invalidCopy();

    const now = (yield* DateTime.now).epochMilliseconds;
    const staged = stageChunk(staging.get(request.enrollmentId), request, now);
    if (staged === undefined) return yield* invalidCopy();
    staging.set(request.enrollmentId, staged);
  });
  const receive: StandbyService["Service"]["receive"] = (request, sessionId, digest) =>
    handle(request, sessionId, digest).pipe(Effect.map((answer): CopyAnswer => answer ?? {}));

  const refresh = Effect.fn("StandbyCopy.refresh")(function* (seen: HomeCopyRow) {
    // The summary rewrite can take minutes, so it runs outside the lock. A copy that changed
    // meanwhile waits for the next pass instead of saving a snapshot built from an older one.
    const prepared = yield* Effect.exit(
      requireLinks.pipe(Effect.andThen(prepare(ThreadId.make(seen.bot), seen.snapshot_json))),
    );
    yield* lock.withPermit(
      find(ThreadId.make(seen.bot)).pipe(
        Effect.flatMap((row) =>
          row === undefined ||
          row.enrollment_id !== seen.enrollment_id ||
          row.revision !== seen.revision ||
          row.snapshot_json !== seen.snapshot_json
            ? Effect.void
            : save(row, prepared),
        ),
      ),
    );
  });

  const save = Effect.fn("StandbyCopy.save")(function* (
    row: HomeCopyRow,
    prepared: Exit.Exit<string, StandbyError>,
  ) {
    const request = enrollmentOf(row);
    yield* Effect.gen(function* () {
      // Links may have been turned off during the rewrite.
      yield* requireLinks;
      const json = yield* prepared;
      const revision = row.revision + Number(json !== row.snapshot_json);
      if (revision !== row.revision) {
        yield* sql`UPDATE nuko_standby_home SET snapshot_json = ${json}, revision = ${revision}
          WHERE bot = ${request.bot} AND enrollment_id = ${request.enrollmentId}`;
      }
      if (row.acknowledged_revision === revision) {
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const peerState = yield* readPeerState(request.standby, nowMs);
        const synced = syncedStatus.get(request.enrollmentId);
        const mustSync =
          row.reason !== null ||
          forcedStatusSync.has(request.enrollmentId) ||
          synced === undefined ||
          synced.revision !== revision ||
          synced.peerState !== peerState ||
          nowMs - synced.syncedAt >= STANDBY_STATUS_HEARTBEAT_MS;
        if (mustSync) {
          const needsResync = yield* syncStatus(row, revision, peerState);
          if (needsResync) yield* triggerImmediateStatusSync(request.bot, request.enrollmentId);
        }
      } else {
        const nowBeforePush = (yield* DateTime.now).epochMilliseconds;
        const peerState = yield* readPeerState(request.standby, nowBeforePush);
        const answer = yield* withInFlightSync(
          request.enrollmentId,
          1,
          push(request, json, revision),
        );
        const nowDt = yield* DateTime.now;
        const now = DateTime.formatIso(nowDt);
        yield* saveAnswer(request.enrollmentId, answer, now);
        yield* sql`UPDATE nuko_standby_home SET acknowledged_revision = ${revision},
          last_copied_at = ${now}, reason = NULL WHERE enrollment_id = ${request.enrollmentId}`;
        const needsResync = pendingResync.delete(request.enrollmentId);
        if (!needsResync) forcedStatusSync.delete(request.enrollmentId);
        syncedStatus.set(request.enrollmentId, {
          revision,
          syncedAt: nowDt.epochMilliseconds,
          peerState,
          approval: answer.approval ?? null,
        });
        if (needsResync) yield* triggerImmediateStatusSync(request.bot, request.enrollmentId);
      }
    }).pipe(Effect.catch((error) => recordSyncFailure(row.enrollment_id, error)));
  });

  const REFRESH_CONCURRENCY = 4;
  const refreshSlots = yield* Semaphore.make(REFRESH_CONCURRENCY);
  const activeRefreshes = new Set<ThreadId>();
  const refreshAll = Effect.gen(function* () {
    const now = (yield* DateTime.now).epochMilliseconds;
    for (const [id, staged] of staging) {
      if (staged.expiresAt < now) staging.delete(id);
    }
    const rows = yield* sql<HomeCopyRow>`SELECT * FROM nuko_standby_home`.pipe(
      NodeSqliteClient.readOnly,
    );
    for (const row of rows) {
      const bot = ThreadId.make(row.bot);
      if (activeRefreshes.has(bot)) continue;
      activeRefreshes.add(bot);
      yield* refreshSlots
        .withPermit(
          find(bot).pipe(
            Effect.flatMap((current) => (current === undefined ? Effect.void : refresh(current))),
            Effect.catchCause(() => Effect.logWarning("Could not refresh Nuko standby copy.")),
            Effect.ensuring(Effect.sync(() => activeRefreshes.delete(bot))),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
    }
  });
  const retireAll = Effect.gen(function* () {
    const retired = yield* sql<{
      enrollment_id: string;
      home: string;
      standby: string;
      bot: string;
    }>`
      SELECT * FROM nuko_standby_retire
    `.pipe(NodeSqliteClient.readOnly);
    yield* Effect.forEach(
      retired,
      (row) =>
        retire({
          home: EnvironmentId.make(row.home),
          standby: EnvironmentId.make(row.standby),
          bot: ThreadId.make(row.bot),
          enrollmentId: row.enrollment_id,
        }).pipe(Effect.ignore),
      { concurrency: REFRESH_CONCURRENCY },
    );
  });

  yield* forkParked(
    refreshAll.pipe(
      Effect.catch(() => Effect.logWarning("Could not refresh Nuko standby copies.")),
      Effect.repeat(Schedule.spaced("1 minute")),
    ),
  );
  yield* forkParked(
    retireAll.pipe(
      Effect.catch(() => Effect.logWarning("Could not retry Nuko standby retirements.")),
      Effect.repeat(Schedule.spaced("1 minute")),
    ),
  );
  return StandbyService.of({ get, set, receive, chat });
});

export const selectIncomingStandbyOwner = (
  sql: SqlClient.SqlClient,
  request: {
    readonly enrollmentId: string;
    readonly home: string;
    readonly bot: string;
  },
) =>
  sql<StandbyCopyRow>`
    SELECT * FROM nuko_standby_copy WHERE enrollment_id = ${request.enrollmentId}
      AND home = ${request.home} AND bot = ${request.bot}
  `;

export const layer = Layer.effect(StandbyService, make);
