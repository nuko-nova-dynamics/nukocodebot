import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isBotTextWithoutContent } from "@t3tools/contracts/bots";
import { nukoIsBot, nukoBotMessagePreview } from "@t3tools/contracts/nuko";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { nukoBotToolStatus } from "@t3tools/shared/nuko/botToolStatus";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { holdsSecretValue, quotesHoldSecretValue } from "./memory/secrets.ts";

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

  const isHiddenRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { runs } = yield* projections
      .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    const run = runs.find((candidate) => candidate.id === runId);
    return !(
      run?.nukoVisibility === "owner" ||
      (run?.nukoVisibility === "owner_final_only" && run.nukoOwnerJoinedItemId !== undefined)
    );
  });

  const writeProgress = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly text: string;
    readonly commandId: string;
  }) {
    if (holdsSecretValue(input.text)) return;
    const key = `${input.runId}\n${input.text}`;
    if (written.get(input.threadId) === key) return;
    if (!(yield* botThread(input.threadId))) return;
    // Bot-to-Bot DM, group chat, and resumed peer turns stay out of the Bot list's progress preview.
    if (yield* isHiddenRun(input.threadId, input.runId)) return;
    written.set(input.threadId, key);
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(input.commandId),
      threadId: input.threadId,
      nukoBotChain: { progress: { runId: input.runId, text: input.text } },
    });
  });

  // Untraced: runs for every domain event, and nearly all return at the type check.
  const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type === "message.updated") {
      const message = event.payload;
      if (message.role !== "assistant" || message.streaming || message.runId === null) return;
      if (isBotTextWithoutContent(message.text) || quotesHoldSecretValue(message.text)) return;
      const text = nukoProgressLine(message.text);
      if (text === null) return;
      yield* writeProgress({
        threadId: message.threadId,
        runId: message.runId,
        text,
        commandId: `nuko-bot-progress:${message.id}:${DateTime.toEpochMillis(message.updatedAt)}`,
      });
      return;
    }
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    if (item.runId === null || item.status !== "running") return;
    const mapped = nukoBotToolStatus({
      itemType: item.type,
      toolName: item.type === "dynamic_tool" ? item.toolName : undefined,
      input: item.type === "dynamic_tool" ? item.input : undefined,
      toolSurface: item.toolSurface,
      toolSourceKind: item.toolSource?.kind,
      toolTitle: item.title,
    });
    if (mapped === null) return;
    yield* writeProgress({
      threadId: item.threadId,
      runId: item.runId,
      text: mapped.phrase,
      commandId: `nuko-bot-tool-progress:${item.id}:${DateTime.toEpochMillis(item.updatedAt)}`,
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
