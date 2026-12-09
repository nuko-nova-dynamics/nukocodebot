import { nukoIsBot } from "@t3tools/contracts";
import {
  CommandId,
  nukoBotMessagePreview,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { holdsSecretValue, quotesHoldSecretValue } from "./memory/secrets.ts";
import {
  nukoRunContinuationChain,
  nukoRunReplyOwnerFromTurnItems,
} from "./notifications/messagedKind.ts";

/**
 * The last line of a progress message as plain words: what the Bot says it is doing now. The same
 * line the Bot's chat shows while it types.
 */
const nukoProgressLine = (text: string): string | null => {
  const line = text
    .trim()
    .split("\n")
    .findLast((candidate) => candidate.trim() !== "");
  return line === undefined ? null : nukoBotMessagePreview(line);
};

// A thread never changes role, so whether it is a Bot is read once per thread.
const KNOWN_THREADS_LIMIT = 2_000;

/**
 * Puts the running turn's latest progress line on the Bot's config, for the hover on its sidebar
 * entry, and takes it off when the run settles. One write per finished assistant message of a
 * Bot's own thread; streaming text, workers' messages and lines that look like a secret write
 * nothing, since the config reaches every client.
 */
export const makeNukoBotProgress = (
  engine: Orchestrator.OrchestratorV2["Service"],
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) => {
  const isBot = new Map<ThreadId, boolean>();
  const written = new Map<ThreadId, string>();
  const botThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = isBot.get(threadId);
    if (known !== undefined) return known;
    const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    const bot = nukoIsBot(thread, true);
    if (isBot.size >= KNOWN_THREADS_LIMIT) isBot.clear();
    isBot.set(threadId, bot);
    return bot;
  });

  const isPeerOwnedRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    messageId: string,
  ) {
    if (typeof projections.getThreadRecords !== "function") return false;
    const loadItems = (targetRunId: RunId) =>
      projections
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: targetRunId,
          turnItemTypes: [
            "user_message",
            "assistant_message",
            "user_input_request",
            "notification",
          ],
        })
        .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
    const { turnItems = [] } = yield* loadItems(runId);
    const owner = nukoRunReplyOwnerFromTurnItems(turnItems, { targetMessageId: messageId });
    if (owner === "peer") return true;
    if (owner !== "other") return false;
    // A restart continuation resumes a peer turn with a system notification; check its ancestry.
    const chain = yield* nukoRunContinuationChain(projections, threadId, runId);
    for (const ancestor of chain.slice(1)) {
      const { turnItems: ancestorItems = [] } = yield* loadItems(ancestor.id);
      const ancestorOwner = nukoRunReplyOwnerFromTurnItems(ancestorItems);
      if (ancestorOwner === "peer") return true;
      if (ancestorOwner === "human") return false;
    }
    return false;
  });

  // Untraced: runs for every domain event, and nearly all return at the type check.
  const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type !== "message.updated") return;
    const message = event.payload;
    if (message.role !== "assistant" || message.streaming || message.runId === null) return;
    if (quotesHoldSecretValue(message.text)) return;
    const text = nukoProgressLine(message.text);
    if (text === null || holdsSecretValue(text)) return;
    const key = `${message.runId}\n${text}`;
    if (written.get(message.threadId) === key) return;
    if (!(yield* botThread(message.threadId))) return;
    // Bot-to-Bot DM, group chat, and resumed peer turns stay out of the Bot list's progress preview.
    if (yield* isPeerOwnedRun(message.threadId, message.runId, message.id)) return;
    written.set(message.threadId, key);
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(
        `nuko-bot-progress:${message.id}:${DateTime.toEpochMillis(message.updatedAt)}`,
      ),
      threadId: message.threadId,
      nukoBotChain: { progress: { runId: message.runId, text } },
    });
  });

  /** A settled run's line comes off, so an idle Bot never carries one. */
  const onRunSettled = Effect.fnUntraced(function* (event: {
    readonly type: string;
    readonly threadId: ThreadId | null;
    readonly runId?: RunId | undefined;
  }) {
    if (event.type !== "thread.run_settled" || event.threadId === null || !event.runId) return;
    const { threadId, runId } = event;
    if (isBot.get(threadId) === false) return;
    written.delete(threadId);
    const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    if (!nukoIsBot(thread, true) || thread.botConfig.progress?.runId !== runId) return;
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-bot-progress-clear:${runId}`),
      threadId,
      nukoBotChain: { progress: null },
    });
  });

  return { onEvent, onRunSettled };
};
