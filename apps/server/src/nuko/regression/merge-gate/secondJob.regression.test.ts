import { assert, beforeEach, describe, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { threadPullRequestKeyOf } from "../../../sourceControl/threadPullRequests.ts";
import { ensureBotWakeBatch } from "../../botWakeBatch.ts";
import { nukoPropagateRuleBundleAroundLaunch } from "../../constitution/propagate.ts";
import {
  activeConstitutionStore,
  createHydratedConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { provideSql } from "../../openWork/OpenWorkService.testkit.ts";
import {
  stageReportedPullRequest,
  WorkerCreatedPullRequest,
} from "../../openWork/reportedPullRequests.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { checkout, harbor, makeHoldWorld, menu, pm, type Reading } from "./mergeHold.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

type World = ReturnType<typeof makeHoldWorld>;
type By = "owner" | "nobody";

const CHECKED = 88;
const PULL_REQUEST = `https://github.com/acme/web/pull/${CHECKED}`;

const play = <A, E>(
  story: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    OpenWork | ThreadManagementService.ThreadManagementService | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    setConstitutionStoreForTest(yield* createHydratedConstitutionStore({ sql }));
    const world = makeHoldWorld();
    return yield* world.play(story(world).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  }).pipe(Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)), provideSql);

const job = Effect.fnUntraced(function* (
  world: World,
  hour: number,
  by: By,
  words = `Do job ${hour}.`,
) {
  yield* by === "owner"
    ? world.says("owner", harbor, `turn-${hour}`, words, pm(hour))
    : world.says("report", harbor, `turn-${hour}`, "Time for the daily look.", pm(hour));
  yield* world.messages(checkout, `Job ${hour}`, pm(hour, 1));
  yield* world.endTurn;
});

const opens = Effect.fnUntraced(function* (hour: number) {
  const sql = yield* SqlClient.SqlClient;
  const link = {
    host: "github.com",
    repository: "acme/web",
    number: CHECKED,
    url: PULL_REQUEST,
    linkedAt: DateTime.formatIso(DateTime.makeUnsafe(pm(hour, 2))),
    source: "created" as const,
    snapshot: null,
  };
  yield* stageReportedPullRequest(sql, { findThread: () => Effect.succeed(null) }, {
    id: EventId.make(`opened-${hour}`),
    type: "thread.pull-request-synced",
    threadId: checkout,
    occurredAt: DateTime.makeUnsafe(pm(hour, 2)),
    payload: {
      projectId: ProjectId.make("web"),
      archivedAt: null,
      deletedAt: null,
      pullRequests: [link],
    },
  } as never).pipe(
    Effect.provideService(WorkerCreatedPullRequest, {
      threadId: checkout,
      runId: RunId.make(`run-${checkout}-${pm(hour, 1)}`),
      prKey: threadPullRequestKeyOf(link),
    }),
  );
});

const settles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly id: string }>`
    SELECT id FROM nuko_open_work WHERE bot_thread_id = ${harbor} AND thread_id = ${checkout}
  `;
  const service = yield* OpenWork;
  assert.isTrue(
    yield* service.close({ botThreadId: harbor, id: row!.id, reason: "Merged.", by: "bot" }),
  );
});

const nothing: Reading = () => ({ means: "nothing" });
const ofAnother = { means: "otherJob", job: "https://github.com/acme/web/pull/87" } as const;

const checkAfter = (
  jobs: ReadonlyArray<By | `${By}, opens it`>,
  read: Reading = nothing,
  beforeTheLast: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient> = Effect.void,
) =>
  play((world) =>
    Effect.gen(function* () {
      for (const [index, by] of jobs.entries()) {
        if (index > 0) yield* settles;
        if (index === jobs.length - 1) yield* beforeTheLast;
        yield* job(world, 3 + index, by.startsWith("owner") ? "owner" : "nobody");
        if (by.endsWith("opens it")) yield* opens(3 + index);
      }
      return yield* world.check(checkout, undefined, read);
    }),
  );

const MERGES = "merges: owner_task";
const ASKS = "waits: unrequested";
const verdict = ({ autoMerge, grantStatus }: Effect.Success<ReturnType<typeof checkAfter>>) =>
  `${autoMerge ? "merges" : "waits"}: ${grantStatus}`;

describe("a worker's second job", () => {
  // Regression for #458
  it.effect("#458 asks the owner when they did not order it, whatever the Bot says", () =>
    Effect.forEach([nothing, () => ({ means: "allows" }) as const, () => ofAnother], (read) =>
      Effect.map(checkAfter(["owner", "nobody, opens it"], read), (checked) =>
        assert.strictEqual(verdict(checked), ASKS),
      ),
    ),
  );

  // Regression for #458
  it.effect("#458 passes when the owner ordered it, and rests on that order", () =>
    Effect.gen(function* () {
      const first: Reading = (text) => (text === "Do job 3." ? ofAnother : { means: "nothing" });
      const second: Reading = (text) => (text === "Do job 4." ? ofAnother : { means: "nothing" });
      const checked = yield* checkAfter(["owner", "owner, opens it"], first);
      assert.strictEqual(verdict(checked), MERGES);
      assert.include(checked.next, "Do job 4.");
      assert.notInclude(checked.next, "Do job 3.");
      assert.isFalse((yield* checkAfter(["owner", "owner, opens it"], second)).autoMerge);
      assert.strictEqual(verdict(yield* checkAfter(["nobody", "owner, opens it"])), MERGES);
    }),
  );

  // Regression for #458
  it.effect("#458 changes nothing for a pull request of a job before it", () =>
    Effect.gen(function* () {
      const first = yield* checkAfter(["owner, opens it", "nobody"]);
      assert.strictEqual(verdict(first), MERGES);
      assert.include(first.next, "Do job 3.");
      const middle = yield* checkAfter(["owner", "owner, opens it", "nobody"]);
      assert.strictEqual(verdict(middle), MERGES);
      assert.include(middle.next, "Do job 4.");
      const unordered = yield* checkAfter(["owner", "nobody, opens it", "owner"]);
      assert.strictEqual(verdict(unordered), ASKS);
    }),
  );

  // Regression for #458
  it.effect("#458 asks when nothing tells which job made it, unless the owner ordered all", () =>
    Effect.gen(function* () {
      for (const jobs of [
        ["nobody", "owner"],
        ["owner", "nobody"],
        ["owner", "nobody", "owner"],
      ] as const)
        assert.strictEqual(verdict(yield* checkAfter(jobs)), ASKS, jobs.join());
      assert.strictEqual(verdict(yield* checkAfter(["owner", "owner"])), MERGES);
    }),
  );

  // Regression for #458
  it.effect("#458 does not call it the Bot's own work when nothing tells which job made it", () =>
    play((world) =>
      Effect.gen(function* () {
        yield* job(world, 3, "owner");
        yield* settles;
        yield* job(world, 4, "nobody");
        const service = yield* OpenWork;
        const asked = { botThreadId: harbor, workerThreadId: checkout };
        const { grant } = yield* service.resolveMergeGrant!(asked);
        assert.deepStrictEqual(grant, { kind: "unrequested" });
      }),
    ),
  );

  // Regression for #458
  it.effect("#458 keeps a release branch to the one job the owner named it for", () =>
    play((world) =>
      Effect.gen(function* () {
        const service = yield* OpenWork;
        const branches = Effect.map(
          service.resolveMergeGrant!({ botThreadId: harbor, pullRequestUrl: PULL_REQUEST }),
          ({ grant }) => (grant?.kind === "owner" ? grant.allowedBaseBranches : undefined),
        );
        const carried = (worker: ThreadId) =>
          activeConstitutionStore().getVerifiedThreadBundle(worker)?.payload.taskGrant
            ?.allowedBaseBranches;
        yield* job(world, 3, "owner", "Port this into release/1.0.");
        yield* settles;
        yield* job(world, 4, "owner", "Port this into release/2.0.");
        yield* opens(4);
        assert.deepStrictEqual(yield* branches, ["release/2.0"]);
        assert.deepStrictEqual(carried(checkout), ["release/2.0"]);
        for (const [sentAt, worker, expected] of [
          [pm(3, 30), "worker-late", []],
          [pm(4, 30), "worker-now", ["release/2.0"]],
        ] as const) {
          yield* world.says("bot", harbor, `turn-${worker}`, "Found one.", sentAt, {
            senderThreadId: checkout,
          });
          yield* world.messages(ThreadId.make(worker), "Fix the finding", pm(4, 40));
          yield* world.endTurn;
          assert.deepStrictEqual(carried(ThreadId.make(worker)), expected, worker);
        }
        yield* settles;
        yield* job(world, 5, "owner");
        assert.deepStrictEqual(yield* branches, ["release/2.0"]);
        assert.deepStrictEqual(carried(checkout), []);
      }),
    ),
  );

  // Regression for #458
  it.effect("#458 has no order behind it when the first job's record is already deleted", () =>
    Effect.gen(function* () {
      const forgets = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`DELETE FROM nuko_open_work WHERE thread_id = ${checkout}`,
      );
      const checked = yield* checkAfter(["owner", "nobody"], nothing, forgets);
      assert.strictEqual(verdict(checked), ASKS);
    }),
  );

  // Regression for #458
  it.effect("#458 lends no permission of another job to a worker started from its updates", () =>
    Effect.forEach(["in time", "late", "late, in a wake"], (arrives) =>
      play((world) =>
        Effect.gen(function* () {
          yield* job(world, 3, "owner");
          yield* settles;
          yield* job(world, 4, "nobody");
          if (arrives !== "in time") {
            yield* settles;
            yield* job(world, 5, "owner");
          }
          if (arrives === "late, in a wake") {
            const sql = yield* SqlClient.SqlClient;
            yield* ensureBotWakeBatch(sql);
            yield* sql`
              INSERT INTO nuko_bot_wakes (wake_key, bot_thread_id, text, notification_json,
                queued_at, batch_id, subject_key)
              VALUES ('end', ${harbor}, '', '{}', ${pm(4, 30)}, 'held', ${`["env-home","${checkout}"]`})
            `;
            yield* world.says("report", harbor, "turn-6", "It ended.", pm(6), {
              id: MessageId.make("bot-wake:held"),
            });
          } else
            yield* world.says("bot", harbor, "turn-6", "Found one.", pm(4, 30), {
              senderThreadId: checkout,
            });
          yield* world.messages(menu, "Fix the finding", pm(6, 1));
          yield* world.endTurn;
          const checked = yield* world.check(menu, undefined, nothing);
          assert.strictEqual(verdict(checked), ASKS, arrives);
        }),
      ),
    ),
  );

  // Regression for #458
  it.effect("#458 lends no permission of the first to a worker it starts itself", () =>
    play((world) =>
      Effect.gen(function* () {
        const helper = ThreadId.make("worker-helper");
        const caller = { id: checkout, title: "Checkout", botConfig: null };
        yield* job(world, 3, "owner");
        yield* settles;
        yield* job(world, 4, "nobody");
        yield* nukoPropagateRuleBundleAroundLaunch(
          caller as never,
          helper,
          false,
          Effect.succeed(false),
        )(Effect.void);
        assert.strictEqual(verdict(yield* world.check(helper, undefined, nothing)), ASKS);
      }),
    ),
  );
});
