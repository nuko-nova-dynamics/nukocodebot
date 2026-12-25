import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { BoxController } from "./controller.ts";
import type { InstaboxClientShape } from "./instabox.ts";
import { readLifetime, updateLifetime } from "./lifetimeStore.ts";
import type { PeerBoxRequest, PeerBoxRequestsResult } from "./peer.ts";
import { awakeBoxWasRead, boxUsedSince } from "./registry.ts";
import { boxesIn, type BoxRow, readBox, updateBox } from "./store.ts";

/** While a turn runs on a box, its owner reads it this often (state, child-box requests). */
export const BUSY_READ_MS = 60_000;
/**
 * An idle box is read again only after this, past its 10-minute auto-suspend, so the reads never
 * keep it awake; a call from here to the box (a message, a wait) brings the next read forward.
 */
export const IDLE_READ_MS = 11 * 60_000;

/**
 * The owner's reader of its boxes: one `instabox ls` a minute (which wakes nothing), then a read of
 * each awake box that is due. It hands child-box requests to the controller and finishes the ledger
 * rows of the child boxes it attached. Pull request 2's lifetime checks read through the same loop.
 */
export const makeBoxReader = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly instabox: InstaboxClientShape;
  readonly ownerEnvironmentId: EnvironmentId;
  readonly controller: Pick<
    BoxController,
    "nested" | "failNested" | "retellNested" | "retireNested"
  >;
  /** Reads the box, telling it again who it is (its Nuko may have updated since it was told). */
  readonly read: (
    environmentId: EnvironmentId,
    identify: { readonly box: string; readonly depth: number; readonly switchSize: number | null },
  ) => Effect.Effect<PeerBoxRequestsResult, OrchestratorMcpFailure>;
}) => {
  const nextReadAt = new Map<string, number>();
  const lastReadAt = new Map<string, number>();

  const handle = Effect.fn("Nuko.boxReaderHandle")(function* (
    parent: BoxRow,
    request: PeerBoxRequest,
  ) {
    const mine = yield* readBox(deps.sql, request.id);
    // The box missed the failure notice while waiting: tell it again so its thread hears.
    if ((request.state === "pending" || request.state === "attaching") && mine?.state === "failed")
      return yield* deps.controller.retellNested(mine.id);
    if (request.state === "pending") {
      if (mine !== undefined) return;
      yield* deps.controller.nested({
        parent,
        id: request.id,
        threadId: request.threadId,
        boxName: request.boxName,
        size: request.size === 2 || request.size === 8 ? request.size : 4,
        repository: request.repository,
      });
      return;
    }
    if (mine === undefined || mine.kind !== "nested") return;
    if (request.state === "failed") {
      yield* deps.controller.failNested(
        mine.id,
        request.error ?? "the parent box reported a failure",
      );
      return;
    }
    if (request.childThreadId !== null && mine.thread_id === null) {
      // The lifetime takes the box once it has a thread. It hears the task's end from this
      // ledger, not by reading the box through its parent every minute, so it starts idle.
      yield* updateLifetime(deps.sql, mine.id, { watching: 0, tail_read: 0 });
      yield* updateBox(deps.sql, mine.id, { thread_id: request.childThreadId });
    }
    // The task ended (completed, failed or cancelled on the parent box): the lifetime's rules and
    // its guarded delete take it from here. This is the only start of a nested box's clock. A
    // delete that found the thread running cleared it; it starts again from the later of the
    // task's end and the thread's last change that delete saw.
    const ended = request.taskEndedAt ?? null;
    if (ended !== null && mine.state === "ready" && request.childThreadId !== null) {
      const life = yield* readLifetime(deps.sql, mine.id);
      if (life.turn_ended_at === null) {
        const seen = life.thread_updated_at;
        const from = seen !== null && Date.parse(seen) > Date.parse(ended) ? seen : ended;
        yield* updateLifetime(deps.sql, mine.id, { turn_ended_at: from });
      }
    }
  });

  /** One pass: retires nested boxes whose parent box is gone, then reads every awake box due. */
  const tick = Effect.fn("Nuko.boxReaderTick")(function* () {
    const ready = yield* boxesIn(deps.sql, "ready");
    for (const child of ready) {
      if (child.kind !== "nested" || child.parent_environment_id === null) continue;
      const parents = yield* deps.sql<BoxRow>`
        SELECT * FROM nuko_boxes WHERE environment_id = ${child.parent_environment_id}
        AND kind != 'nested' ORDER BY created_at DESC LIMIT 1
      `;
      const parent = parents[0];
      if (parent === undefined || parent.state === "deleted" || parent.state === "failed")
        yield* deps.controller
          .retireNested(child.id)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("A nested box could not be retired.", { cause }),
            ),
          );
    }
    const boxes = ready.filter(
      (row) => row.kind !== "nested" && row.environment_id !== null && row.box_id !== null,
    );
    if (boxes.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    const due = boxes.filter((row) => {
      const environmentId = row.environment_id as string;
      return (
        (nextReadAt.get(row.id) ?? 0) <= now ||
        boxUsedSince(environmentId, lastReadAt.get(row.id) ?? 0)
      );
    });
    if (due.length === 0) return;
    const listed = yield* deps.instabox
      .list({ "managed-by": "nuko", "owner-env": deps.ownerEnvironmentId })
      .pipe(Effect.orElseSucceed(() => []));
    const running = new Set(listed.filter((box) => box.state === "running").map((box) => box.id));
    for (const row of due) {
      if (!running.has(row.box_id as string)) {
        // Asleep: reading it would wake it. Look again at the next listing.
        nextReadAt.set(row.id, now + BUSY_READ_MS);
        continue;
      }
      lastReadAt.set(row.id, now);
      const result = yield* deps
        .read(row.environment_id as EnvironmentId, {
          box: row.box_name,
          depth: row.depth,
          switchSize: row.switch_size,
        })
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        nextReadAt.set(row.id, now + BUSY_READ_MS);
        continue;
      }
      const busy =
        result.success.turnRunning ||
        result.success.requests.some(
          (request) => request.state === "pending" || request.state === "attaching",
        );
      nextReadAt.set(row.id, now + (busy ? BUSY_READ_MS : IDLE_READ_MS));
      for (const request of result.success.requests)
        yield* handle(row, request).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A box's child-box request could not be handled.", { cause }),
          ),
        );
      yield* awakeBoxWasRead(row.environment_id as EnvironmentId);
    }
  });

  return { tick };
};
