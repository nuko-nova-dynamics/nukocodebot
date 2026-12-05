import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProposalService from "./ProposalService.ts";

const botId = ThreadId.make("bot-proposal-test");

const run = <A, E>(body: Effect.Effect<A, E, ProposalService.ProposalService>) =>
  body.pipe(
    Effect.provide(ProposalService.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );

it.effect(
  "queues proposals, permanently suppresses Julio-dismissed keys, and validates ASCII dedupKeys strictly",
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
        assert.strictEqual(created.proposals[0]!.dedupKey, "nightly-pr-digest");

        // Spaces, invalid chars, and non-ASCII Unicode case-folding chars (U+212A Kelvin sign) are rejected.
        for (const badKey of ["Nightly PR Digest", "release/\u212Ait"]) {
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                proposals.propose({
                  botThreadId: botId,
                  dedupKey: badKey,
                  title: "Bad key",
                  rationale: "Bad key",
                  proposedAction: "Bad key",
                }),
              ),
            ),
          );
        }

        // Retrying an already-pending dedupKey is idempotent (recovers from a lost tool result)
        // and notifies open subscribers so stale panels still receive the pending proposal.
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
        assert.lengthOf(retried.proposals, 1);
        const snapshots = yield* Fiber.join(retryUpdates);
        assert.lengthOf(snapshots, 2);

        // Julio dismisses -> permanently suppresses the dedupKey.
        const afterDismiss = yield* proposals.dismiss(botId, created.proposalId);
        assert.lengthOf(afterDismiss.proposals, 0);

        const reProposeExit = yield* Effect.exit(
          proposals.propose({
            botThreadId: botId,
            dedupKey: "nightly-pr-digest",
            title: "Try again",
            rationale: "Trying again",
            proposedAction: "Create routine",
          }),
        );
        assert.isTrue(Exit.isFailure(reProposeExit));

        const all = yield* proposals.list(botId, true);
        assert.strictEqual(all[0]!.state, "dismissed");
        assert.strictEqual(all[0]!.decidedBy, "julio");

        // `release/qa` and `releaseqa` stay distinct (no silent slash stripping collision).
        const slashProp = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "release/qa",
          title: "Release QA checklist",
          rationale: "Repeated release checks",
          proposedAction: "Add QA checklist",
        });
        yield* proposals.dismiss(botId, slashProp.proposalId);
        const noSlashProp = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "releaseqa",
          title: "Release QA separate",
          rationale: "Different key",
          proposedAction: "Different action",
        });
        assert.strictEqual(noSlashProp.proposals[0]!.dedupKey, "releaseqa");
      }),
    ),
);

const fixtureProposal = {
  botThreadId: botId,
  dedupKey: "fictional-exhibit-index",
  title: "Index the sample exhibit",
  rationale: "The fixture catalog is hard to navigate.",
  proposedAction: "Make a read-only index of the sample exhibit.",
};

it.effect("remembers the owner's exact dismissal when a later Bot turn uses a new key", () =>
  Effect.gen(function* () {
    const originalId = yield* Effect.gen(function* () {
      const proposals = yield* ProposalService.ProposalService;
      const original = yield* proposals.propose(fixtureProposal);
      yield* proposals.dismiss(botId, original.proposalId);
      return original.proposalId;
    }).pipe(Effect.provide(ProposalService.layer));

    // A fresh service reads the original decision from the same SQLite database.
    yield* Effect.gen(function* () {
      const proposals = yield* ProposalService.ProposalService;
      const result = yield* proposals
        .propose({ ...fixtureProposal, dedupKey: "fictional-exhibit-index-v2" })
        .pipe(
          Effect.match({
            onSuccess: () => "queued",
            onFailure: ({ message }) => message,
          }),
        );
      const rows = yield* proposals.list(botId, true);
      assert.deepStrictEqual(
        {
          dismissed: rows
            .filter(({ state }) => state === "dismissed")
            .map(({ proposalId, decidedBy }) => ({ proposalId, decidedBy })),
          pending: rows.filter(({ state }) => state === "pending").length,
          outcome: result,
        },
        {
          dismissed: [{ proposalId: originalId, decidedBy: "julio" }],
          pending: 0,
          outcome: "Julio already dismissed this exact proposal. No new proposal was queued.",
        },
      );
    }).pipe(Effect.provide(ProposalService.layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "does not reuse a dismissal for changes in the proposal, a different Bot or a withdrawal",
  () =>
    run(
      Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        const original = yield* proposals.propose(fixtureProposal);
        yield* proposals.dismiss(botId, original.proposalId);

        const other = ThreadId.make("other-bot");
        const variants = [
          { title: "Index the separate sample exhibit" },
          { rationale: "New fixture scope after catalog relocation." },
          { proposedAction: "Make a read-only index of the sample gallery." },
          { botThreadId: other },
        ];
        for (const [index, changes] of variants.entries()) {
          const distinct = yield* proposals.propose({
            ...fixtureProposal,
            ...changes,
            dedupKey: `fictional-variant-${index}`,
          });
          assert.isTrue(
            distinct.proposals.some(({ proposalId }) => proposalId === distinct.proposalId),
          );
        }

        const changed = {
          ...fixtureProposal,
          title: "Index a separate exhibit",
          dedupKey: "withdraw-me",
        };
        const pending = yield* proposals.propose(changed);
        yield* proposals.withdraw(botId, pending.proposalId);
        const reoffered = yield* proposals.propose({ ...changed, dedupKey: "reoffer-withdrawn" });
        assert.notStrictEqual(reoffered.proposalId, pending.proposalId);
      }),
    ),
);

it.effect(
  "does not infer a dismissal when exact old cards record conflicting owner decisions",
  () =>
    run(
      Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        const original = yield* proposals.propose(fixtureProposal);
        const stillPending = yield* proposals.propose({
          ...fixtureProposal,
          dedupKey: "other-pending-key",
        });
        yield* proposals.dismiss(botId, original.proposalId);
        yield* proposals.accept(botId, stillPending.proposalId);
        const next = yield* proposals.propose({
          ...fixtureProposal,
          dedupKey: "after-conflicting-decisions",
        });
        assert.notStrictEqual(next.proposalId, original.proposalId);
        assert.lengthOf(next.proposals, 1);
        assert.strictEqual(next.proposals[0]!.state, "pending");
      }),
    ),
);

it.effect("does not equate full proposals with the same clipped action", () =>
  run(
    Effect.gen(function* () {
      const proposals = yield* ProposalService.ProposalService;
      const prefix = "Check the sample exhibit record. ".repeat(14);
      const first = yield* proposals.propose({
        ...fixtureProposal,
        proposedAction: prefix + "first sample",
      });
      yield* proposals.dismiss(botId, first.proposalId);
      const displayed = first.proposals[0]!.proposedAction;
      assert.isTrue(displayed.endsWith("…"));
      // Both look like the old saved text; it cannot attest which original action the owner saw.
      const second = yield* proposals.propose({
        ...fixtureProposal,
        dedupKey: "different-visible-tail",
        proposedAction: prefix + "different sample",
      });
      assert.strictEqual(second.proposals[0]!.proposedAction, displayed);
      const literal = yield* proposals.propose({
        ...fixtureProposal,
        dedupKey: "literal-ellipsis-action",
        proposedAction: displayed,
      });
      assert.notStrictEqual(literal.proposalId, first.proposalId);
    }),
  ),
);

it.effect(
  "enforces max 5 pending proposals cap, accepts, supports withdraw, and rejects secrets",
  () =>
    run(
      Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;

        const secretExit = yield* Effect.exit(
          proposals.propose({
            botThreadId: botId,
            dedupKey: "bad-secret",
            title: "Rotate key",
            rationale: "Found sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456",
            proposedAction: "Rotate it",
          }),
        );
        assert.isTrue(Exit.isFailure(secretExit));

        const ids: string[] = [];
        for (let i = 0; i < 5; i += 1) {
          const res = yield* proposals.propose({
            botThreadId: botId,
            dedupKey: `idea-${i}`,
            title: `Automate staging check ${i}`,
            rationale: `Pattern ${i}`,
            proposedAction: `Action ${i}`,
          });
          ids.push(res.proposalId);
        }

        // 6th pending proposal is rejected until Julio clears one.
        const capExit = yield* Effect.exit(
          proposals.propose({
            botThreadId: botId,
            dedupKey: "idea-5",
            title: "Idea 5",
            rationale: "Pattern 5",
            proposedAction: "Action 5",
          }),
        );
        assert.isTrue(Exit.isFailure(capExit));

        // Accepting idea-0 frees a pending slot.
        yield* proposals.accept(botId, ids[0]!);
        const afterAccept = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "idea-5",
          title: "Idea 5",
          rationale: "Pattern 5",
          proposedAction: "Action 5",
        });
        assert.lengthOf(afterAccept.proposals, 5);

        // Bot can withdraw its own pending proposal without permanently suppressing its dedupKey.
        yield* proposals.withdraw(botId, ids[1]!);
        const reQueued = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "idea-1",
          title: "Updated staging check 1",
          rationale: "Updated rationale",
          proposedAction: "Updated action",
        });
        assert.lengthOf(reQueued.proposals, 5);

        // Even after 40 newer dismissed proposals, list(botId, true) still includes pending proposals.
        const keepPendingId = ids[2]!;
        for (const id of [ids[3]!, ids[4]!, reQueued.proposalId]) {
          yield* proposals.dismiss(botId, id);
        }
        for (let i = 0; i < 40; i += 1) {
          const extra = yield* proposals.propose({
            botThreadId: botId,
            dedupKey: `dismissed-history-${i}`,
            title: `Old idea ${i}`,
            rationale: `Reason ${i}`,
            proposedAction: `Action ${i}`,
          });
          yield* proposals.dismiss(botId, extra.proposalId);
        }
        const history = yield* proposals.list(botId, true);
        assert.isTrue(
          history.some((row) => row.proposalId === keepPendingId && row.state === "pending"),
        );
        // Subscription reports truncated: true once decided history exceeds the 45-row window,
        // and withdrawing a newly added proposal keeps its explicit `withdrawn` status visible.
        const toWithdraw = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "withdraw-after-truncation",
          title: "Temporary idea",
          rationale: "Testing withdrawn visibility",
          proposedAction: "Do temporary work",
        });
        yield* proposals.withdraw(botId, toWithdraw.proposalId);
        const page = Option.getOrThrow(yield* Stream.runHead(proposals.subscribe(botId, true)));
        assert.isTrue(page.truncated);
        assert.isTrue(
          page.proposals.some((row) => row.proposalId === keepPendingId && row.state === "pending"),
        );
        assert.strictEqual(
          page.proposals.find((row) => row.proposalId === toWithdraw.proposalId)?.state,
          "withdrawn",
        );
      }),
    ),
);

it.effect("wakes the Bot when Julio accepts a proactive proposal", () => {
  const wakes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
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
            Effect.sync(() => {
              wakes.push({ threadId: input.threadId, text: input.text });
              return { sequence: wakes.length, storedEvents: [] } as never;
            }),
          getThreadRecords: () => Effect.succeed({ messages: [] } as never),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const proposals = yield* ProposalService.ProposalService;
    const queued = yield* proposals.propose({
      botThreadId: botId,
      dedupKey: "nightly-test-routine",
      title: "Nightly test routine",
      rationale: "Tests regressed twice overnight.",
      proposedAction: "Create a 07:00 routine running vp test run.",
    });
    yield* proposals.accept(botId, queued.proposalId);
    assert.lengthOf(wakes, 1);
    assert.strictEqual(wakes[0]!.threadId, botId);
    assert.include(wakes[0]!.text, "Create a 07:00 routine running vp test run.");
  }).pipe(Effect.provide(layer));
});

it.effect("persists accepted proposal wakes for retry when initial delivery fails", () => {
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
              if (attempts === 1) {
                return yield* Effect.fail(new Error("transient db busy") as never);
              }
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

    // Next wake poll retries delivery and marks the wake sent so later polls are no-ops.
    yield* proposals.deliverPendingWakes();
    assert.strictEqual(attempts, 2);
    assert.lengthOf(delivered, 1);
    assert.include(delivered[0]!.text, "Run the queued check.");

    yield* proposals.deliverPendingWakes();
    assert.strictEqual(attempts, 2);
    assert.lengthOf(delivered, 1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "looks up an older withdrawn proposal by ID even after 45 newer proposals truncate the page",
  () =>
    run(
      Effect.gen(function* () {
        const proposals = yield* ProposalService.ProposalService;
        const oldest = yield* proposals.propose({
          botThreadId: botId,
          dedupKey: "oldest-withdrawn",
          title: "Oldest withdrawn",
          rationale: "Superseded early.",
          proposedAction: "Skip.",
        });
        yield* proposals.withdraw(botId, oldest.proposalId);
        for (let i = 0; i < 45; i += 1) {
          const next = yield* proposals.propose({
            botThreadId: botId,
            dedupKey: `newer-dismissed-${i}`,
            title: `Newer ${i}`,
            rationale: "Noise.",
            proposedAction: "None.",
          });
          yield* proposals.dismiss(botId, next.proposalId);
        }
        const fetched = yield* proposals.get(botId, oldest.proposalId);
        assert.isNotNull(fetched);
        assert.strictEqual(fetched!.state, "withdrawn");
      }),
    ),
);

it.effect("refuses proposals that call owner-only Bot tools", () =>
  run(
    Effect.gen(function* () {
      const proposals = yield* ProposalService.ProposalService;
      const refused = yield* Effect.flip(
        proposals.propose({
          botThreadId: botId,
          dedupKey: "spawn-helper-bot",
          title: "Create a helper Bot",
          rationale: "Need dedicated triage.",
          proposedAction: "Call t3_bot_create to add a triage Bot.",
        }),
      );
      assert.include(refused.message, "Owner-only Bot changes");
    }),
  ),
);
