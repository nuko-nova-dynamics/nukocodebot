import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  nukoBeginDeferredSteerCommit,
  nukoDropPendingSteerCommit,
  nukoFinishDeferredSteerOffer,
  nukoPrepareSteerPrompt,
  nukoPrepareTurnPrompt,
  nukoSettleSteerCommit,
  nukoTurnPrompt,
} from "../memory/turnMemory.ts";
import * as IntentService from "./IntentService.ts";

const botId = ThreadId.make("bot-intent-test");

const run = <A, E>(body: Effect.Effect<A, E, IntentService.IntentService | SqlClient.SqlClient>) =>
  body.pipe(
    Effect.provide(IntentService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  );

it.effect("matches whole-word triggers, enforces cooldown, maxFires, and 90d expiry", () =>
  run(
    Effect.gen(function* () {
      const intents = yield* IntentService.IntentService;
      const { intentId } = yield* intents.add({
        botThreadId: botId,
        triggers: ["auth", "billing flow"],
        actionNote: "Check rate limits before touching auth endpoints.",
        setBy: "julio",
        maxFires: 2,
        cooldownSeconds: 300,
        ttlDays: 7,
      });

      // Substring ("author") must not match whole-word trigger "auth".
      assert.isNull(yield* intents.matchForTurn(botId, "Who is the author of this PR?"));

      // CJK / unspaced scripts match without requiring surrounding spaces.
      yield* intents.add({
        botThreadId: botId,
        triggers: ["数据库"],
        actionNote: "Backup before touching production schema.",
        setBy: "julio",
        maxFires: 1,
      });
      const cjkMatch = yield* intents.matchForTurn(botId, "我们需要更新数据库配置");
      assert.isNotNull(cjkMatch);
      assert.include(cjkMatch!, "Backup before touching production schema.");

      // Exact word match triggers fire 1/2.
      const first = yield* intents.matchForTurn(botId, "Let's refactor the auth middleware.");
      assert.isNotNull(first);
      assert.include(first!, "trigger 1/2");
      assert.include(first!, "Check rate limits before touching auth endpoints.");

      // Cooldown blocks immediate re-trigger.
      assert.isNull(yield* intents.matchForTurn(botId, "More auth work please."));

      // Advance past cooldown -> fire 2/2 transitions intent to `fired`.
      yield* TestClock.adjust("5 minutes");
      const second = yield* intents.matchForTurn(botId, "Updating the billing flow next.");
      assert.isNotNull(second);
      assert.include(second!, "trigger 2/2");

      // Armed list is now empty; settled list shows `fired`.
      assert.lengthOf(yield* intents.list(botId, false), 0);
      const all = yield* intents.list(botId, true);
      assert.strictEqual(all.find((row) => row.intentId === intentId)?.state, "fired");

      // Add a short-lived intent and expire it via clock advance.
      const { intentId: expiringId } = yield* intents.add({
        botThreadId: botId,
        triggers: ["redis"],
        actionNote: "Verify eviction policy.",
        setBy: "bot",
        ttlDays: 1,
      });
      yield* TestClock.adjust("2 days");
      assert.isNull(yield* intents.matchForTurn(botId, "Let's tune redis."));
      assert.lengthOf(yield* intents.list(botId, false), 0);
      const settled = yield* intents.list(botId, true);
      assert.strictEqual(settled.find((row) => row.intentId === expiringId)?.state, "expired");
    }),
  ),
);

it.effect(
  "protects Julio-set intents from non-Julio cancel, rejects secrets, and enforces cap",
  () =>
    run(
      Effect.gen(function* () {
        const intents = yield* IntentService.IntentService;

        // Rejects secret in actionNote or trigger.
        const secretExit = yield* Effect.exit(
          intents.add({
            botThreadId: botId,
            triggers: ["deploy"],
            actionNote: "Use token ghp_1234567890abcdef1234567890abcdef1234",
            setBy: "bot",
          }),
        );
        assert.isTrue(Exit.isFailure(secretExit));

        // Julio-set intent cannot be cancelled or marked done before firing on a non-Julio turn.
        const { intentId: julioId } = yield* intents.add({
          botThreadId: botId,
          triggers: ["stripe"],
          actionNote: "Confirm webhook idempotency keys.",
          setBy: "julio",
        });
        const deniedCancel = yield* Effect.exit(intents.cancel(botId, julioId, false));
        assert.isTrue(Exit.isFailure(deniedCancel));
        const deniedDone = yield* Effect.exit(intents.complete(botId, julioId, false));
        assert.isTrue(Exit.isFailure(deniedDone));
        yield* intents.cancel(botId, julioId, true);
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // Bot-set intent can be cancelled on any turn, and completed via done.
        const { intentId: botIntentId } = yield* intents.add({
          botThreadId: botId,
          triggers: ["ci"],
          actionNote: "Mention slow flaky job.",
          setBy: "bot",
        });
        yield* intents.complete(botId, botIntentId, false);
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // Enforces 20 armed intents cap per Bot.
        for (let i = 0; i < 20; i += 1) {
          yield* intents.add({
            botThreadId: botId,
            triggers: [`topic-${i}`],
            actionNote: `Remember item ${i}`,
            setBy: "bot",
          });
        }
        const capExit = yield* Effect.exit(
          intents.add({
            botThreadId: botId,
            triggers: ["topic-20"],
            actionNote: "Over the cap",
            setBy: "bot",
          }),
        );
        assert.isTrue(Exit.isFailure(capExit));
      }),
    ),
);

it.effect("caps prompt injection to 3 intents and 1,200 chars without burning skipped fires", () =>
  run(
    Effect.gen(function* () {
      const intents = yield* IntentService.IntentService;
      const longNote = "x".repeat(310);
      for (let i = 0; i < 4; i += 1) {
        yield* intents.add({
          botThreadId: botId,
          triggers: ["migration"],
          actionNote: `Note ${i}: ${longNote}`,
          setBy: "bot",
          maxFires: 1,
        });
      }
      const block = yield* intents.matchForTurn(botId, "Time to plan the migration.");
      assert.isNotNull(block);
      assert.isAtMost(block!.length, 1_200);
      // Only intents that fit in the prompt budget had their fire recorded.
      const armedRemaining = yield* intents.list(botId, false);
      assert.isAtLeast(armedRemaining.length, 1);
      for (const remaining of armedRemaining) {
        assert.strictEqual(remaining.fireCount, 0);
      }
    }),
  ),
);

it.effect("surfaces matching standing intents in nukoTurnPrompt only on Julio turns", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const intents = yield* IntentService.IntentService;
      yield* intents.add({
        botThreadId: botId,
        triggers: ["postgres"],
        actionNote: "Check vacuum stats before resizing.",
        setBy: "julio",
        cooldownSeconds: 60,
      });

      const thread = {
        id: botId,
        lineage: { parentThreadId: null },
        botConfig: { enabled: true, muteChildren: false },
      } as never;

      // Wake message (not typed by Julio) must NOT trigger standing intents.
      const wakePrompt = yield* nukoTurnPrompt(
        thread,
        false,
        {
          id: "msg-wake" as never,
          role: "user",
          text: "Watch update about postgres.",
          runId: null,
          streaming: false,
          createdBy: "system",
          creationSource: "server",
          scheduledTaskId: undefined,
          senderThreadId: undefined,
          linkedSender: undefined,
        },
        [],
        "Watch update about postgres.",
        undefined,
        sql,
      );
      assert.notInclude(wakePrompt, "Standing intents triggered");

      // Julio message surfaces the matching standing intent.
      const julioPrompt = yield* nukoTurnPrompt(
        thread,
        false,
        {
          id: "msg-julio" as never,
          role: "user",
          text: "Can we upgrade postgres this week?",
          runId: null,
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          scheduledTaskId: undefined,
          senderThreadId: undefined,
          linkedSender: undefined,
        },
        [],
        "Can we upgrade postgres this week?",
        undefined,
        sql,
      );
      assert.include(julioPrompt, "Standing intents triggered");
      assert.include(julioPrompt, "Check vacuum stats before resizing.");
    }),
  ),
);

it.effect("does not consume a one-fire standing intent if the provider start is not accepted", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const intents = yield* IntentService.IntentService;
      yield* intents.add({
        botThreadId: botId,
        triggers: ["cutover"],
        actionNote: "Verify DNS TTL before cutover.",
        setBy: "julio",
        maxFires: 1,
      });

      const thread = {
        id: botId,
        lineage: { parentThreadId: null },
        botConfig: { enabled: true, muteChildren: false },
      } as never;
      const msg = {
        id: "msg-cutover" as never,
        role: "user" as const,
        text: "Let's start the cutover.",
        runId: null,
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        scheduledTaskId: undefined,
        senderThreadId: undefined,
        linkedSender: undefined,
      };

      const failedStart = yield* nukoPrepareTurnPrompt(
        thread,
        false,
        msg,
        [],
        msg.text,
        undefined,
        sql,
      );
      assert.include(failedStart.text, "Verify DNS TTL before cutover.");
      const stillArmed = yield* intents.list(botId, false);
      assert.lengthOf(stillArmed, 1);
      assert.strictEqual(stillArmed[0]!.fireCount, 0);

      const acceptedStart = yield* nukoPrepareTurnPrompt(
        thread,
        false,
        msg,
        [],
        msg.text,
        undefined,
        sql,
      );
      assert.include(acceptedStart.text, "Verify DNS TTL before cutover.");
      yield* acceptedStart.onTurnAccepted;
      assert.lengthOf(yield* intents.list(botId, false), 0);

      // If the provider drops the prompt after turn/start acknowledgement, onTurnDropped restores it.
      yield* acceptedStart.onTurnDropped;
      const restored = yield* intents.list(botId, false);
      assert.lengthOf(restored, 1);
      assert.strictEqual(restored[0]!.fireCount, 0);

      // Final accepted turn delivers and commits permanently.
      const finalStart = yield* nukoPrepareTurnPrompt(
        thread,
        false,
        msg,
        [],
        msg.text,
        undefined,
        sql,
      );
      assert.include(finalStart.text, "Verify DNS TTL before cutover.");
      yield* finalStart.onTurnAccepted;
      assert.lengthOf(yield* intents.list(botId, false), 0);

      // Live steering on a running Bot turn also surfaces and commits matching standing intents.
      yield* intents.add({
        botThreadId: botId,
        triggers: ["cutover"],
        actionNote: "Confirm rollback plan during cutover.",
        setBy: "julio",
        maxFires: 1,
      });
      const steered = yield* nukoPrepareSteerPrompt(
        { findThread: () => Effect.succeed(thread) },
        botId,
        { ...msg, text: "Check the cutover status." },
        "Check the cutover status.",
        sql,
      );
      assert.include(steered.text, "Confirm rollback plan during cutover.");
      assert.isTrue(steered.hasStandingIntents);
      assert.lengthOf(yield* intents.list(botId, false), 1);
      yield* steered.onSteerAccepted;
      assert.lengthOf(yield* intents.list(botId, false), 0);
    }),
  ),
);

it.effect(
  "defers Claude steer intent commits until provider acknowledgement and survives unread requeue",
  () =>
    run(
      Effect.gen(function* () {
        const intents = yield* IntentService.IntentService;
        const sql = yield* SqlClient.SqlClient;
        const thread = {
          id: botId,
          lineage: { parentThreadId: null },
          botConfig: { enabled: true, muteChildren: false },
        } as never;
        const msg = {
          id: "msg-claude-steer" as never,
          role: "user" as const,
          text: "Check the cutover status.",
          runId: null,
          streaming: false,
          createdBy: "user" as const,
          creationSource: "web" as const,
          scheduledTaskId: undefined,
          senderThreadId: undefined,
          linkedSender: undefined,
        };
        yield* intents.add({
          botThreadId: botId,
          triggers: ["cutover"],
          actionNote: "Confirm rollback plan during cutover.",
          setBy: "julio",
          maxFires: 1,
        });

        // 1. Two concurrent pending steers for a maxFires:1 intent: only the first receives the
        // reminder because the pending steer reserves the fire until ack, cancel, or requeue.
        const steered = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          msg,
          msg.text,
          sql,
        );
        assert.isTrue(steered.hasStandingIntents);
        yield* nukoBeginDeferredSteerCommit(
          botId,
          msg.id,
          steered.onSteerAccepted,
          steered.onSteerCancelled,
        );
        yield* nukoFinishDeferredSteerOffer(botId, msg.id);

        const secondSteer = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          { ...msg, id: "msg-claude-steer-concurrent" as never },
          msg.text,
          sql,
        );
        assert.isFalse(secondSteer.hasStandingIntents);
        assert.notInclude(secondSteer.text, "Confirm rollback plan during cutover.");
        assert.lengthOf(yield* intents.list(botId, false), 1);

        // Terminal cleanup (`unconfirmedCleanup: true`) releases the reservation without burning the fire.
        yield* nukoSettleSteerCommit(botId, msg.id, "completed", true);
        assert.lengthOf(yield* intents.list(botId, false), 1);

        // Requeued follow-up turn sees the released reservation and receives the intent cleanly.
        const followUp = yield* nukoPrepareTurnPrompt(
          thread,
          false,
          msg,
          [],
          msg.text,
          undefined,
          sql,
        );
        assert.isTrue(followUp.hasStandingIntents);
        assert.include(followUp.text, "Confirm rollback plan during cutover.");
        // A stale steer.updated: completed after requeue does nothing.
        yield* nukoSettleSteerCommit(botId, msg.id, "completed");
        assert.lengthOf(yield* intents.list(botId, false), 1);
        yield* followUp.onTurnAccepted;
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // 2. Offer-error with synchronous completed event must NOT commit; normal ack DOES commit.
        yield* intents.add({
          botThreadId: botId,
          triggers: ["deploy"],
          actionNote: "Verify canary metrics.",
          setBy: "julio",
          maxFires: 1,
        });
        const msg2 = { ...msg, id: "msg-claude-steer-2" as never, text: "Start the deploy now." };
        const steered2 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          msg2,
          msg2.text,
          sql,
        );
        yield* nukoBeginDeferredSteerCommit(
          botId,
          msg2.id,
          steered2.onSteerAccepted,
          steered2.onSteerCancelled,
        );
        yield* nukoSettleSteerCommit(botId, msg2.id, "completed", true);
        yield* nukoDropPendingSteerCommit(botId, msg2.id);
        assert.lengthOf(yield* intents.list(botId, false), 1);

        // Now a succeeding steer acknowledged after offer commits exactly once.
        const steered3 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          msg2,
          msg2.text,
          sql,
        );
        assert.isTrue(steered3.hasStandingIntents);
        yield* nukoBeginDeferredSteerCommit(
          botId,
          msg2.id,
          steered3.onSteerAccepted,
          steered3.onSteerCancelled,
        );
        yield* nukoFinishDeferredSteerOffer(botId, msg2.id);
        assert.lengthOf(yield* intents.list(botId, false), 1);
        yield* nukoSettleSteerCommit(botId, msg2.id, "completed");
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // 3. Re-offering the same messageId as a second steer after an earlier drop releases the
        // old reservation cleanly so the second offer gets the reminder (not an empty prompt).
        yield* intents.add({
          botThreadId: botId,
          triggers: ["resteer"],
          actionNote: "Check resteer invariants.",
          setBy: "julio",
          maxFires: 1,
        });
        const msg3 = { ...msg, id: "msg-claude-resteer" as never, text: "Time to resteer." };
        const offer1 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          msg3,
          msg3.text,
          sql,
        );
        assert.isTrue(offer1.hasStandingIntents);
        yield* nukoBeginDeferredSteerCommit(
          botId,
          msg3.id,
          offer1.onSteerAccepted,
          offer1.onSteerCancelled,
        );
        yield* nukoFinishDeferredSteerOffer(botId, msg3.id);

        const offer2 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          msg3,
          msg3.text,
          sql,
        );
        assert.isTrue(offer2.hasStandingIntents);
        assert.include(offer2.text, "Check resteer invariants.");
        yield* nukoBeginDeferredSteerCommit(
          botId,
          msg3.id,
          offer2.onSteerAccepted,
          offer2.onSteerCancelled,
        );
        yield* nukoFinishDeferredSteerOffer(botId, msg3.id);
        yield* nukoSettleSteerCommit(botId, msg3.id, "completed");
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // 4. Cooldown is measured from acknowledgement time, not preparation time.
        yield* intents.add({
          botThreadId: botId,
          triggers: ["cooldowncheck"],
          actionNote: "Respect acknowledgement-time cooldown.",
          setBy: "julio",
          maxFires: 2,
          cooldownSeconds: 60,
        });
        const msg4 = { ...msg, id: "msg-cooldown-1" as never, text: "Run cooldowncheck." };
        const prep1 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          msg4,
          msg4.text,
          sql,
        );
        assert.isTrue(prep1.hasStandingIntents);
        yield* TestClock.adjust("61 seconds");
        yield* prep1.onSteerAccepted;
        // Immediately after acknowledgement, the 60s cooldown must suppress another fire.
        const prep2 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          { ...msg4, id: "msg-cooldown-2" as never },
          msg4.text,
          sql,
        );
        assert.isFalse(prep2.hasStandingIntents);
        yield* TestClock.adjust("61 seconds");
        const prep3 = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(thread) },
          botId,
          { ...msg4, id: "msg-cooldown-3" as never },
          msg4.text,
          sql,
        );
        assert.isTrue(prep3.hasStandingIntents);
        yield* prep3.onSteerAccepted;
      }),
    ),
);

it.effect(
  "enforces whole-word boundaries on spaced scripts with combining marks while matching unspaced scripts",
  () =>
    run(
      Effect.gen(function* () {
        const intents = yield* IntentService.IntentService;
        yield* intents.add({
          botThreadId: botId,
          triggers: ["कला"],
          actionNote: "Hindi art reminder.",
          setBy: "julio",
          maxFires: 5,
        });
        yield* intents.add({
          botThreadId: botId,
          triggers: ["कल"],
          actionNote: "Hindi tomorrow reminder.",
          setBy: "julio",
          maxFires: 5,
        });
        yield* intents.add({
          botThreadId: botId,
          triggers: ["น้ำ"],
          actionNote: "Thai water reminder.",
          setBy: "julio",
          maxFires: 5,
        });
        // `कला` must not match inside `कलाकार`, and `कल` must not match `कला`.
        assert.isNull(yield* intents.matchForTurn(botId, "वह कलाकार है"));
        const hindiArt = yield* intents.matchForTurn(botId, "यह कला है");
        assert.isNotNull(hindiArt);
        assert.include(hindiArt!, "Hindi art reminder.");
        assert.notInclude(hindiArt!, "Hindi tomorrow reminder.");
        // Thai trigger with tone/vowel marks still matches inside unspaced Thai text.
        const thai = yield* intents.matchForTurn(botId, "ชอบดื่มน้ำร้อน");
        assert.isNotNull(thai);
        assert.include(thai!, "Thai water reminder.");
      }),
    ),
);
