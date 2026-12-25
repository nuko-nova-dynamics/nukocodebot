/** Shared fixtures for the Bot reply delivery regression tests (nukoDeliverBotReply). */
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import { OrchestratorThreadAboveModeLimitError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type { NukoQuietNotices } from "../wakeNews.ts";
import { NukoBotReplyNotDeliveredError, nukoDeliverBotReply } from "./replyToSender.ts";

export const chief = ThreadId.make("bot-nico");
export const peer = ThreadId.make("bot-peer");
export const report = ThreadId.make("bot-health");
export const worker = ThreadId.make("thread-worker");
/** Another Bot's worker, as the Example Church film thread was to Nico. */
export const filmThread = ThreadId.make("thread-film");
export const runId = RunId.make("run-health-1");
export const ask = MessageId.make("message-ask");
export const olderRun = {
  id: RunId.make("run-health-previous"),
  status: "completed",
  userMessageId: MessageId.make("message-previous"),
};

export const isNotDelivered = Schema.is(NukoBotReplyNotDeliveredError);

export type Send = Parameters<
  ThreadManagementService.ThreadManagementServiceShape["sendToThread"]
>[0];
export type Fake = Record<string, unknown>;

const shell = (
  id: ThreadId,
  title: string,
  fields: {
    readonly bot?: boolean;
    readonly runtimeMode?: RuntimeMode;
    readonly background?: ReadonlyArray<Fake>;
    readonly groupedUnder?: ThreadId;
    readonly settled?: boolean;
  } = {},
) => ({
  id,
  title,
  projectId: ProjectId.make(`project:${id}`),
  lineage: { parentThreadId: null },
  botConfig:
    fields.bot === false ? null : ({ enabled: true, muteChildren: false } as ThreadBotConfig),
  runtimeMode: fields.runtimeMode ?? "full-access",
  interactionMode: "default",
  archivedAt: null,
  deletedAt: null,
  settledOverride: fields.settled ? "settled" : null,
  settledAt: fields.settled ? DateTime.makeUnsafe("2026-12-10T18:00:00.000Z") : null,
  pendingBackgroundTasks: fields.background ?? [],
  groupedUnderThreadId: fields.groupedUnder ?? null,
});

/** `report`'s runs held these messages and turn items; sends land in `sent`. */
export const world = (input: {
  readonly messages: ReadonlyArray<Fake>;
  readonly status?: string;
  readonly toolCalls?: ReadonlyArray<Fake>;
  readonly reportMode?: RuntimeMode;
  readonly runs?: ReadonlyArray<Fake>;
  /** A send to this thread fails, as one can after committing. */
  readonly failFor?: ThreadId;
  readonly failNoteAbout?: ThreadId;
  /** Reading this thread fails, as a busy database can. */
  readonly unreadable?: ThreadId;
  /** Background work the answering Bot's thread still runs. */
  readonly background?: ReadonlyArray<Fake>;
  /** The modes a live turn of this thread started with, which a limited send cannot steer. */
  readonly liveTurn?: { readonly threadId: ThreadId; readonly runtimeMode: RuntimeMode };
  readonly filmSettled?: boolean;
  readonly toldBot?: ReadonlyArray<Send & { readonly runId?: RunId }>;
}) => {
  const shells = new Map([
    [chief, shell(chief, "Nico")],
    [peer, shell(peer, "Peer")],
    [
      report,
      shell(report, "SH Example Health", {
        runtimeMode: input.reportMode ?? "full-access",
        background: input.background ?? [],
      }),
    ],
    // The answering Bot's own worker.
    [worker, shell(worker, "A worker", { bot: false, groupedUnder: report })],
    [
      filmThread,
      shell(filmThread, "Launch film", {
        bot: false,
        groupedUnder: chief,
        settled: input.filmSettled ?? false,
      }),
    ],
  ]);
  const runs = input.runs ?? [
    { id: runId, status: input.status ?? "completed", userMessageId: ask },
  ];
  const turnItems = (input.toolCalls ?? []).map((call) => ({
    type: "dynamic_tool",
    status: "completed",
    runId,
    startedAt: null,
    completedAt: null,
    ...call,
  }));
  const sent: Array<Send> = [];
  const toldBot: Array<Send & { readonly runId?: RunId }> = [...(input.toldBot ?? [])];
  const threads = {
    nukoTellWhoWaits: () => Effect.succeed(false),
    getThreadShell: (threadId: ThreadId) =>
      threadId === input.unreadable
        ? Effect.fail("database is locked")
        : Effect.succeed((shells.get(threadId) ?? null) as never),
    getThreadRecords: (
      threadId: ThreadId,
      _fields: unknown,
      filter: {
        readonly runIds?: ReadonlyArray<RunId>;
        readonly messageIds?: ReadonlyArray<MessageId>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
        readonly turnItemStatuses?: ReadonlyArray<string>;
      },
    ) =>
      Effect.succeed(
        (threadId !== report
          ? {
              runs: [],
              messages: sent
                .filter(
                  (send) =>
                    send.threadId === threadId &&
                    (filter.messageIds?.includes(send.messageId) ?? true),
                )
                .map((send) => ({
                  createdAt: DateTime.makeUnsafe("2026-12-11T00:00:00.000Z"),
                  ...send,
                  id: send.messageId,
                })),
            }
          : {
              runs: runs.filter((run) => filter.runIds?.includes(run.id as RunId) ?? true),
              messages:
                filter.messageIds === undefined
                  ? input.messages.filter(
                      (message) => filter.messageRunIds?.includes(message.runId as RunId) ?? true,
                    )
                  : [
                      ...toldBot.map((send) => ({
                        ...send,
                        id: send.messageId,
                        runId: send.runId ?? null,
                      })),
                      ...input.messages,
                    ].filter((message) => filter.messageIds?.includes(message.id as MessageId)),
              turnItems: turnItems.filter(
                (item) =>
                  (filter.turnItemRunIds?.includes(item.runId as RunId) ?? true) &&
                  (filter.turnItemStatuses?.includes(item.status as string) ?? true),
              ),
            }) as never,
      ),
    sendToThread: (send: Send) =>
      Effect.gen(function* () {
        if (
          send.threadId === input.failFor ||
          (send.threadId === report &&
            input.failNoteAbout !== undefined &&
            send.messageId.endsWith(`:${input.failNoteAbout}`))
        )
          return yield* Effect.die("The send committed but its turn item was not found.");
        const limit = yield* DispatchModeLimit;
        // A mode-limited dispatch fails under the lock if the recipient's modes exceed the limit.
        if (
          limit !== undefined &&
          input.liveTurn?.threadId === send.threadId &&
          isRuntimeModeAbove(input.liveTurn.runtimeMode, limit.runtimeMode)
        ) {
          const refusal = new OrchestratorThreadAboveModeLimitError({
            commandId: send.commandId,
            threadId: send.threadId,
            mode: "runtime",
            runtimeMode: input.liveTurn.runtimeMode,
            interactionMode: "default",
          });
          if (limit.refused !== undefined) yield* Ref.set(limit.refused, refusal);
          return yield* refusal;
        }
        (send.threadId === report ? toldBot : sent).push(send);
        return {} as never;
      }),
  } as unknown as Parameters<typeof nukoDeliverBotReply>[0];
  return { threads, sent, toldBot };
};

export const fromBot = (sender: ThreadId, fields: Fake = {}) => ({
  id: ask,
  runId,
  role: "user",
  text: "Take over the Example Health mail watch.",
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId: sender,
  ...fields,
});
export const fromOwner = {
  id: "message-owner",
  runId,
  role: "user",
  text: "Also file it.",
  createdBy: "user",
};
export const answer = (
  text: string,
  id = `message-answer-${text.length}`,
  inRun: RunId = runId,
) => ({
  id,
  runId: inRun,
  role: "assistant",
  text,
  createdBy: "agent",
});
export const reply = (
  threads: Parameters<typeof nukoDeliverBotReply>[0],
  run: RunId = runId,
  options: Parameters<typeof nukoDeliverBotReply>[3] = {},
) => nukoDeliverBotReply(threads, report, run, options);

export const quietNotices = () => {
  const rows = new Map<string, { readonly text: string; toldRunId: RunId | null }>();
  const quiet: NukoQuietNotices = {
    add: (threadId, subject, text) =>
      Effect.sync(() => {
        const key = `${threadId} ${subject}`;
        if (!rows.has(key)) rows.set(key, { text, toldRunId: null });
      }),
    find: (threadId, subjects) =>
      Effect.succeed(
        subjects.flatMap((subject) => {
          const row = rows.get(`${threadId} ${subject}`);
          return row === undefined ? [] : [{ subject, toldRunId: row.toldRunId }];
        }),
      ),
    forgetUnread: (threadId, subjects) =>
      Effect.sync(() => {
        for (const subject of subjects)
          if (rows.get(`${threadId} ${subject}`)?.toldRunId === null)
            rows.delete(`${threadId} ${subject}`);
      }),
  };
  return { rows, quiet };
};

// A restart cut the turn off; it finished as a continuation whose only message is the prompt.
export const continued = RunId.make("run-health-continued");
export const continuePrompt = {
  id: "message-continue",
  runId: continued,
  role: "user",
  text: "Continue where you left off.",
  createdBy: "agent",
  creationSource: "server",
};
export const restartedMessages = [
  fromBot(chief),
  answer("Checking the watch.", "message-partial"),
  continuePrompt,
  answer("The watch was refused.", "message-final", continued),
];
export const restartedWorld = () =>
  world({
    messages: restartedMessages,
    runs: [
      { id: runId, status: "interrupted", userMessageId: ask },
      {
        id: continued,
        status: "completed",
        userMessageId: continuePrompt.id,
        restartContinuationOfRunId: runId,
      },
    ],
  });
