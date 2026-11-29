import {
  EnvironmentId,
  type StandbyError,
  type StandbyGetInput,
  type StandbySetInput,
  type StandbyStatus,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ensureCopyTables, type HomeCopyRow, type StandbyCopyRow } from "./copyStore.ts";
import {
  copyChunkChars,
  copyChunkCount,
  type CopyRequest,
  type Enrollment,
  isStandbyError,
  openCopyConnection,
  sendCopyRequest,
  standbyError,
} from "./peerCopy.ts";
import { checkStandbyReadiness } from "./readiness.ts";
import { buildStandbySnapshot, StandbySnapshot } from "./snapshot.ts";
import { assembleCopy, stageChunk, type StagedCopy } from "./stagedCopy.ts";

export class StandbyService extends Context.Service<
  StandbyService,
  {
    readonly get: (input: StandbyGetInput) => Effect.Effect<StandbyStatus, StandbyError>;
    readonly set: (input: StandbySetInput) => Effect.Effect<StandbyStatus, StandbyError>;
    readonly receive: (
      request: CopyRequest,
      sessionId: string,
    ) => Effect.Effect<void, StandbyError>;
  }
>()("t3/nuko/standby/StandbyService") {}

const SnapshotJson = Schema.fromJsonString(Schema.toCodecJson(StandbySnapshot));
const decodeSnapshot = Schema.decodeEffect(SnapshotJson);
const encodeSnapshot = Schema.encodeEffect(SnapshotJson);
const storageFailed = () => standbyError("The server could not read or save the standby copy.");
const wrongEnrollment = () =>
  standbyError("This standby enrollment no longer matches. Choose the standby again.");
const invalidCopy = () => standbyError("The standby copy is incomplete or incompatible.");

interface PendingEnrollment {
  readonly request: Enrollment;
  reverseSessionId: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const identity = yield* ServerEnvironment.ServerEnvironment;
  const home = yield* identity.getEnvironmentId;
  const dependencies = yield* Effect.context<
    | Effect.Services<ReturnType<typeof buildStandbySnapshot>>
    | Effect.Services<ReturnType<typeof sendCopyRequest>>
    | Effect.Services<ReturnType<typeof checkStandbyReadiness>>
  >();
  const lock = yield* Semaphore.make(1);
  const pending = new Map<string, PendingEnrollment>();
  const staging = new Map<string, StagedCopy>();
  yield* ensureCopyTables(sql).pipe(Effect.mapError(storageFailed));

  const requireLinks = settings.getSettings.pipe(
    Effect.mapError(storageFailed),
    Effect.flatMap((value) =>
      value.linkedEnvironmentsEnabled
        ? Effect.void
        : Effect.fail(standbyError("Turn on Linked environments on both machines.")),
    ),
  );

  const find = (bot: ThreadId) =>
    sql<HomeCopyRow>`SELECT * FROM nuko_standby_home WHERE bot = ${bot}`.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(storageFailed),
    );

  const enrollmentOf = (row: HomeCopyRow): Enrollment => ({
    home,
    standby: EnvironmentId.make(row.standby),
    bot: ThreadId.make(row.bot),
    enrollmentId: row.enrollment_id,
  });

  const statusOf = (row: HomeCopyRow | undefined): StandbyStatus => ({
    homeEnvironmentId: home,
    standbyEnvironmentId: row === undefined ? null : EnvironmentId.make(row.standby),
    status:
      row === undefined
        ? "none"
        : row.reason !== null || row.acknowledged_revision !== row.revision
          ? "not-ready"
          : "ready",
    lastCopiedAt: row?.last_copied_at ?? null,
    reason: row?.reason ?? null,
  });

  const tell = (target: EnvironmentId, request: CopyRequest) =>
    sendCopyRequest(target, request).pipe(Effect.provideContext(dependencies));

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

  const push = Effect.fn("StandbyCopy.push")(function* (
    request: Enrollment,
    json: string,
    revision: number,
  ) {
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
    yield* send({ ...request, op: "apply", revision });
  });

  const retire = Effect.fn("StandbyCopy.retire")(function* (request: Enrollment) {
    yield* tell(request.standby, { ...request, op: "retire" });
    yield* sql`DELETE FROM nuko_standby_retire WHERE enrollment_id = ${request.enrollmentId}`.pipe(
      Effect.mapError(storageFailed),
    );
  });

  const queueRetire = (old: Enrollment) =>
    sql`
    INSERT OR IGNORE INTO nuko_standby_retire (enrollment_id, home, standby, bot)
    VALUES (${old.enrollmentId}, ${old.home}, ${old.standby}, ${old.bot})
  `.pipe(Effect.mapError(storageFailed));

  const set: StandbyService["Service"]["set"] = Effect.fn("StandbyCopy.set")(function* (input) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const old = yield* find(input.botThreadId);
        if (input.standbyEnvironmentId === null) {
          if (old === undefined) return statusOf(undefined);
          const target = enrollmentOf(old);
          yield* sql
            .withTransaction(
              queueRetire(target).pipe(
                Effect.andThen(sql`DELETE FROM nuko_standby_home WHERE bot = ${input.botThreadId}`),
              ),
            )
            .pipe(Effect.mapError(storageFailed));
          yield* retire(target).pipe(Effect.ignore);
          return statusOf(undefined);
        }
        if (!input.serviceInstalled)
          return yield* standbyError("Confirm that Nuko runs as a service on both machines.");
        if (input.standbyEnvironmentId === home)
          return yield* standbyError("Choose a different machine as standby.");
        yield* requireLinks;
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
          yield* push(request, json, 1);
          const now = DateTime.formatIso(yield* DateTime.now);
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                if (old !== undefined) yield* queueRetire(enrollmentOf(old));
                const [row] = yield* sql<HomeCopyRow>`
                INSERT OR REPLACE INTO nuko_standby_home
                  (bot, standby, enrollment_id, snapshot_json, revision, acknowledged_revision,
                    last_copied_at, reason, reverse_session_id)
                VALUES (${request.bot}, ${request.standby}, ${enrollmentId}, ${json}, 1, 1,
                  ${now}, NULL, ${claim.reverseSessionId})
                RETURNING *
              `;
                return statusOf(row);
              }),
            )
            .pipe(Effect.mapError(storageFailed));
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
    find(input.botThreadId).pipe(Effect.map(statusOf));

  const findIncoming = (request: Enrollment, sessionId: string) =>
    sql<StandbyCopyRow>`
      SELECT * FROM nuko_standby_copy WHERE enrollment_id = ${request.enrollmentId}
        AND home = ${request.home} AND bot = ${request.bot} AND session_id = ${sessionId}
    `.pipe(
      Effect.mapError(storageFailed),
      Effect.flatMap(([row]) =>
        row === undefined ? Effect.fail(wrongEnrollment()) : Effect.succeed(row),
      ),
    );

  const finishCopy = Effect.fn("StandbyCopy.apply")(function* (
    request: Extract<CopyRequest, { readonly op: "apply" }>,
    row: StandbyCopyRow,
    sessionId: string,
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
      const current = yield* findIncoming(request, sessionId);
      if (current.revision !== request.revision) return yield* wrongEnrollment();
    }
    if (staging.get(request.enrollmentId) === staged) staging.delete(request.enrollmentId);
  });

  const receive: StandbyService["Service"]["receive"] = Effect.fn("StandbyCopy.receive")(
    function* (request, sessionId) {
      yield* requireLinks;
      if (request.home === request.standby) return yield* wrongEnrollment();
      if (request.op === "confirm") {
        if (home !== request.home) return yield* wrongEnrollment();
        const claim = pending.get(request.enrollmentId);
        if (claim === undefined) {
          const expected = yield* find(request.bot);
          if (
            expected?.enrollment_id === request.enrollmentId &&
            expected.standby === request.standby &&
            expected.reverse_session_id === sessionId
          )
            return;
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

      if (home !== request.standby) return yield* wrongEnrollment();
      if (request.op === "enroll") {
        yield* tell(request.home, { ...request, op: "confirm" });
        yield* sql`
        INSERT OR IGNORE INTO nuko_standby_copy (enrollment_id, home, bot, session_id)
        VALUES (${request.enrollmentId}, ${request.home}, ${request.bot}, ${sessionId})
      `.pipe(Effect.mapError(storageFailed));
        yield* findIncoming(request, sessionId);
        return;
      }

      if (request.op === "retire") {
        const [removed] = yield* sql<{ enrollment_id: string }>`
        DELETE FROM nuko_standby_copy WHERE enrollment_id = ${request.enrollmentId}
          AND home = ${request.home} AND bot = ${request.bot} AND session_id = ${sessionId}
        RETURNING enrollment_id
      `.pipe(Effect.mapError(storageFailed));
        if (removed !== undefined) staging.delete(request.enrollmentId);
        return;
      }

      const row = yield* findIncoming(request, sessionId);
      if (request.op === "status") {
        if (row.revision !== request.revision || row.snapshot_json === null)
          return yield* invalidCopy();
        const snapshot = yield* decodeSnapshot(row.snapshot_json).pipe(
          Effect.mapError(invalidCopy),
        );
        yield* checkStandbyReadiness(snapshot).pipe(Effect.provideContext(dependencies));
        yield* tell(request.home, { ...request, op: "confirm" });
        return;
      }
      if (request.op === "apply") return yield* finishCopy(request, row, sessionId);
      if (request.revision === row.revision) return;
      if (request.revision < row.revision || request.index >= request.total)
        return yield* invalidCopy();

      const now = (yield* DateTime.now).epochMilliseconds;
      const staged = stageChunk(staging.get(request.enrollmentId), request, now);
      if (staged === undefined) return yield* invalidCopy();
      staging.set(request.enrollmentId, staged);
    },
  );

  const refresh = Effect.fn("StandbyCopy.refresh")(function* (row: HomeCopyRow) {
    const request = enrollmentOf(row);
    yield* Effect.gen(function* () {
      yield* requireLinks;
      const json = yield* prepare(request.bot, row.snapshot_json);
      const revision = row.revision + Number(json !== row.snapshot_json);
      if (revision !== row.revision) {
        yield* sql`UPDATE nuko_standby_home SET snapshot_json = ${json}, revision = ${revision}
          WHERE bot = ${request.bot} AND enrollment_id = ${request.enrollmentId}`;
      }
      if (row.acknowledged_revision === revision) {
        yield* tell(request.standby, { ...request, op: "status", revision });
        yield* sql`UPDATE nuko_standby_home SET reason = NULL WHERE enrollment_id = ${request.enrollmentId}`;
      } else {
        yield* push(request, json, revision);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE nuko_standby_home SET acknowledged_revision = ${revision},
          last_copied_at = ${now}, reason = NULL WHERE enrollment_id = ${request.enrollmentId}`;
      }
    }).pipe(
      Effect.catch(
        (error) => sql`UPDATE nuko_standby_home
        SET reason = ${isStandbyError(error) ? error.message : storageFailed().message}
        WHERE enrollment_id = ${row.enrollment_id}`,
      ),
    );
  });

  const refreshAll = Effect.gen(function* () {
    const now = (yield* DateTime.now).epochMilliseconds;
    for (const [id, staged] of staging) {
      if (staged.expiresAt < now) staging.delete(id);
    }
    const rows = yield* sql<HomeCopyRow>`SELECT * FROM nuko_standby_home`;
    yield* Effect.forEach(rows, (row) =>
      lock.withPermit(
        find(ThreadId.make(row.bot)).pipe(
          Effect.flatMap((current) => (current === undefined ? Effect.void : refresh(current))),
        ),
      ),
    );
    const retired = yield* sql<{
      enrollment_id: string;
      home: string;
      standby: string;
      bot: string;
    }>`
      SELECT * FROM nuko_standby_retire
    `;
    yield* Effect.forEach(retired, (row) =>
      retire({
        home: EnvironmentId.make(row.home),
        standby: EnvironmentId.make(row.standby),
        bot: ThreadId.make(row.bot),
        enrollmentId: row.enrollment_id,
      }).pipe(Effect.ignore),
    );
  });

  yield* forkParked(
    refreshAll.pipe(
      Effect.catch(() => Effect.logWarning("Could not refresh Nuko standby copies.")),
      Effect.repeat(Schedule.spaced("1 minute")),
    ),
  );
  return StandbyService.of({ get, set, receive });
});

export const layer = Layer.effect(StandbyService, make);
