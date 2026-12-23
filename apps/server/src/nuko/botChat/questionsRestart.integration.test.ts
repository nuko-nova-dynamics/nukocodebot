import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { CommandId, MessageId, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { NukoDraftMailPort } from "../behest/draftMail.ts";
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
  options: {
    readonly continues?: boolean;
    readonly between?: (dbPath: string, carried: A) => Effect.Effect<void>;
  } = {},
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
      ...(options.continues === undefined ? {} : { continues: options.continues }),
    };
    const crashed = path.join(dir, "crashed.sqlite");
    const carried = yield* withCardServer(
      { ...world, restarted: false, crashInto: crashed },
      (server) => first(server, provider),
    );
    if (options.between !== undefined) yield* options.between(crashed, carried);
    provider.opens = true;
    provider.accepts = true;
    yield* withCardServer({ ...world, dbPath: crashed, restarted: true }, (server) =>
      after(server, provider, carried),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

/** A Bot's chat in one server process. */
const oneServer = <E = never>(
  body: (server: CardServer, provider: CardProvider) => Effect.Effect<void, E>,
  mail?: NukoDraftMailPort,
) =>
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
        ...(mail === undefined ? {} : { mail }),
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

/** How many times the provider was handed this text, as a prompt or inside one as history. */
const handedOver = (provider: CardProvider, text: string) =>
  provider.received.reduce((count, received) => count + received.split(text).length - 1, 0);

/** Alex answers while the provider is over its usage limit, so it refuses the answer's turn. */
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

// A delivered continuation older than the 50-run recent window still survives into a fresh session.
it.live("hands a fresh session a settled card answer beyond the 50-run window (#307)", () =>
  acrossRestart(
    (server, provider) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        yield* answerRefused(server, provider, questionId);
        const cut = (yield* server.projection).runs.find((run) => run.status === "failed");
        if (cut === undefined) return yield* Effect.die("missing failed answer run");
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("resume-old-answer"),
              threadId: cardBotId,
              messageId: MessageId.make("resume-old-answer"),
              text: "",
              attachments: [],
              modelSelection: { ...cut.modelSelection, model: "card-model-other" },
              manualContinuationOfRunId: cut.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.asVoid, Effect.orDie),
        );
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        const settled = (yield* server.projection).runs.find(
          (run) => run.manualContinuationOfRunId === cut.id,
        );
        if (settled === undefined) return yield* Effect.die("missing settled continuation");
        provider.resumes = false;
        return { questionId, continuationId: settled.id };
      }),
    (server, provider, { questionId, continuationId }) =>
      Effect.gen(function* () {
        yield* server.startTurn("Pick up the backlog.");
        const ordered = (yield* server.projection).runs.toSorted(
          (left, right) => right.ordinal - left.ordinal,
        );
        assert.strictEqual(
          ordered.findIndex((run) => run.id === continuationId) + 1,
          53,
          "rank of the continuation is beyond the 50-run recent window",
        );
        yield* server.finishTurn;
        const summary = provider.received.at(-1) ?? "";
        assert.include(summary, "Context handoff");
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(summary.split(answerPrompt(question, { option: 0 })).length - 1, 1);
      }),
    {
      between: (dbPath, { continuationId }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [template] = yield* sql<{
            readonly ordinal: number;
            readonly provider: string;
            readonly provider_instance_id: string | null;
            readonly provider_thread_id: string | null;
            readonly requested_at: string;
            readonly completed_at: string | null;
            readonly payload_json: string;
          }>`
            SELECT ordinal, provider, provider_instance_id, provider_thread_id, requested_at, completed_at, payload_json
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${continuationId}
          `;
          if (template === undefined) return yield* Effect.die("missing continuation row");
          const base = JSON.parse(template.payload_json) as Record<string, unknown>;
          delete base.manualContinuationOfRunId;
          yield* sql.withTransaction(
            Effect.forEach(
              Array.from({ length: 51 }, (_, index) => index + 1),
              (offset) => {
                const ordinal = template.ordinal + offset;
                const runId = RunId.make(`run:thread:${cardBotId}:ordinal:${ordinal}`);
                const payload = JSON.stringify({
                  ...base,
                  id: runId,
                  ordinal,
                  userMessageId: MessageId.make(`message:filler:${ordinal}`),
                });
                return sql`
                INSERT INTO orchestration_v2_projection_runs (
                  run_id, thread_id, ordinal, provider, provider_instance_id,
                  provider_thread_id, status, requested_at, completed_at, payload_json
                )
                VALUES (
                  ${runId}, ${cardBotId}, ${ordinal}, ${template.provider},
                  ${template.provider_instance_id}, ${template.provider_thread_id},
                  'completed', ${template.requested_at}, ${template.completed_at}, ${payload}
                )
              `;
              },
            ),
          );
        }).pipe(
          Effect.provide(
            SqlitePersistence.layerFromPath(dbPath).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Effect.scoped,
          Effect.orDie,
        ),
    },
  ),
);

it.live(
  "an ordinary plain message dispatched while a card is open leaves the card open and answerable later",
  () =>
    oneServer((server, provider) =>
      Effect.gen(function* () {
        const questionId = yield* server.ask(question);
        // Dispatch a real ordinary user message on the Bot's thread while the card is open.
        yield* server.startTurn("What is the bridge");
        yield* server.finishTurn;
        yield* server.look;
        // The Bot receives the plain message unquoted, and the card stays open.
        assert.isTrue(
          provider.received.some(
            (text) =>
              (text === "What is the bridge" || text.startsWith("What is the bridge\n\n")) &&
              !text.includes(`> ${question}`),
          ),
        );
        assert.strictEqual((yield* server.card(questionId)).status, "open");
        assert.isNull((yield* server.card(questionId)).answer);
        assert.strictEqual(yield* server.needsYou, 1);
        // Explicitly answering the card afterward still delivers its quoted answer.
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          server.answer(questionId, { option: 0 }).pipe(Effect.asVoid),
        );
        yield* server.finishTurn;
        yield* server.look;
        assert.strictEqual((yield* server.card(questionId)).status, "answered");
        assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
        assert.strictEqual(yield* server.needsYou, 0);
        assert.strictEqual(answersReceived(provider, answerPrompt(question, { option: 0 })), 1);
      }),
    ),
);

const email = {
  kind: "email" as const,
  to: "dana@acme.example",
  subject: "Monday",
  body: "Hi Dana,\n\nMonday works.\n\nAlex",
  mail: {
    from: { mailboxId: "mb_alex", address: "alex@acme.test" },
    to: ["dana@acme.example"],
    attachments: [
      { name: "plan.pdf", file: { type: "behest-upload" as const, uploadId: "uploads/plan.pdf" } },
    ],
  },
};
const onScreen = {
  ...email,
  body: "Hi Dana,\n\nTuesday works.\n\nAlex",
  mail: { ...email.mail, cc: ["ana@acme.example"] },
};

const changeHeldInQueue = Effect.fnUntraced(function* (server: CardServer) {
  yield* server.startTurn("Draft the reply");
  const { questionId } = yield* server.chat.ask({
    botThreadId: cardBotId,
    question: "Send this reply?",
    options: [{ label: "Send" }, { label: "Discard" }],
    draft: email,
    runId: null,
  });
  const input = { threadId: cardBotId, questionId, client: "web" as const };
  const asked = yield* server.delivery.reply({ ...input, text: "Shorter", draft: onScreen });
  const changeId = asked.change!.id;
  yield* server.stopTurn;
  yield* server.look;
  assert.isUndefined((yield* server.chat.questionState(questionId))?.change);
  const held = (yield* server.projection).runs.find((run) => run.userMessageId === changeId);
  assert.strictEqual(held?.status, "queued");
  return {
    questionId,
    start: server.until(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === held!.id &&
        event.payload.status !== "queued",
      server
        .dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("command:email-change:start"),
          threadId: cardBotId,
          runId: held!.id,
        })
        .pipe(Effect.asVoid, Effect.orDie),
    ),
    send: server.delivery.answer({ ...input, answer: { option: 0, draft: onScreen } }),
    lateVersion: server.chat.ask({
      botThreadId: cardBotId,
      question: "Send this reply?",
      options: [{ label: "Send" }, { label: "Discard" }],
      draft: { ...email, body: "Tuesday." },
      runId: null,
      replaces: changeId,
    }),
  };
});

const mailbox = () => {
  const sent: Array<unknown> = [];
  const port: NukoDraftMailPort = {
    prepare: () => Effect.succeed({ kind: "ready", files: [] }),
    send: (_bot, _questionId, draft) =>
      Effect.sync(() => {
        sent.push(draft);
        return { kind: "done", id: "msg_sent" };
      }),
  };
  return { sent, port };
};

it.live(
  "Send is refused from the moment a held change starts, before the server looks again",
  () => {
    const { sent, port } = mailbox();
    return oneServer(
      (server) =>
        Effect.gen(function* () {
          const change = yield* changeHeldInQueue(server);
          yield* change.start;
          assert.include((yield* Effect.flip(change.send)).message, "is changing this draft");
          assert.strictEqual((yield* server.chat.questionState(change.questionId))?.status, "open");
          assert.deepStrictEqual(sent, []);
        }),
      port,
    );
  },
);

it.live(
  "an email sent before its held change starts goes as shown, and the late version is refused",
  () => {
    const { sent, port } = mailbox();
    return oneServer(
      (server) =>
        Effect.gen(function* () {
          const change = yield* changeHeldInQueue(server);
          assert.isTrue((yield* change.send).accepted);
          yield* change.start;
          assert.include((yield* Effect.flip(change.lateVersion)).message, "no longer waits");
          yield* server.look;
          yield* server.look;
          assert.deepStrictEqual(sent, [onScreen]);
          assert.deepStrictEqual(yield* server.chat.openQuestions(cardBotId), []);
        }),
      port,
    );
  },
);

const changeQueuedBehindTurn = Effect.fnUntraced(function* (server: CardServer) {
  yield* server.startTurn("Draft the reply");
  const { questionId } = yield* server.chat.ask({
    botThreadId: cardBotId,
    question: "Send this reply?",
    options: [{ label: "Send" }, { label: "Discard" }],
    draft: email,
    runId: null,
  });
  const input = { threadId: cardBotId, questionId, client: "web" as const };
  const reply = (text: string) => server.delivery.reply({ ...input, text, draft: onScreen });
  const runs = server.projection.pipe(Effect.map((thread) => thread.runs));
  const changeId = server.projection.pipe(
    Effect.map((thread) => thread.messages.findLast((m) => m.id.startsWith("nuko-draft-reply:"))!),
    Effect.map((message) => message.id),
  );
  const command = (command: Parameters<CardServer["dispatch"]>[0]) =>
    server.dispatch(command).pipe(Effect.asVoid, Effect.orDie);
  return {
    questionId,
    reply,
    runs,
    changeId,
    command,
    changing: server.chat
      .questionState(questionId)
      .pipe(Effect.map((state) => state?.change !== undefined)),
    send: server.delivery.answer({ ...input, answer: { option: 0, draft: onScreen } }),
    version: changeId.pipe(
      Effect.flatMap((replaces) =>
        server.chat.ask({
          botThreadId: cardBotId,
          question: "Send this reply?",
          options: [{ label: "Send" }, { label: "Discard" }],
          draft: { ...email, body: "Tuesday." },
          runId: null,
          replaces,
        }),
      ),
    ),
    start: (runId: RunId) =>
      server.until(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status !== "queued",
        command({
          type: "queued-run.start",
          commandId: CommandId.make(`command:email-change:start:${runId}`),
          threadId: cardBotId,
          runId,
        }),
      ),
  };
});

const refusesSend = Effect.fnUntraced(function* (
  change: Effect.Success<ReturnType<typeof changeQueuedBehindTurn>>,
) {
  assert.include((yield* Effect.flip(change.send)).message, "is changing this draft");
});

it.live("a change sent into the running turn while the server looks at it goes on there", () => {
  const { sent, port } = mailbox();
  return oneServer(
    (server) =>
      Effect.gen(function* () {
        const change = yield* changeQueuedBehindTurn(server);
        yield* change.reply("Shorter");
        const runs = yield* change.runs;
        yield* server.rightAfter(
          "message",
          change.command({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("command:email-change:promote"),
            threadId: cardBotId,
            queuedRunId: runs.find((run) => run.status === "queued")!.id,
            targetRunId: runs.find((run) => run.status === "running")!.id,
          }),
        );
        yield* server.look;
        assert.isTrue(yield* change.changing);
        yield* refusesSend(change);
        yield* change.version;
        assert.deepStrictEqual(sent, []);
      }),
    port,
  );
});

it.live("a change whose request was saved stays on when its sending is cut off after that", () => {
  const { sent, port } = mailbox();
  return oneServer(
    (server) =>
      Effect.gen(function* () {
        const change = yield* changeQueuedBehindTurn(server);
        yield* server.rightAfter("dispatch", Effect.interrupt);
        yield* Effect.exit(change.reply("Shorter"));
        assert.isTrue((yield* change.runs).some((run) => run.status === "queued"));
        yield* server.look;
        yield* refusesSend(change);
        yield* change.version;
        assert.deepStrictEqual(sent, []);
      }),
    port,
  );
});

it.live("a held change that starts while the server looks at it is not shown as resting", () => {
  const { sent, port } = mailbox();
  return oneServer(
    (server) =>
      Effect.gen(function* () {
        const change = yield* changeQueuedBehindTurn(server);
        yield* change.reply("Shorter");
        const held = (yield* change.runs).find((run) => run.status === "queued")!;
        yield* server.stopTurn;
        yield* server.rightAfter("run", server.rightAfter("run", change.start(held.id)));
        yield* server.look;
        assert.isTrue(yield* change.changing);
        yield* refusesSend(change);
        assert.deepStrictEqual(sent, []);
      }),
    port,
  );
});

it.live("a second change is refused from the moment a held one starts", () => {
  const { sent, port } = mailbox();
  return oneServer(
    (server) =>
      Effect.gen(function* () {
        const change = yield* changeQueuedBehindTurn(server);
        yield* change.reply("Shorter");
        const held = (yield* change.runs).find((run) => run.status === "queued")!;
        yield* server.stopTurn;
        yield* server.look;
        yield* change.start(held.id);
        assert.include(
          (yield* Effect.flip(change.reply("Warmer"))).message,
          "already changing this draft",
        );
        yield* change.version;
        assert.deepStrictEqual(sent, []);
      }),
    port,
  );
});

it.live("Send rests again when the turn that carried a change is continued", () => {
  const { sent, port } = mailbox();
  return oneServer(
    (server) =>
      Effect.gen(function* () {
        const change = yield* changeQueuedBehindTurn(server);
        yield* change.reply("Shorter");
        const carrying = (yield* change.runs).find((run) => run.status === "queued")!;
        yield* server.finishTurn;
        yield* server.look;
        yield* server.stopTurn;
        yield* server.look;
        assert.isFalse(yield* change.changing);
        yield* server.until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          change.command({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:email-change:continue"),
            threadId: cardBotId,
            messageId: MessageId.make("message:email-change:continue"),
            text: "",
            attachments: [],
            manualContinuationOfRunId: carrying.id,
            dispatchMode: { type: "start_immediately" },
          }),
        );
        yield* refusesSend(change);
        yield* server.look;
        assert.isTrue(yield* change.changing);
        yield* change.version;
        assert.deepStrictEqual(sent, []);
      }),
    port,
  );
});
