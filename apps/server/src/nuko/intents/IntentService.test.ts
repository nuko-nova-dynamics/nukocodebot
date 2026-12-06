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

const botThread = {
  id: botId,
  lineage: { parentThreadId: null },
  botConfig: { enabled: true, muteChildren: false },
} as never;

const makeMsg = (
  id: string,
  text: string,
  overrides: { createdBy?: "user" | "system"; creationSource?: "web" | "server" } = {},
) => ({
  id: id as never,
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: overrides.createdBy ?? ("user" as const),
  creationSource: overrides.creationSource ?? ("web" as const),
  scheduledTaskId: undefined,
  senderThreadId: undefined,
  linkedSender: undefined,
});

it.effect(
  "matches whole-word, CJK, combining-mark, and Thai triggers while enforcing cooldown, maxFires, and expiry",
  () =>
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
        yield* intents.add({
          botThreadId: botId,
          triggers: ["数据库"],
          actionNote: "Backup before touching production schema.",
          setBy: "julio",
          maxFires: 1,
        });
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

        assert.isNull(yield* intents.matchForTurn(botId, "Who is the author of this PR?"));
        assert.isNull(yield* intents.matchForTurn(botId, "वह कलाकार है"));
        assert.include(
          (yield* intents.matchForTurn(botId, "我们需要更新数据库配置"))!,
          "Backup before touching production schema.",
        );
        const hindiArt = (yield* intents.matchForTurn(botId, "यह कला है"))!;
        assert.include(hindiArt, "Hindi art reminder.");
        assert.notInclude(hindiArt, "Hindi tomorrow reminder.");
        assert.include((yield* intents.matchForTurn(botId, "ชอบดื่มน้ำร้อน"))!, "Thai water reminder.");

        assert.include(
          (yield* intents.matchForTurn(botId, "Refactor the auth middleware."))!,
          "trigger 1/2",
        );
        assert.isNull(yield* intents.matchForTurn(botId, "More auth work please."));

        yield* TestClock.adjust("5 minutes");
        assert.include(
          (yield* intents.matchForTurn(botId, "Updating the billing flow next."))!,
          "trigger 2/2",
        );
        assert.strictEqual(
          (yield* intents.list(botId, true)).find((row) => row.intentId === intentId)?.state,
          "fired",
        );

        const { intentId: expiringId } = yield* intents.add({
          botThreadId: botId,
          triggers: ["redis"],
          actionNote: "Verify eviction policy.",
          setBy: "bot",
          ttlDays: 1,
        });
        yield* TestClock.adjust("2 days");
        assert.isNull(yield* intents.matchForTurn(botId, "Let's tune redis."));
        assert.strictEqual(
          (yield* intents.list(botId, true)).find((row) => row.intentId === expiringId)?.state,
          "expired",
        );
      }),
    ),
);

it.effect(
  "protects Julio-set intents from non-Julio cancel, rejects secrets, and enforces 20-intent and 1,200-char caps",
  () =>
    run(
      Effect.gen(function* () {
        const intents = yield* IntentService.IntentService;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              intents.add({
                botThreadId: botId,
                triggers: ["deploy"],
                actionNote: "Use token ghp_1234567890abcdef1234567890abcdef1234",
                setBy: "bot",
              }),
            ),
          ),
        );

        const { intentId: julioId } = yield* intents.add({
          botThreadId: botId,
          triggers: ["stripe"],
          actionNote: "Confirm webhook idempotency keys.",
          setBy: "julio",
        });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(intents.cancel(botId, julioId, false))));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(intents.complete(botId, julioId, false))));
        yield* intents.cancel(botId, julioId, true);

        const { intentId: botIntentId } = yield* intents.add({
          botThreadId: botId,
          triggers: ["ci"],
          actionNote: "Mention slow flaky job.",
          setBy: "bot",
        });
        yield* intents.complete(botId, botIntentId, false);
        assert.lengthOf(yield* intents.list(botId, false), 0);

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
        const block = (yield* intents.matchForTurn(botId, "Time to plan the migration."))!;
        assert.isAtMost(block.length, 1_200);
        const remaining = yield* intents.list(botId, false);
        assert.isAtLeast(remaining.length, 1);
        assert.isTrue(remaining.every((r) => r.fireCount === 0));

        const needed = 20 - remaining.length;
        for (let i = 0; i < needed; i += 1) {
          yield* intents.add({
            botThreadId: botId,
            triggers: [`topic-${i}`],
            actionNote: `Remember item ${i}`,
            setBy: "bot",
          });
        }
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              intents.add({
                botThreadId: botId,
                triggers: ["topic-over"],
                actionNote: "Over the cap",
                setBy: "bot",
              }),
            ),
          ),
        );
      }),
    ),
);

it.effect(
  "surfaces standing intents only on Julio turns and restores one-fire intents on rejected or dropped starts",
  () =>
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

        const wake = makeMsg("msg-wake", "Watch update about cutover.", {
          createdBy: "system",
          creationSource: "server",
        });
        assert.notInclude(
          yield* nukoTurnPrompt(botThread, false, wake, [], wake.text, undefined, sql),
          "Standing intents triggered",
        );

        const msg = makeMsg("msg-cutover", "Let's start the cutover.");
        const failedStart = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          msg,
          [],
          msg.text,
          undefined,
          sql,
        );
        assert.include(failedStart.text, "Verify DNS TTL before cutover.");
        assert.strictEqual((yield* intents.list(botId, false))[0]?.fireCount, 0);

        const acceptedStart = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          msg,
          [],
          msg.text,
          undefined,
          sql,
        );
        yield* acceptedStart.onTurnAccepted;
        assert.lengthOf(yield* intents.list(botId, false), 0);

        yield* acceptedStart.onTurnDropped;
        assert.strictEqual((yield* intents.list(botId, false))[0]?.fireCount, 0);

        const finalStart = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          msg,
          [],
          msg.text,
          undefined,
          sql,
        );
        yield* finalStart.onTurnAccepted;
        assert.lengthOf(yield* intents.list(botId, false), 0);
      }),
    ),
);

it.effect("appends nothing to a skill command, whose whole text is its arguments", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const intents = yield* IntentService.IntentService;
      yield* intents.add({
        botThreadId: botId,
        triggers: ["postgres"],
        actionNote: "Check vacuum stats before resizing.",
        setBy: "julio",
      });
      const prepare = (text: string, driver?: string) =>
        nukoPrepareTurnPrompt(
          botThread,
          false,
          makeMsg(`msg-${text}`, text),
          [],
          text,
          "[Skills Nuko carries: unslop.]",
          sql,
          driver,
        ).pipe(Effect.map((prepared) => prepared.text));

      const command = "/unslop Can we upgrade postgres this week?";
      assert.strictEqual(yield* prepare(command), command);
      // Claude makes the last `$name` naming one of its skills the command, with the rest as its
      // arguments. Its skills can change before the server sees them and keep their casing, so
      // every `$name` counts.
      for (const text of [
        "Can we upgrade postgres this week? $new-project-skill",
        "Can we upgrade postgres this week? $DEPLOY",
      ]) {
        assert.strictEqual(yield* prepare(text, "claudeAgent"), text);
      }
      assert.include(
        yield* prepare("Can we upgrade postgres this week?", "claudeAgent"),
        "Check vacuum stats before resizing.",
      );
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
        const prepareSteer = (msg: ReturnType<typeof makeMsg>) =>
          nukoPrepareSteerPrompt(
            { findThread: () => Effect.succeed(botThread) },
            botId,
            msg,
            msg.text,
            sql,
          );
        const offerSteer = (msg: ReturnType<typeof makeMsg>) =>
          Effect.gen(function* () {
            const prepared = yield* prepareSteer(msg);
            yield* nukoBeginDeferredSteerCommit(
              botId,
              msg.id,
              prepared.onSteerAccepted,
              prepared.onSteerCancelled,
            );
            yield* nukoFinishDeferredSteerOffer(botId, msg.id);
            return prepared;
          });

        yield* intents.add({
          botThreadId: botId,
          triggers: ["cutover"],
          actionNote: "Confirm rollback plan during cutover.",
          setBy: "julio",
          maxFires: 1,
        });
        const msg1 = makeMsg("msg-steer-1", "Check the cutover status.");
        assert.isTrue((yield* offerSteer(msg1)).hasStandingIntents);
        // Concurrent steer sees reservation and does not duplicate.
        assert.isFalse(
          (yield* prepareSteer(makeMsg("msg-steer-1b", msg1.text))).hasStandingIntents,
        );
        // Unconfirmed cleanup releases reservation without burning fire.
        yield* nukoSettleSteerCommit(botId, msg1.id, "completed", true);
        yield* nukoDropPendingSteerCommit(botId, msg1.id);
        const followUp = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          msg1,
          [],
          msg1.text,
          undefined,
          sql,
        );
        assert.isTrue(followUp.hasStandingIntents);
        // Stale completion after requeue is a no-op.
        yield* nukoSettleSteerCommit(botId, msg1.id, "completed");
        assert.lengthOf(yield* intents.list(botId, false), 1);
        yield* followUp.onTurnAccepted;
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // Re-offering same messageId releases prior reservation so the second offer gets the intent.
        yield* intents.add({
          botThreadId: botId,
          triggers: ["resteer"],
          actionNote: "Check resteer invariants.",
          setBy: "julio",
          maxFires: 1,
        });
        const msg2 = makeMsg("msg-resteer", "Time to resteer.");
        assert.isTrue((yield* offerSteer(msg2)).hasStandingIntents);
        assert.isTrue((yield* offerSteer(msg2)).hasStandingIntents);
        yield* nukoSettleSteerCommit(botId, msg2.id, "completed");
        assert.lengthOf(yield* intents.list(botId, false), 0);

        // Cooldown starts at acknowledgement time, not preparation time.
        yield* intents.add({
          botThreadId: botId,
          triggers: ["cooldowncheck"],
          actionNote: "Respect ack-time cooldown.",
          setBy: "julio",
          maxFires: 2,
          cooldownSeconds: 60,
        });
        const prep1 = yield* prepareSteer(makeMsg("msg-cd-1", "Run cooldowncheck."));
        yield* TestClock.adjust("61 seconds");
        yield* prep1.onSteerAccepted;
        assert.isFalse(
          (yield* prepareSteer(makeMsg("msg-cd-2", "Run cooldowncheck."))).hasStandingIntents,
        );
        yield* TestClock.adjust("61 seconds");
        assert.isTrue(
          (yield* prepareSteer(makeMsg("msg-cd-3", "Run cooldowncheck."))).hasStandingIntents,
        );
      }),
    ),
);
