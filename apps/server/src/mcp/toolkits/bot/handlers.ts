import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotError, BotWatchTarget } from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BotService from "../../../bots/BotService.ts";
import { nukoMemoryReadChain } from "../../../nuko/botChain.ts"; // nuko:
import {
  nukoReadOpenQuestions,
  nukoSettleInstructionCards,
} from "../../../nuko/botChat/BotChatService.ts"; // nuko:
import { nukoBotHandlers } from "../../../nuko/botTools.ts"; // nuko:
import {
  nukoGuardDreamNoteDelete,
  nukoGuardDreamNoteWrite,
  nukoGuardDreamSharedWrite,
  nukoGuardForgottenWrite,
  nukoRecordDreamWakeApplication,
} from "../../../nuko/memory/dream.ts"; // nuko:
import {
  nukoReadServiceAccountsNote,
  nukoSearchServiceAccountsNote,
  nukoWriteServiceAccountsNote,
  SERVICE_ACCOUNTS_NOTE_SLUG,
} from "../../../nuko/serviceAccounts.ts"; // nuko:
import { readingBotOf } from "../../../nuko/routines/heartbeatCaller.ts"; // nuko:
import { nukoWakeForRun } from "../../../nuko/workflowEndWake.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts"; // nuko:
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotToolkit } from "./tools.ts";

const botFailure = (error: BotError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "not_a_bot" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const notABot = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Only a Bot thread has Bot memory. Use Start a Bot from this thread to make one.",
});

/** The calling thread, while it is a live Bot. Checked on every call; listing only hides. */
const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = scope.thread;
  if (thread === undefined || thread.subagent === true) return yield* notABot;
  const bots = yield* BotService.BotService;
  if (!(yield* bots.isBot(thread.threadId))) return yield* notABot;
  return { bots, threadId: thread.threadId, environmentId: scope.environmentId };
});

// nuko: the live Bot a read answers for: the calling Bot, or the Bot whose heartbeat calls.
const readerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = readingBotOf(scope.thread);
  if (threadId === undefined) return yield* notABot;
  const bots = yield* BotService.BotService;
  if (!(yield* bots.isBot(threadId))) return yield* notABot;
  return { bots, threadId };
});

const targetOf = (
  input: {
    readonly threadId?: ThreadId | undefined;
    readonly environmentId?: EnvironmentId | undefined;
    readonly workflowRunId?: string | undefined;
  },
  home: EnvironmentId,
): Effect.Effect<
  BotWatchTarget & { readonly environmentId?: EnvironmentId },
  OrchestratorMcpFailure
> => {
  if (input.threadId !== undefined && input.workflowRunId === undefined) {
    return Effect.succeed({
      threadId: input.threadId,
      ...(input.environmentId === undefined || input.environmentId === home
        ? {}
        : { environmentId: input.environmentId }),
    });
  }
  if (
    input.workflowRunId !== undefined &&
    input.threadId === undefined &&
    input.environmentId === undefined
  ) {
    return Effect.succeed({ workflowRunId: input.workflowRunId });
  }
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Give exactly one of `threadId` or `workflowRunId`. Use `environmentId` only with `threadId`.",
    }),
  );
};

export const layer = McpToolAccess.toLayer(BotToolkit, {
  t3_bot_memory_read: McpToolAccess.readsAsCaller(({ sections }) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* readerBot; // nuko: a heartbeat run reads its Bot's memory
      const selected = sections === undefined ? undefined : new Set(sections);
      const want = (
        section: Parameters<typeof nukoMemoryReadChain>[3] extends ReadonlySet<infer S> | undefined
          ? S
          : never,
      ) => selected === undefined || selected.has(section);
      const files =
        want("instructions") || want("notes")
          ? yield* bots.readFiles({ threadId }).pipe(Effect.mapError(botFailure))
          : undefined;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return {
        ...(want("instructions") && files !== undefined ? { instructions: files.preferences } : {}),
        ...(want("notes") && files !== undefined ? { notes: files.notes } : {}),
        ...(want("watches") ? { watches: yield* bots.watches(threadId) } : {}),
        ...(want("bots") ? { bots: yield* bots.otherBots(threadId) } : {}),
        ...(yield* nukoMemoryReadChain(threadId, bots, threads, selected)), // nuko:
        ...(want("openQuestions") ? yield* nukoReadOpenQuestions(threadId, bots, threads) : {}), // nuko: open question cards for t3_bot_question_close and chief t3_bot_question_answer
      };
    }),
  ),
  t3_bot_note_read: McpToolAccess.readsAsCaller(({ slug }) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* callerBot;
      if (slug === SERVICE_ACCOUNTS_NOTE_SLUG) return yield* nukoReadServiceAccountsNote(); // nuko:
      return yield* bots.readNote({ threadId, slug }).pipe(Effect.mapError(botFailure));
    }),
  ),
  t3_bot_note_write: McpToolAccess.actsAsCaller((note) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* callerBot;
      yield* nukoGuardForgottenWrite(threadId, [note.title, note.summary, note.body]); // nuko:
      if (note.slug === SERVICE_ACCOUNTS_NOTE_SLUG) {
        yield* nukoGuardDreamSharedWrite(threadId); // nuko:
        yield* nukoWriteServiceAccountsNote(note).pipe(
          Effect.mapError(
            (message) => new OrchestratorMcpFailure({ code: "invalid_request", message }),
          ),
        );
        return { saved: true };
      }
      const changedDuringDream = yield* nukoGuardDreamNoteWrite(bots, threadId, note); // nuko:
      yield* bots.writeNote({ threadId, ...note }).pipe(Effect.mapError(botFailure));
      if (changedDuringDream) yield* nukoRecordDreamWakeApplication(threadId); // nuko:
      return { saved: true };
    }),
  ),
  t3_bot_note_delete: McpToolAccess.actsAsCaller(({ slug }) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* callerBot;
      if (slug === SERVICE_ACCOUNTS_NOTE_SLUG) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "service-accounts is a shared note for all Bots; update it with t3_bot_note_write instead of deleting it.",
        });
      }
      yield* nukoGuardDreamNoteDelete(bots, threadId, slug); // nuko:
      yield* bots.deleteNote({ threadId, slug }).pipe(Effect.mapError(botFailure));
      return { saved: true };
    }),
  ),
  t3_bot_note_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* callerBot;
      const matches = yield* bots
        .searchNotes({ threadId, query })
        .pipe(Effect.mapError(botFailure));
      const sharedMatch = yield* nukoSearchServiceAccountsNote(query); // nuko:
      if (
        sharedMatch !== null &&
        !matches.some((entry) => entry.slug === SERVICE_ACCOUNTS_NOTE_SLUG)
      ) {
        return { matches: [sharedMatch, ...matches] };
      }
      return { matches };
    }),
  ),
  t3_bot_preferences_append: McpToolAccess.actsAsCaller(({ text }) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* callerBot;
      yield* bots.appendPreference({ threadId, text }).pipe(Effect.mapError(botFailure));
      yield* nukoSettleInstructionCards(threadId); // nuko: an open card's base text is gone
      return { saved: true };
    }),
  ),
  t3_bot_avatar_set: McpToolAccess.actsAsCaller((avatar) =>
    Effect.gen(function* () {
      const { bots, threadId } = yield* callerBot;
      yield* bots.setAvatar({ threadId, avatar }).pipe(Effect.mapError(botFailure));
      return { saved: true };
    }),
  ),
  t3_bot_watch_add: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { bots, threadId, environmentId } = yield* callerBot;
      const target = yield* targetOf(input, environmentId);
      const watches = yield* bots
        .addWatch(threadId, { ...target, reason: "manual" })
        .pipe(Effect.mapError(botFailure));
      const workflows = yield* Effect.serviceOption(Workflows.Workflows);
      if (!("workflowRunId" in target) || Option.isNone(workflows)) return { watches };
      yield* nukoWakeForRun(bots, workflows.value, target.workflowRunId);
      return { watches: yield* bots.watches(threadId) };
    }),
  ),
  t3_bot_watch_remove: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { bots, threadId, environmentId } = yield* callerBot;
      const target = yield* targetOf(input, environmentId);
      const watches = yield* bots.removeWatch(threadId, target).pipe(Effect.mapError(botFailure));
      return { watches };
    }),
  ),
  t3_bot_watch_batch: McpToolAccess.actsAsCaller(({ workers }) =>
    Effect.gen(function* () {
      const { bots, threadId, environmentId } = yield* callerBot;
      return yield* bots
        .watchBatch(
          threadId,
          workers.map((worker) => ({
            threadId: worker.threadId,
            environmentId: worker.environmentId ?? environmentId,
          })),
        )
        .pipe(Effect.mapError(botFailure));
    }),
  ),
  ...nukoBotHandlers, // nuko:
});
