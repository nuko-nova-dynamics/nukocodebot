import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { answerPrompt, cardBotId, makeCardProvider, withCardServer } from "./questions.testkit.ts";

const question = "Keep the older card decision after switching sessions?";
const answer = { option: 0 } as const;

// The fresh start itself is the newest run when its summary reads history.
// With 48 intervening turns the continuation is rank 50; with 49 it is rank 51.
it.live.each([0, 48, 49, 51])(
  "hands a fresh session the settled card answer after %i later runs (#307)",
  (laterRuns) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-card-history-" });
      const provider = makeCardProvider();
      const dbPath = path.join(dir, "state.sqlite");
      const world = {
        dbPath,
        workspace: yield* checkpointWorkspace("nuko-card-history"),
        provider,
      };
      const crashInto = path.join(dir, "reopened.sqlite");
      const { questionId, continuationId } = yield* withCardServer(
        { ...world, restarted: false, crashInto },
        (server) =>
          Effect.gen(function* () {
            const id = yield* server.ask(question);
            provider.refuses = true;
            yield* server.until(
              (event) => event.type === "run.updated" && event.payload.status === "failed",
              server.answer(id, answer),
            );
            yield* server.look;
            assert.strictEqual((yield* server.card(id)).delivery, "failed");
            const before = yield* server.projection;
            const cut = before.runs.find((run) => run.status === "failed");
            if (cut === undefined) return yield* Effect.die("missing failed answer run");

            provider.refuses = false;
            yield* server.until(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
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
            assert.strictEqual((yield* server.card(id)).delivery, "delivered");
            const settled = (yield* server.projection).runs.find(
              (run) => run.manualContinuationOfRunId === cut.id,
            );
            if (settled === undefined) return yield* Effect.die("missing settled continuation");
            assert.strictEqual(settled.status, "completed");
            for (let index = 0; index < laterRuns; index += 1) {
              yield* server.startTurn("Next.");
              yield* server.finishTurn;
            }
            const { runs } = yield* server.projection;
            assert.lengthOf(
              runs.filter((run) => run.ordinal > settled.ordinal),
              laterRuns,
            );
            return { questionId: id, continuationId: settled.id };
          }),
      );

      provider.resumes = false;
      yield* withCardServer({ ...world, dbPath: crashInto, restarted: true }, (server) =>
        Effect.gen(function* () {
          yield* server.startTurn("Pick up the backlog.");
          const { runs } = yield* server.projection;
          const ordered = runs.toSorted((left, right) => right.ordinal - left.ordinal);
          assert.strictEqual(ordered[0]?.status, "running");
          assert.strictEqual(
            ordered.findIndex((run) => run.id === continuationId) + 1,
            laterRuns + 2,
            "rank of the continuation includes the start consuming the history",
          );
          yield* server.finishTurn;
          const summary = provider.received.at(-1) ?? "";
          assert.include(summary, "Context handoff");
          assert.strictEqual((yield* server.card(questionId)).delivery, "delivered");
          assert.strictEqual(summary.split(answerPrompt(question, answer)).length - 1, 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
