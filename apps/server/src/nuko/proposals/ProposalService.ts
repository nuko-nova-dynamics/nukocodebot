import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParkedFiber } from "../../serverActivation.ts";
import { nukoClip } from "../botChat/clip.ts";
import { holdsSecret } from "../memory/secrets.ts";
import { NukoRestartPause } from "../restartPause.ts";
import { deliverNukoBotWake } from "../wakeDelivery.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";
import {
  type BotProposalRecord,
  decideBotProposal,
  ensureProposalsTable,
  findBotProposal,
  finishProposalWake,
  insertProposalIfAllowed,
  listBotProposals,
  listBotProposalsPage,
  listPendingProposalsWaiting,
  listProposalsPendingWake,
  MAX_PENDING_PROPOSALS_PER_BOT,
  withdrawPendingBotProposal,
} from "./store.ts";

export class ProposalError extends Schema.TaggedError<ProposalError>()("NukoProposalError", {
  message: Schema.String,
}) {}

export interface CreateProposalInput {
  readonly botThreadId: ThreadId;
  readonly dedupKey: string;
  readonly title: string;
  readonly rationale: string;
  readonly proposedAction: string;
}

/**
 * Proactive Bot proposals that wait on the owner. Matches `NukoBotChat`'s invariant: only the owner's
 * clients decide proposals (`accept` / `dismiss`); the Bot MCP tool can only `propose`, `list`,
 * and `withdraw` pending rows without forging the owner's consent or permanently suppressing a key.
 */
export class ProposalService extends Context.Service<
  ProposalService,
  {
    readonly propose: (input: CreateProposalInput) => Effect.Effect<
      {
        readonly proposals: ReadonlyArray<BotProposalRecord>;
        readonly proposalId: string;
      },
      ProposalError
    >;
    readonly list: (
      botThreadId: ThreadId,
      includeDecided?: boolean,
    ) => Effect.Effect<ReadonlyArray<BotProposalRecord>, ProposalError>;
    readonly get: (
      botThreadId: ThreadId,
      proposalId: string,
    ) => Effect.Effect<BotProposalRecord | null, ProposalError>;
    readonly subscribe: (
      botThreadId: ThreadId,
      includeDecided?: boolean,
    ) => Stream.Stream<
      {
        readonly proposals: ReadonlyArray<BotProposalRecord>;
        readonly truncated: boolean;
      },
      ProposalError
    >;
    /** Every Bot's pending proposals, oldest first, now and after every change. */
    readonly pendingWaiting: Stream.Stream<
      ReadonlyArray<{
        readonly botThreadId: string;
        readonly proposalId: string;
        readonly createdAt: string;
      }>,
      ProposalError
    >;
    readonly deliverPendingWakes: () => Effect.Effect<void>;
    readonly accept: (
      botThreadId: ThreadId,
      proposalId: string,
    ) => Effect.Effect<
      {
        readonly proposals: ReadonlyArray<BotProposalRecord>;
        readonly proposalId: string;
      },
      ProposalError
    >;
    readonly dismiss: (
      botThreadId: ThreadId,
      proposalId: string,
    ) => Effect.Effect<
      {
        readonly proposals: ReadonlyArray<BotProposalRecord>;
        readonly proposalId: string;
      },
      ProposalError
    >;
    readonly withdraw: (
      botThreadId: ThreadId,
      proposalId: string,
    ) => Effect.Effect<
      {
        readonly proposals: ReadonlyArray<BotProposalRecord>;
        readonly proposalId: string;
      },
      ProposalError
    >;
  }
>()("t3/nuko/proposals/ProposalService") {}

// Validated strictly as ASCII before lowercasing so Unicode case-folding (e.g. U+212A `K` -> `k`) cannot collide.
const ASCII_DEDUP_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{2,79}$/u;
// Owner-only Bot tools require a turn started by the owner's own message, not an autonomous wake turn.
const OWNER_ONLY_TOOL_PATTERN =
  /\b(?:t3_bot_create|t3_bot_projects_update|t3_bot_tools_update|t3_bot_notifications_update)\b/iu;

const PROPOSAL_WAKE_POLL_INTERVAL = "15 seconds" as const;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const restartPaused = yield* Effect.serviceOption(NukoRestartPause);
  yield* ensureProposalsTable(sql);
  const wakeLock = yield* Semaphore.make(1);
  const changed = yield* PubSub.unbounded<ThreadId>();
  const notify = (botThreadId: ThreadId) =>
    PubSub.publish(changed, botThreadId).pipe(Effect.asVoid);

  const fail = (message: string) => new ProposalError({ message });
  const storageFail = () => fail("Proposals could not be read or saved.");

  const list: ProposalService["Service"]["list"] = Effect.fn("ProposalService.list")(function* (
    botThreadId: ThreadId,
    includeDecided = false,
  ) {
    return yield* listBotProposals(sql, botThreadId, includeDecided).pipe(
      Effect.mapError(storageFail),
    );
  });

  const get: ProposalService["Service"]["get"] = Effect.fn("ProposalService.get")(function* (
    botThreadId: ThreadId,
    proposalId: string,
  ) {
    if (proposalId.trim() === "") return null;
    return yield* findBotProposal(sql, botThreadId, proposalId).pipe(Effect.mapError(storageFail));
  });

  const deliverWakeForProposal = Effect.fn("ProposalService.deliverWakeForProposal")(function* (
    row: BotProposalRecord,
  ) {
    if (Option.isNone(projections) || Option.isNone(threads)) return;
    const outcome = yield* deliverNukoBotWake({
      projections: projections.value,
      threads: threads.value,
      botThreadId: row.botThreadId,
      wakeId: `nuko:proposal:accepted:${row.proposalId}`,
      summary: `${ownerWords().Name} accepted proposal: ${row.title}`,
      outcome: "completed",
      checkExistingFirst: true,
      text: [
        `Proposal accepted. ${ownerWords().Name} clicked Accept on your proposal "${row.title}" (${row.proposalId}, key ${row.dedupKey}).`,
        `Proposed action: ${row.proposedAction}`,
        renderOwnerText(
          "Carry out this proposed action now and report back to {{owner}} if needed. Note: this wake does not grant owner-only privileges (creating Bots or changing Bot projects/tools/notifications); if any step requires {{owner's}} own message, ask {{them}} directly in chat instead.",
        ),
      ].join("\n"),
    });
    if (outcome === "sent" || outcome === "dropped") {
      yield* finishProposalWake(sql, row.proposalId, outcome).pipe(Effect.ignore);
    }
  });

  const deliverPendingWakes: ProposalService["Service"]["deliverPendingWakes"] = Effect.fn(
    "ProposalService.deliverPendingWakes",
  )(
    function* () {
      if (Option.isNone(projections) || Option.isNone(threads)) return;
      if (Option.isSome(restartPaused) && (yield* restartPaused.value)) return;
      const pending = yield* listProposalsPendingWake(sql);
      for (const row of pending) {
        yield* deliverWakeForProposal(row);
      }
    },
    (effect) =>
      wakeLock
        .withPermits(1)(effect)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Nuko proposal wakes could not deliver", { cause }),
          ),
        ),
  );

  const subscribe: ProposalService["Service"]["subscribe"] = (
    botThreadId: ThreadId,
    includeDecided = false,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before the first read so a change in between is never missed.
        const subscription = yield* PubSub.subscribe(changed);
        return Stream.concat(
          Stream.make(botThreadId),
          Stream.fromSubscription(subscription).pipe(Stream.filter((id) => id === botThreadId)),
        ).pipe(
          Stream.mapEffect(() =>
            listBotProposalsPage(sql, botThreadId, includeDecided).pipe(
              Effect.mapError(storageFail),
            ),
          ),
        );
      }),
    );

  const pendingWaiting: ProposalService["Service"]["pendingWaiting"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before the first read so a change in between is never missed.
      const subscription = yield* PubSub.subscribe(changed);
      return Stream.concat(Stream.make(null), Stream.fromSubscription(subscription)).pipe(
        Stream.mapEffect(() =>
          listPendingProposalsWaiting(sql).pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                botThreadId: row.bot_thread_id,
                proposalId: row.proposal_id,
                createdAt: row.created_at,
              })),
            ),
            Effect.mapError(storageFail),
          ),
        ),
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      );
    }),
  );

  const propose: ProposalService["Service"]["propose"] = Effect.fn("ProposalService.propose")(
    function* (input) {
      const trimmedKey = input.dedupKey.trim();
      if (!ASCII_DEDUP_KEY_PATTERN.test(trimmedKey)) {
        return yield* fail(
          "dedupKey must be 3-80 ASCII slug characters (A-Z, a-z, 0-9, ., _, :, /, -) starting with a letter or digit.",
        );
      }
      const dedupKey = trimmedKey.toLowerCase();
      const title = input.title.trim();
      const rationale = input.rationale.trim();
      const proposedAction = input.proposedAction.trim();
      if (title === "" || rationale === "" || proposedAction === "") {
        return yield* fail("title, rationale, and proposedAction must not be empty.");
      }
      if (
        holdsSecret(input.dedupKey) ||
        holdsSecret(title) ||
        holdsSecret(rationale) ||
        holdsSecret(proposedAction)
      ) {
        return yield* fail("Proposals must not contain secrets or credentials.");
      }
      if (OWNER_ONLY_TOOL_PATTERN.test(title) || OWNER_ONLY_TOOL_PATTERN.test(proposedAction)) {
        return yield* fail(
          renderOwnerText(
            "Owner-only Bot changes (creating Bots or changing Bot projects, tools, or notifications) require {{owner's}} own message and cannot be queued as proactive proposals. Ask {{owner}} directly in chat.",
          ),
        );
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      const proposalId = `prop_${uuid.slice(0, 8)}`;

      const content = {
        title: nukoClip(title, 160),
        rationale: nukoClip(rationale, 500),
        proposedAction: nukoClip(proposedAction, 400),
      };
      // A historical clipped value always ends with an ellipsis. A stored replacement
      // character cannot distinguish the original invalid UTF-16 from the literal character.
      const canMatchFullContent =
        content.title === title &&
        content.rationale === rationale &&
        content.proposedAction === proposedAction &&
        [title, rationale, proposedAction].every(
          (part) => part.isWellFormed() && !part.endsWith("…") && !/[\u0000\uFFFD]/u.test(part),
        );
      const outcome = yield* Effect.uninterruptible(
        insertProposalIfAllowed(sql, {
          proposalId,
          botThreadId: input.botThreadId,
          dedupKey,
          ...content,
          canMatchFullContent,
          createdAt: nowIso,
        }).pipe(
          Effect.mapError(storageFail),
          Effect.tap((result) =>
            result._tag === "inserted" || result._tag === "already_pending"
              ? notify(input.botThreadId)
              : Effect.void,
          ),
        ),
      );

      if (outcome._tag === "already_pending") {
        // Idempotent retry so a dropped tool result can re-emit the proposal card cleanly.
        const proposals = yield* list(input.botThreadId);
        return { proposals, proposalId: outcome.proposalId };
      }
      if (outcome._tag === "dismissed") {
        return yield* fail(
          `${ownerWords().Name} permanently dismissed proposal '${dedupKey}'. Do not re-propose it.`,
        );
      }
      if (outcome._tag === "same_dismissed_proposal") {
        return yield* fail(
          renderOwnerText(
            "{{Owner}} already dismissed this exact proposal. No new proposal was queued.",
          ),
        );
      }
      if (outcome._tag === "duplicate") {
        return yield* fail(
          `A ${outcome.state} proposal with dedupKey '${dedupKey}' already exists.`,
        );
      }
      if (outcome._tag === "cap_reached") {
        return yield* fail(
          `At most ${MAX_PENDING_PROPOSALS_PER_BOT} pending proposals per Bot. Wait for ${ownerWords().name} to accept or dismiss existing ones first.`,
        );
      }
      const proposals = yield* list(input.botThreadId);
      return { proposals, proposalId };
    },
  );

  const decide = Effect.fn("ProposalService.decide")(function* (
    botThreadId: ThreadId,
    proposalId: string,
    decision: "accepted" | "dismissed",
  ) {
    if (proposalId.trim() === "") {
      return yield* fail(`${decision === "accepted" ? "accept" : "dismiss"} requires proposalId.`);
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated = yield* Effect.uninterruptible(
      decideBotProposal(sql, botThreadId, proposalId, decision, nowIso).pipe(
        Effect.mapError(storageFail),
        Effect.tap((row) => (row !== null ? notify(botThreadId) : Effect.void)),
      ),
    );
    if (updated === null) return yield* fail(`No pending proposal ${proposalId} found.`);
    if (decision === "accepted") {
      yield* wakeLock.withPermits(1)(deliverWakeForProposal(updated)).pipe(Effect.ignore);
    }
    const proposals = yield* list(botThreadId);
    return { proposals, proposalId };
  });

  const accept: ProposalService["Service"]["accept"] = (botThreadId, proposalId) =>
    decide(botThreadId, proposalId, "accepted");

  const dismiss: ProposalService["Service"]["dismiss"] = (botThreadId, proposalId) =>
    decide(botThreadId, proposalId, "dismissed");

  const withdraw: ProposalService["Service"]["withdraw"] = Effect.fn("ProposalService.withdraw")(
    function* (botThreadId: ThreadId, proposalId: string) {
      if (proposalId.trim() === "") return yield* fail("withdraw requires proposalId.");
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const removed = yield* Effect.uninterruptible(
        withdrawPendingBotProposal(sql, botThreadId, proposalId, nowIso).pipe(
          Effect.mapError(storageFail),
          Effect.tap((ok) => (ok ? notify(botThreadId) : Effect.void)),
        ),
      );
      if (!removed) return yield* fail(`No pending proposal ${proposalId} found.`);
      const proposals = yield* list(botThreadId);
      return { proposals, proposalId };
    },
  );

  return ProposalService.of({
    propose,
    list,
    get,
    subscribe,
    pendingWaiting,
    deliverPendingWakes,
    accept,
    dismiss,
    withdraw,
  });
});

export const layer = Layer.effect(ProposalService, make);

export const daemon = Layer.effectDiscard(
  ProposalService.pipe(
    Effect.flatMap((service) =>
      forkParkedFiber(
        service
          .deliverPendingWakes()
          .pipe(Effect.repeat(Schedule.spaced(PROPOSAL_WAKE_POLL_INTERVAL))),
      ),
    ),
  ),
);
