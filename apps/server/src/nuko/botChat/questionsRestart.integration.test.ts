import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { CommandId, MessageId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  answerPrompt,
  cardBotId,
  type CardProvider,
  type CardServer,
  makeCardProvider,
  withCardServer,
} from "./questions.testkit.ts";

const question = "Try it once layer 1 lands?";

/**
 * A Bot's chat across a crash. `first` runs in one server process; the database as it was when
 * `first` ended is what the next process opens, and `after` runs there after startup recovery.
 * The provider outlives both.
 */
const acrossRestart = <A>(
  first: (server: CardServer, provider: CardProvider) => Effect.Effect<A>,
  after: (server: CardServer, provider: CardProvider, carried: A) => Effect.Effect<void>,
  options: { readonly continues?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-question-cards-" });
    const provider = makeCardProvider();
    const world = {
      dbPath: path.join(dir, "state.sqlite"),
      workspace: yield* checkpointWorkspace("nuko-question-cards"),
      provider,
      ...options,
    };
    const crashed = path.join(dir, "crashed.sqlite");
    const carried = yield* withCardServer(
      { ...world, restarted: false, crashInto: crashed },
      (server) => first(server, provider),
    );
    provider.opens = true;
    provider.accepts = true;
    yield* withCardServer({ ...world, dbPath: crashed, restarted: true }, (server) =>
      after(server, provider, carried),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

/** A Bot's chat in one server process. */
const oneServer = (body: (server: CardServer, provider: CardProvider) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-question-cards-" });
    const provider = makeCardProvider();
    yield* withCardServer(
      {
        dbPath: path.join(dir, "state.sqlite"),
        workspace: yield* checkpointWorkspace("nuko-question-cards"),
        provider,
        restarted: false,
      },
      (server) => body(server, provider),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const answersReceived = (provider: CardProvider, prompt: string) =>
  // A Bot's first turn also carries its rules after the message.
  provider.received.filter((text) => text === prompt || text.startsWith(`${prompt}\n\n`)).length;

it.live("asked: an open card is still open and answerable after a restart", () =>
  acrossRestart(
    (server) => server.ask(question),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* server.card(questionId)).status, "open");
        assert.strictEqual(yield* server.needsYou, 1);
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.answer(questionId, { option: 1 }).pipe(Effect.asVoid),
        );
        // Delivered once the Bot's turn with the answer ends.
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 1 })), 1);
        assert.strictEqual(yield* server.needsYou, 0);
      }),
  ),
);

// Codex round 4, finding 1: nothing retried a tap saved before its send, and a later tap replaced it.
it.live("answer recorded, not sent: startup sends it, and a later tap cannot replace it", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* server.answerThenStopBeforeSend(questionId, { option: 0 });
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        assert.deepStrictEqual((yield* server.card(questionId)).answer, { option: 0 });
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.look,
        );
        assert.isFalse(yield* server.answer(questionId, { option: 1 }));
        // Delivered once the Bot's turn with the answer ends.
        yield* server.finishTurn;
        yield* server.look;
        const card = yield* server.card(questionId);
        assert.deepStrictEqual(card.answer, { option: 0 });
        assert.strictEqual(card.delivery, "delivered");
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 0 })), 1);
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 1 })), 0);
      }),
  ),
);

// Codex round 4, finding 1: the card showed open after the Bot got the answer.
it.live("answer sent, nothing written after: the card is answered, and the Bot gets it once", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.answerThenStopAfterSend(questionId, { option: 0 }),
        );
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* server.card(questionId)).status, "answered");
        yield* server.look;
        yield* server.look;
        const card = yield* server.card(questionId);
        assert.deepStrictEqual(card.answer, { option: 0 });
        assert.strictEqual(card.delivery, "delivered");
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 0 })), 1);
        assert.strictEqual(yield* server.needsYou, 0);
      }),
  ),
);

// Codex round 4, finding 2: recovery held the answer's turn, it never started, and the card hid it.
it.live("answer queued behind a busy Bot: after the restart it starts by itself", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        yield* server.startTurn("Look into the backlog.");
        const questionId = yield* server.ask(question);
        assert.isTrue(yield* server.answer(questionId, { text: "Yes, on Friday." }));
        // Recorded and waiting behind the running turn.
        assert.strictEqual((yield* server.card(questionId)).delivery, "sent");
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        const prompt = answerPrompt(question, { text: "Yes, on Friday." });
        assert.strictEqual(answersReceived(provider, prompt), 0);
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.look,
        );
        // Delivered once the Bot's turn with the answer ends.
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, prompt), 1);
      }),
  ),
);

it.live("answer queued behind a turn the restart continues: it runs after the continuation", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        yield* server.startTurn("Look into the backlog.");
        const questionId = yield* server.ask(question);
        yield* server.answer(questionId, { option: 0 });
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        const prompt = answerPrompt(question, { option: 0 });
        const before = provider.received.length;
        const beforeLook = yield* server.mark;
        // The continuation is still to come: the answer waits for it instead of starting first.
        yield* server.look;
        assert.strictEqual(answersReceived(provider, prompt), 0);
        assert.strictEqual((yield* server.card(questionId)).delivery, "sent");
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          Effect.void,
          beforeLook,
        );
        assert.strictEqual(provider.received.length, before + 1);
        assert.strictEqual(answersReceived(provider, prompt), 0);
        // The continued turn ends, and the answer is next.
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.finishTurn,
        );
        // Delivered once the Bot's turn with the answer ends.
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, prompt), 1);
      }),
    { continues: true },
  ),
);

// Codex round 1 on the rework: starting the answer released Julio's other held messages too.
it.live("answer and Julio's own message held after a restart: only the answer runs", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        yield* server.startTurn("Look into the backlog.");
        const questionId = yield* server.ask(question);
        yield* server.answer(questionId, { option: 0 });
        yield* server.queueMessage("And check the CI logs.");
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.look,
        );
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 0 })), 1);
        // Julio's own message waits for him to resume the queue.
        assert.isFalse(provider.received.some((text) => text.startsWith("And check the CI logs.")));
        const held = (yield* server.projection).runs.filter((run) => run.status === "queued");
        assert.deepStrictEqual(
          held.map((run) => run.queueHeld),
          [true],
        );
      }),
  ),
);

// Codex round 1 on the rework: a saved answer sent at startup displaced the restart continuation.
it.live(
  "answer saved, not sent, while the cut turn will continue: the continuation runs first",
  () =>
    acrossRestart(
      (server) =>
        Effect.gen(function* () {
          yield* server.startTurn("Look into the backlog.");
          const questionId = yield* server.ask(question);
          yield* server.answerThenStopBeforeSend(questionId, { option: 0 });
          return questionId;
        }),
      (server, provider, questionId) =>
        Effect.gen(function* () {
          const prompt = answerPrompt(question, { option: 0 });
          const running = (event: OrchestrationV2DomainEvent) =>
            event.type === "provider-turn.updated" && event.payload.status === "running";
          const before = provider.received.length;
          // The continuation and the server's own looks run beside the test.
          const started = yield* server.mark;
          yield* server.look;
          assert.strictEqual(answersReceived(provider, prompt), 0);
          // The continuation starts first.
          yield* server.until(running, Effect.void, started);
          assert.strictEqual(provider.received.length, before + 1);
          assert.strictEqual(answersReceived(provider, prompt), 0);
          const continuation = (yield* server.projection).runs.find(
            (run) => run.restartContinuationOfRunId !== undefined,
          );
          const continued = yield* server.mark;
          yield* server.finishTurn;
          yield* server.until(
            (event) =>
              running(event) &&
              event.type === "provider-turn.updated" &&
              event.payload.runAttemptId !== continuation?.activeAttemptId,
            server.look,
            continued,
          );
          // Delivered once the Bot's turn with the answer ends.
          yield* server.finishTurn;
          yield* server.look;
          assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
          assert.strictEqual(answersReceived(provider, prompt), 1);
        }),
      { continues: true },
    ),
);

// Codex round 2 on the rework: the backup model's continuation carries Julio's authorship and
// released his held messages.
it.live("the backup model's continuation leaves Julio's held messages held", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        yield* server.startTurn("Look into the backlog.");
        yield* server.queueMessage("And check the CI logs.");
      }),
    (server, provider) =>
      Effect.gen(function* () {
        const cut = (yield* server.projection).runs.find((run) => run.status !== "queued");
        if (cut === undefined) return yield* Effect.die("the cut turn is missing");
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`nuko-backup:${cut.id}`),
              threadId: cardBotId,
              messageId: MessageId.make(`nuko-backup:${cut.id}`),
              text: "Continue.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.asVoid, Effect.orDie),
        );
        yield* server.finishTurn;
        assert.isFalse(provider.received.some((text) => text.startsWith("And check the CI logs.")));
        const held = (yield* server.projection).runs.filter((run) => run.status === "queued");
        assert.deepStrictEqual(
          held.map((run) => run.queueHeld),
          [true],
        );
      }),
  ),
);

// A Codex review found a turn completing released another card's answer that Julio's Stop held,
// because the release judged only that turn's Stop.
it.live("Send again on one card leaves another card's answer held by Stop", () =>
  oneServer((server, provider) =>
    Effect.gen(function* () {
      const held = "Deploy the staging fix tonight?";
      const first = yield* server.ask(question);
      const second = yield* server.ask(held);
      yield* answerRefused(server, provider, first);
      yield* server.startTurn("Look into the backlog.");
      yield* server.answer(second, { option: 0 });
      yield* server.stopTurn;
      // Julio sends the first card's answer again, and only that; its turn completes.
      yield* server.until(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        server.sendAgain(first),
      );
      yield* server.finishTurn;
      yield* server.look;
      assert.strictEqual((yield* server.card(first)).delivery, "delivered");
      assert.strictEqual(answersReceived(provider, answerPrompt(held, { option: 0 })), 0);
      const queued = (yield* server.projection).runs.filter((run) => run.status === "queued");
      assert.deepStrictEqual(
        queued.map((run) => run.queueHeld),
        [true],
      );
    }),
  ),
);

it.live("answer's turn starting, session never opened: after the restart it starts again", () =>
  acrossRestart(
    (server, provider) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        provider.opens = false;
        yield* server.answer(questionId, { option: 0 });
        assert.strictEqual((yield* server.card(questionId)).delivery, "sent");
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        const prompt = answerPrompt(question, { option: 0 });
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.look,
        );
        // Delivered once the Bot's turn with the answer ends.
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, prompt), 1);
      }),
  ),
);

it.live("answer handed over, never taken: after the restart it is sent again, once", () =>
  acrossRestart(
    (server, provider) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        provider.accepts = false;
        yield* server.answer(questionId, { option: 0 });
        assert.strictEqual((yield* server.card(questionId)).delivery, "sent");
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        const prompt = answerPrompt(question, { option: 0 });
        // Recovery holds the prompt the provider never took; the look starts it again.
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.look,
        );
        // Delivered once the Bot's turn with the answer ends.
        yield* server.finishTurn;
        yield* server.look;
        const card = yield* server.card(questionId);
        assert.deepStrictEqual(card.answer, { option: 0 });
        assert.strictEqual(card.delivery, "delivered");
        assert.strictEqual(answersReceived(provider, prompt), 1);
        assert.strictEqual(yield* server.needsYou, 0);
      }),
  ),
);

it.live(
  "answer cancelled before it ran: the card says so across a restart, and Send again delivers it",
  () =>
    acrossRestart(
      (server) =>
        Effect.gen(function* () {
          yield* server.startTurn("Look into the backlog.");
          const questionId = yield* server.ask(question);
          yield* server.answer(questionId, { option: 1 });
          const queued = (yield* server.projection).runs.find((run) => run.status === "queued");
          if (queued === undefined) return yield* Effect.die("the answer is not queued");
          // An agent may cancel a queued message; it cannot change its words.
          yield* server
            .dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("command:question-cards:cancel-answer"),
              threadId: cardBotId,
              runId: queued.id,
            })
            .pipe(Effect.orDie);
          yield* server.look;
          assert.strictEqual((yield* server.card(questionId)).delivery, "failed");
          assert.strictEqual(yield* server.needsYou, 1);
          return questionId;
        }),
      (server, provider, questionId) =>
        Effect.gen(function* () {
          const prompt = answerPrompt(question, { option: 1 });
          yield* server.look;
          assert.strictEqual((yield* server.card(questionId)).delivery, "failed");
          assert.strictEqual(yield* server.needsYou, 1);
          yield* server.until(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
            server.sendAgain(questionId),
          );
          // Delivered once the Bot's turn with the answer ends.
          yield* server.finishTurn;
          yield* server.look;
          const card = yield* server.card(questionId);
          assert.deepStrictEqual(card.answer, { option: 1 });
          assert.strictEqual(card.delivery, "delivered");
          assert.strictEqual(answersReceived(provider, prompt), 1);
          assert.strictEqual(yield* server.needsYou, 0);
        }),
    ),
);

it.live("answer's turn running at the restart: delivered, and not sent again", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.answer(questionId, { option: 0 }).pipe(Effect.asVoid),
        );
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        yield* server.look;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 0 })), 1);
      }),
  ),
);

it.live("delivered: a restart changes nothing", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.answer(questionId, { option: 0 }).pipe(Effect.asVoid),
        );
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 0 })), 1);
        assert.strictEqual(yield* server.needsYou, 0);
      }),
  ),
);

// Codex round 4, finding 6: a card saved before its tool result stayed open with nothing to tap.
/** How many times the provider was handed this text, as a prompt or inside one as history. */
const handedOver = (provider: CardProvider, text: string) =>
  provider.received.reduce((count, received) => count + received.split(text).length - 1, 0);

/** Julio answers while the provider is over its usage limit, so it refuses the answer's turn. */
const answerRefused = (server: CardServer, provider: CardProvider, questionId: string) =>
  Effect.gen(function* () {
    provider.refuses = true;
    yield* server.until(
      (event) => event.type === "run.updated" && event.payload.status === "failed",
      server.answer(questionId, { option: 0 }),
    );
    yield* server.look;
    assert.strictEqual((yield* server.card(questionId)).delivery, "failed");
    provider.refuses = false;
  });

// Codex rounds 6 to 8 on the rework: the next turn handed a failed answer over as missed history,
// so the Bot read it while the card offered Send again.
it.live("a failed answer is not handed to the next turn as history", () =>
  oneServer((server, provider) =>
    Effect.gen(function* () {
      const questionId = yield* server.ask(question);
      yield* answerRefused(server, provider, questionId);
      // After the reset, Julio's next message runs a turn on the same provider thread.
      yield* server.startTurn("Look into the backlog.");
      yield* server.finishTurn;
      yield* server.look;
      assert.strictEqual(handedOver(provider, answerPrompt(question, { option: 0 })), 0);
      assert.strictEqual((yield* server.card(questionId)).delivery, "failed");
    }),
  ),
);

// Codex round 8 on the rework: Send again's own turn carried the failed answer as history and
// its copy as the prompt.
it.live("Send again after a failed answer hands the Bot exactly one copy", () =>
  oneServer((server, provider) =>
    Effect.gen(function* () {
      const questionId = yield* server.ask(question);
      yield* answerRefused(server, provider, questionId);
      yield* server.until(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        server.sendAgain(questionId),
      );
      yield* server.finishTurn;
      yield* server.look;
      assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
      assert.strictEqual(handedOver(provider, answerPrompt(question, { option: 0 })), 1);
    }),
  ),
);

/** The one-tap model switch on the failed answer turn: a run continues it and carries its prompt. */
const resumeFailedTurn = (server: CardServer) =>
  Effect.gen(function* () {
    const failed = (yield* server.projection).runs.find((run) => run.status === "failed");
    if (failed === undefined) return yield* Effect.die("the failed turn is missing");
    yield* server.until(
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      server
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`resume:${failed.id}`),
          threadId: cardBotId,
          messageId: MessageId.make(`resume:${failed.id}`),
          text: "",
          attachments: [],
          modelSelection: { ...failed.modelSelection, model: "card-model-other" },
          manualContinuationOfRunId: failed.id,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.asVoid, Effect.orDie),
    );
  });

// A run continuing the cut answer turn carries the answer as its prompt. History must not hand it
// over a second time, in that turn or the next one on the same session.
it.live("an answer a continuing run carried reaches the Bot once, in its turn and the next", () =>
  oneServer((server, provider) =>
    Effect.gen(function* () {
      const prompt = answerPrompt(question, { option: 0 });
      const questionId = yield* server.ask(question);
      yield* answerRefused(server, provider, questionId);
      yield* resumeFailedTurn(server);
      assert.strictEqual(handedOver(provider, prompt), 1);
      yield* server.finishTurn;
      yield* server.look;
      assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
      yield* server.startTurn("Look into the backlog.");
      yield* server.finishTurn;
      assert.strictEqual(handedOver(provider, prompt), 1);
    }),
  ),
);

// The card followed the continuing run and said delivered, but a fresh session's summary judged
// the answer's own turn alone and left the answer out.
it.live("a fresh session's summary keeps an answer a continuing run carried", () =>
  acrossRestart(
    (server, provider) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* answerRefused(server, provider, questionId);
        yield* resumeFailedTurn(server);
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        return questionId;
      }),
    (server, provider) =>
      Effect.gen(function* () {
        provider.resumes = false;
        yield* server.startTurn("Look into the backlog.");
        yield* server.finishTurn;
        const summary = provider.received.at(-1) ?? "";
        assert.include(summary, "Context handoff");
        assert.strictEqual(summary.split(answerPrompt(question, { option: 0 })).length - 1, 1);
      }),
  ),
);

// Codex round 9 on the rework: a fresh session's summary of the thread carried the failed answer.
it.live("a fresh session's summary of the thread leaves out a failed answer", () =>
  acrossRestart(
    (server, provider) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* answerRefused(server, provider, questionId);
        return questionId;
      }),
    (server, provider, questionId) =>
      Effect.gen(function* () {
        // The saved session cannot be resumed, so Julio's next message opens a fresh one, which
        // gets a summary of the thread.
        provider.resumes = false;
        yield* server.startTurn("Look into the backlog.");
        yield* server.finishTurn;
        yield* server.look;
        const prompt = provider.received.at(-1) ?? "";
        assert.include(prompt, "Look into the backlog.");
        assert.include(prompt, "Context handoff");
        assert.strictEqual(handedOver(provider, answerPrompt(question, { option: 0 })), 0);
        assert.strictEqual((yield* server.card(questionId)).delivery, "failed");
      }),
  ),
);

it.live("asked, tool result never saved: the card draws above the composer", () =>
  acrossRestart(
    (server) =>
      Effect.gen(function* () {
        yield* server.startTurn("Look into the backlog.");
        // The Bot's turn stored the card; the server stops before the tool result is saved.
        return yield* server.ask(question);
      }),
    (server, _provider, questionId) =>
      Effect.gen(function* () {
        yield* server.look;
        const card = yield* server.card(questionId);
        assert.strictEqual(card.status, "open");
        assert.isTrue(card.drawnAboveComposer);
        assert.strictEqual(yield* server.needsYou, 1);
      }),
  ),
);

// Codex round 4, finding 5: a Needs you refresh that read before an answer wrote after it.
it.live("Needs you: a refresh that overlaps Julio's answer leaves no entry behind", () =>
  oneServer((server) =>
    Effect.gen(function* () {
      const questionId = yield* server.ask(question);
      assert.strictEqual(yield* server.needsYou, 1);
      yield* server.answerWhileNeedsYouRefreshes(questionId, { option: 0 });
      assert.strictEqual((yield* server.card(questionId)).status, "answered");
      assert.strictEqual(yield* server.needsYou, 0);
    }),
  ),
);
