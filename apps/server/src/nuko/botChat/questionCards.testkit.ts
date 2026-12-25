import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE } from "../backgroundWorkRefusal.ts";
import * as NukoBotChat from "./BotChatService.ts";
import { makeNukoQuestionDelivery } from "./questions.ts";

/** The Bot whose cards these fixtures ask: Nico. */
const cardBotId = ThreadId.make("bot-nico");

export const options = [
  { label: "Yes, test it" },
  { label: "No, hold off", detail: "Wait a week." },
];
export const question = "Try it once layer 1 lands?";

export const chatLayer = () =>
  Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-ask-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

export const ask = (chat: NukoBotChat.NukoBotChat["Service"], text = question) =>
  chat
    .ask({ botThreadId: cardBotId, question: text, options, runId: null })
    .pipe(Effect.map(({ questionId }) => questionId));

// nuko: a Bot thread whose answers Claude refuses because its background command still runs.
export const refusedWorld = (chat: NukoBotChat.NukoBotChat["Service"]) => {
  const world = { working: true, subagent: false, child: false, stopped: false, answers: 0 };
  const dispatched: Array<{ readonly type: string; readonly messageId?: string }> = [];
  const runs = new Map<string, OrchestrationV2Run>();
  const messages = new Map<string, { readonly runId: RunId }>();
  const refused = (id: string) =>
    ({
      id: RunId.make(id),
      status: "failed",
      rootNodeId: `node-${id}`,
      providerThreadId: "pt-bot",
      activeAttemptId: null,
    }) as never;
  const delivery = makeNukoQuestionDelivery({
    chat,
    projections: {
      findThread: () =>
        Effect.succeed({ id: cardBotId, archivedAt: null, deletedAt: null } as never),
      getMessagesById: (_threadId, ids) =>
        Effect.succeed(
          new Map(ids.flatMap((id) => (messages.has(id) ? [[id, messages.get(id)]] : []))) as never,
        ),
      getRun: (_threadId, runId) => Effect.succeed(runs.get(runId)),
      findFirstManualContinuation: () => Effect.undefined,
      getThreadRecords: (_threadId, _keys, filter) =>
        Effect.succeed({
          runs: [...runs.values()],
          turnItems:
            filter?.turnItemRunIds === undefined
              ? world.subagent
                ? [{ id: "agent-1", type: "subagent", status: "running", origin: "native" }]
                : []
              : [...runs.values()]
                  .filter((run) => filter.turnItemRunIds?.includes(run.id) === true)
                  .map((run) => ({
                    id: `error-${run.id}`,
                    type: "error",
                    status: "failed",
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    ordinal: 1,
                    updatedAt: DateTime.makeUnsafe("2026-12-09T18:12:51.536Z"),
                    failure: {
                      class: "provider_error",
                      message: NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE,
                    },
                  })),
          providerThreads: [
            {
              id: "pt-bot",
              pendingBackgroundTasks: world.working
                ? [{ taskId: "b2d1mcpw1", kind: "background_task" }]
                : [{ taskId: "pull-request-watch:acme/app#1", kind: "monitor" }],
            },
            // A delegated child's provider thread, which records list beside the Bot's own.
            {
              id: "pt-child",
              pendingBackgroundTasks: world.child
                ? [{ taskId: "child-cmd", kind: "background_task" }]
                : [],
            },
          ].filter(
            (providerThread) =>
              filter?.providerThreadIds === undefined ||
              filter.providerThreadIds.includes(providerThread.id as never),
          ),
          providerTurns: [],
          attempts: [],
        } as never),
      hasRunInterruptRequest: () => Effect.succeed(false),
    },
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command as never);
        if (command.type === "message.dispatch") {
          world.answers += 1;
          const id = `run-answer-${world.answers}`;
          messages.set(command.messageId, { runId: RunId.make(id) });
          runs.set(id, refused(id));
        }
        return { sequence: 1 } as never;
      }),
    continuationPending: () => Effect.succeed(false),
    stopRequestedSince: () => Effect.sync(() => world.stopped),
  });
  const sent = () =>
    dispatched
      .filter((command) => command.type === "message.dispatch")
      .map((command) => command.messageId);
  return { world, delivery, sent };
};

export const draft = {
  kind: "email" as const,
  to: "dana@acme.example",
  from: "alex@acme.example",
  subject: "Sunday livestream",
  body: "Hi Dana,\n\nYes, the new booth works.\n\nAlex",
};

export const LegacyOption = Schema.Struct({
  label: Schema.String,
  detail: Schema.optional(Schema.String),
});
export const LegacyQuestion = Schema.Struct({
  options: Schema.Array(LegacyOption),
  answer: Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        option: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
      }),
      Schema.Struct({ text: Schema.String.check(Schema.isMinLength(1)) }),
    ]),
  ),
  unanchored: Schema.Boolean,
});
export const decodeLegacyQuestion = Schema.decodeUnknownSync(LegacyQuestion);
