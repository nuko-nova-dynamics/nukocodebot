import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProposalService from "./ProposalService.ts";
import { priorOwnerDecision } from "./store.ts";

const botId = ThreadId.make("bot-proposal-test");

const run = <A, E>(body: Effect.Effect<A, E, ProposalService.ProposalService>) =>
  body.pipe(
    Effect.provide(ProposalService.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );

const fixtureProposal = {
  botThreadId: botId,
  dedupKey: "fictional-exhibit-index",
  title: "Index the sample exhibit",
  rationale: "The fixture catalog is hard to navigate.",
  proposedAction: "Make a read-only index of the sample exhibit.",
};

it.effect(
  "queues proposals, suppresses dismissed keys, validates ASCII dedupKeys, and keeps slash keys distinct",
  () =>
    run(
      Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        const created = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "nightly-pr-digest",
          title: "Add a nightly PR digest routine",
          rationale: "You asked about open PRs three evenings in a row.",
          proposedAction: "Create a fixed_time 19:00 routine summarizing open PRs.",
        });
        assert.lengthOf(created.proposals, 1);

        for (const badKey of ["Nightly PR Digest", "release/\u212Ait"]) {
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(proposals.propose({ ...fixtureProposal, dedupKey: badKey })),
            ),
          );
        }

        const retryUpdates = yield* Stream.take(proposals.subscribe(botId, false), 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        const retried = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "nightly-pr-digest",
          title: "Duplicate",
          rationale: "Duplicate",
          proposedAction: "Duplicate",
        });
        assert.strictEqual(retried.proposalId, created.proposalId);
        assert.lengthOf(yield* Fiber.join(retryUpdates), 2);

        const afterDismiss = yield* proposals.dismiss(botId, created.proposalId);
        assert.lengthOf(afterDismiss.proposals, 0);
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              proposals.propose({ ...fixtureProposal, dedupKey: "nightly-pr-digest" }),
            ),
          ),
        );
        const all = yield* proposals.list(botId, true);
        assert.strictEqual(all[0]!.state, "dismissed");
        assert.strictEqual(all[0]!.decidedBy, "julio");

        const slashProp = yield* proposals.propose({ ...fixtureProposal, dedupKey: "release/qa" });
        yield* proposals.dismiss(botId, slashProp.proposalId);
        const noSlashProp = yield* proposals.propose({
          ...fixtureProposal,
          dedupKey: "releaseqa",
          title: "Release QA separate",
        });
        assert.strictEqual(noSlashProp.proposals[0]!.dedupKey, "releaseqa");
      }),
    ),
);

it.effect(
  "remembers exact owner dismissals across restarts without suppressing changed, withdrawn, other-Bot, or conflicting proposals",
  () =>
    Effect.gen(function* () {
      const originalId = yield* Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        const original = yield* proposals.propose(fixtureProposal);
        yield* proposals.dismiss(botId, original.proposalId);
        return original.proposalId;
      }).pipe(Effect.provide(ProposalService.layer));

      yield* Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(yield* priorOwnerDecision(sql, fixtureProposal), [
          { state: "dismissed" },
        ]);
        const dupExit = yield* Effect.exit(
          proposals.propose({ ...fixtureProposal, dedupKey: "fictional-exhibit-index-v2" }),
        );
        assert.isTrue(Exit.isFailure(dupExit));

        for (const [index, changes] of [
          { title: "Index the separate sample exhibit" },
          { rationale: "New fixture scope." },
          { proposedAction: "Make a read-only index of the sample gallery." },
          { botThreadId: ThreadId.make("other-bot") },
        ].entries()) {
          const targetBot = changes.botThreadId ?? botId;
          const distinct = yield* proposals.propose({
            ...fixtureProposal,
            ...changes,
            dedupKey: `variant-${index}`,
          });
          assert.isTrue(
            distinct.proposals.some(({ proposalId }) => proposalId === distinct.proposalId),
          );
          yield* proposals.withdraw(targetBot, distinct.proposalId);
        }

        const withdrawTarget = {
          ...fixtureProposal,
          title: "Withdrawable exhibit",
          dedupKey: "withdraw-me",
        };
        const pending = yield* proposals.propose(withdrawTarget);
        yield* proposals.withdraw(botId, pending.proposalId);
        const reoffered = yield* proposals.propose({
          ...withdrawTarget,
          dedupKey: "reoffer-withdrawn",
        });
        assert.notStrictEqual(reoffered.proposalId, pending.proposalId);
        yield* proposals.withdraw(botId, reoffered.proposalId);

        // Conflicting old cards (one dismissed, one accepted) do not infer a blanket dismissal.
        const conflict = {
          ...fixtureProposal,
          title: "Conflicting decision",
          dedupKey: "conflict-1",
        };
        const c1 = yield* proposals.propose(conflict);
        const c2 = yield* proposals.propose({ ...conflict, dedupKey: "conflict-2" });
        yield* proposals.dismiss(botId, c1.proposalId);
        yield* proposals.accept(botId, c2.proposalId);
        const afterConflict = yield* proposals.propose({ ...conflict, dedupKey: "conflict-3" });
        assert.notStrictEqual(afterConflict.proposalId, originalId);
      }).pipe(Effect.provide(ProposalService.layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "enforces 5-pending cap, secret and owner-only guards, withdraw, pagination truncation, and get() past page cap",
  () =>
    run(
      Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              proposals.propose({
                ...fixtureProposal,
                dedupKey: "bad-secret",
                rationale: "Found sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456",
              }),
            ),
          ),
        );
        const ownerOnly = yield* Effect.flip(
          proposals.propose({
            ...fixtureProposal,
            dedupKey: "spawn-helper-bot",
            proposedAction: "Call t3_bot_create to add a triage Bot.",
          }),
        );
        assert.include(ownerOnly.message, "Owner-only Bot changes");

        const ids: string[] = [];
        for (let i = 0; i < 5; i += 1) {
          const res = yield* proposals.propose({
            botThreadId: botId,
            dedupKey: `idea-${i}`,
            title: `Check ${i}`,
            rationale: `Pattern ${i}`,
            proposedAction: `Action ${i}`,
          });
          ids.push(res.proposalId);
        }
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(proposals.propose({ ...fixtureProposal, dedupKey: "idea-5" })),
          ),
        );

        yield* proposals.accept(botId, ids[0]!);
        const afterAccept = yield* proposals.propose({ ...fixtureProposal, dedupKey: "idea-5" });
        assert.lengthOf(afterAccept.proposals, 5);

        yield* proposals.withdraw(botId, ids[1]!);
        const reQueued = yield* proposals.propose({
          ...fixtureProposal,
          dedupKey: "idea-1",
          title: "Updated check 1",
        });
        assert.lengthOf(reQueued.proposals, 5);

        const keepPendingId = ids[2]!;
        for (const id of [ids[3]!, ids[4]!, reQueued.proposalId]) {
          yield* proposals.dismiss(botId, id);
        }
        for (let i = 0; i < 42; i += 1) {
          const extra = yield* proposals.propose({
            botThreadId: botId,
            dedupKey: `dismissed-history-${i}`,
            title: `Old idea ${i}`,
            rationale: `Reason ${i}`,
            proposedAction: `Action ${i}`,
          });
          yield* proposals.dismiss(botId, extra.proposalId);
        }
        const page = Option.getOrThrow(yield* Stream.runHead(proposals.subscribe(botId, true)));
        assert.isTrue(page.truncated);
        assert.isTrue(
          page.proposals.some((row) => row.proposalId === keepPendingId && row.state === "pending"),
        );
        // Older withdrawn proposal pushed off the 45-row page is still retrievable by ID.
        const fetched = yield* proposals.get(botId, ids[1]!);
        assert.strictEqual(fetched?.state, "withdrawn");
      }),
    ),
);

it.effect(
  "wakes the Bot on accept, persists failed wakes for retry, and deduplicates later polls",
  () => {
    let attempts = 0;
    const delivered: Array<{ messageId: string; text: string }> = [];
    const layer = ProposalService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: (id) =>
              Effect.succeed(
                id === botId
                  ? ({
                      id: botId,
                      projectId: ProjectId.make("project-app"),
                      lineage: { parentThreadId: null },
                      botConfig: { enabled: true, muteChildren: false },
                      deletedAt: null,
                      archivedAt: null,
                    } as never)
                  : null,
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Effect.gen(function* () {
                attempts += 1;
                if (attempts === 1)
                  return yield* Effect.fail(new Error("transient db busy") as never);
                delivered.push({ messageId: String(input.messageId), text: input.text });
                return { sequence: delivered.length, storedEvents: [] } as never;
              }),
            getThreadRecords: (_threadId, _slices, options) =>
              Effect.succeed({
                messages: delivered.filter((entry) =>
                  (options?.messageIds ?? []).map(String).includes(entry.messageId),
                ),
              } as never),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const proposals = yield* ProposalService.ProposalService;
      const queued = yield* proposals.propose({
        botThreadId: botId,
        dedupKey: "retry-wake-proposal",
        title: "Retry wake proposal",
        rationale: "Transient errors should not strand accepted work.",
        proposedAction: "Run the queued check.",
      });
      yield* proposals.accept(botId, queued.proposalId);
      assert.strictEqual(attempts, 1);
      assert.lengthOf(delivered, 0);

      yield* proposals.deliverPendingWakes();
      assert.strictEqual(attempts, 2);
      assert.lengthOf(delivered, 1);
      assert.include(delivered[0]!.text, "Run the queued check.");

      yield* proposals.deliverPendingWakes();
      assert.strictEqual(attempts, 2);
      assert.lengthOf(delivered, 1);
    }).pipe(Effect.provide(layer));
  },
);
