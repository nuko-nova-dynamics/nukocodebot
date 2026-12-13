/**
 * Protected regression tests for worker rule bundles: a worker inherits the owner's shared rules,
 * never the launching Bot's own preference lines (its role and jobs).
 */
import { ThreadId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import { WORKER_LINEAGE_HEADER_PREFIX } from "../../constitution/lineage.ts";
import { createConstitutionStore } from "../../constitution/store.ts";
import { nukoSessionRulesFor } from "../../sessionRules.ts";

const botId = ThreadId.make("bot-chief");
const workerId = ThreadId.make("worker-of-chief");
const botPreferences = [
  "- Role: You are the chief of staff. Every other bot reports to you.",
  "- Job: Run the owner's bots and check that work comes back done.",
].join("\n");

const workerRules = (store: ReturnType<typeof createConstitutionStore>) =>
  nukoSessionRulesFor(
    workerId,
    (threadId) =>
      Effect.succeed(
        threadId === workerId
          ? {
              id: workerId,
              botConfig: null,
              lineage: {
                rootThreadId: botId,
                parentThreadId: botId,
                relationshipToParent: "subagent" as const,
              },
              forkedFrom: null,
            }
          : null,
      ),
    { constitution: store },
  );

// Regression for #687: https://github.com/nuko-nova-dynamics/nuko/pull/687
it.effect("#687 a worker inherits shared owner rules but not its Bot's role and jobs", () =>
  Effect.gen(function* () {
    const store = createConstitutionStore({ readPreferences: () => botPreferences });
    yield* store.commitInstructionCardApproval({
      botThreadId: ThreadId.make("bot-admin"),
      baseText: "",
      proposedText: "- Give every time in Eastern time.\n",
      forAllBots: true,
    });
    yield* store.issueChildBundle({
      childThreadId: workerId,
      parentThreadId: botId,
      parentIsBot: true,
      parentName: "Chief",
    });

    const rules = (yield* workerRules(store)) ?? "";
    expect(rules).toContain(`${WORKER_LINEAGE_HEADER_PREFIX} · hop 1 · origin Chief]`);
    expect(rules).toContain("- Give every time in Eastern time.");
    expect(rules).not.toContain("Role:");
    expect(rules).not.toContain("Job:");

    // A preference line sent by a peer that still puts them in the bundle is dropped too.
    const peerWorker = ThreadId.make("worker-from-old-peer");
    const peer = yield* store.issueChildBundle({
      childThreadId: peerWorker,
      parentIsBot: false,
      incomingPeerIssuedAtMs: 1_000,
      incomingPeerBundle: {
        version: 1,
        rootBotThreadId: ThreadId.make("remote-chief"),
        rootBotName: "Remote",
        parentThreadId: ThreadId.make("remote-chief"),
        hop: 1,
        rules: [
          { id: "r-role", scope: "bot", origin: "owner", text: "Role: You are the chief." },
          { id: "r-shared", scope: "shared", origin: "owner", text: "Keep PR diffs minimal." },
        ],
        tombstones: [],
      },
    });
    expect(peer?.payload.rules.map((rule) => rule.text).toSorted()).toEqual([
      "Give every time in Eastern time.",
      "Keep PR diffs minimal.",
    ]);
  }),
);

// Regression for #687: https://github.com/nuko-nova-dynamics/nuko/pull/687
it.effect("#687 a merge hold still reaches a worker whose bundle has no rules", () =>
  Effect.gen(function* () {
    const store = createConstitutionStore({ readPreferences: () => botPreferences });
    const issued = yield* store.issueChildBundle({
      childThreadId: workerId,
      parentThreadId: botId,
      parentIsBot: true,
      parentName: "Chief",
    });
    expect(issued?.payload.rules).toEqual([]);
    expect(yield* workerRules(store)).toBeUndefined();

    const held = yield* store.reconcileLocalTaskGrant(workerId, botId, {
      grantedBy: "owner",
      originBotThreadId: botId,
      originRunId: "run-hold",
      grantedAtMs: 1_000,
      mergeWithheld: true,
      allowedBaseBranches: [],
    });
    expect(held?.payload.taskGrant?.mergeWithheld).toBe(true);
    expect(store.getVerifiedThreadBundle(workerId)?.payload.taskGrant?.mergeWithheld).toBe(true);
  }),
);
