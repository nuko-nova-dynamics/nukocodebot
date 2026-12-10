import { OrchestratorMcpFailure, RunId as RunIdSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type {
  OrchestrationV2ConversationMessage,
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadRun,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { SqlClient } from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import type { OrchestratorMcpThreadReadInput } from "@t3tools/contracts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";
import { OWNER_NAME_END, ownerRegExp, ownerWords, renderOwnerText } from "./owner.ts";

export type WorkerReplyOrigin = NonNullable<OrchestratorMcpThreadRun["nukoReplyOrigin"]>;
export interface WorkerReply {
  readonly runId: RunId;
  readonly ordinal: number;
  readonly completedAt: string;
  readonly origin: WorkerReplyOrigin;
  /** Whether the reply asks something; unknown for a peer that does not say. */
  readonly asks?: boolean | undefined;
}

/** A question mark that ends a sentence, so not one inside a URL's query. */
const QUESTION_MARK = /\?(?=$|[\s"'”’)\]*_`])/mu;

const FENCED_CODE_BLOCK = /```[\s\S]*?```/gu;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Explicit structural prefix a worker writes when a still-working reply needs its Bot now. */
const NEEDS_BOT_MARKER = /^\s*(?:[-*]\s+)?(?:\*\*)?NEEDS\s+BOT\b(?:\*\*)?\s*:/imu;

/**
 * Interactive auth/OAuth/claim URLs carrying live flow parameters (code_challenge, redirect_uri,
 * device_code, user_code, response_type, or claim?code=). Skips docs hosts/paths and repo code URLs.
 * Still requires an action-presentation cue so status updates quoting a staging URL stay held.
 */
const LIVE_AUTH_URL =
  /https?:\/\/(?!docs\.|github\.com\/[^/\s]+\/[^/\s]+\/(?:blob|tree|pull|issues|commit|compare)\b)(?!\S*\/docs\/)\S*(?:\/claim\?code=|[?&](?:code_challenge|redirect_uri|device_code|user_code|response_type)=)\S*/iu;

/** Bare device-login / sign-in URLs (no live query params); wake only when presented for action. */
const BARE_AUTH_URL =
  /https?:\/\/(?!docs\.|github\.com\/[^/\s]+\/[^/\s]+\/(?:blob|tree|pull|issues|commit|compare)\b)(?!\S*\/docs\/)\S*\/(?:oauth\d?(?:\/|$|\?)|authorize(?:\/|$|\?)|signin(?:\/|$|\?)|sign-in(?:\/|$|\?)|login\/device\b|device(?:\/|$|\?))\S*/iu;
const URL_ACTION_CUE =
  /\b(?:open\s+(?:this|the|https?:)|visit\s+https?:|click\b|approve\b|sign[- ]?in\s+(?:at|with|here|using)\b|enter\s+(?:the\s+)?code\b|pass\s+(?:this|that|it|the\s+link)\b|relay\b|expires?\s+(?:in|within)\b)/iu;

/** Time-limited code, link, or sign-in artifact with an explicit countdown. */
const EXPIRY_PHRASE =
  /\b(?:expires?\s+(?:in|within)\s+(?:a\s+few\s+)?(?:\d+\s+)?(?:seconds?|secs?|minutes?|mins?|hours?|hrs?)|time[- ]limited)\b/iu;
const TIME_LIMITED_ARTIFACT = /\b(?:code|link|url|sign[- ]?in|login|otp|pin|claim|session)\b/iu;

const ACTION_VERBS =
  "(?:apply|add|run|update|change|approve|confirm|decide|check|send|pass|forward|relay|share|give|grant|enable|create|delete|merge|deploy|review|finish|paste|submit|open|provide|make|fix|set|unblock|handle|tell|ask|let)";

/** Direct request asking the Bot to relay something to the user or take an action now. */
const RELAY_REQUEST = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`\b(?:please\s+)?(?:pass|forward|relay|hand|share)\s+(?:this|that|it|the\s+(?:link|code|answer|message|update|summary|url|sign[- ]?in\s+link))\s+(?:on\s+)?to\s+(?:(?:[A-Z][a-z]+|the\s+user|him|her)\b|${name}${OWNER_NAME_END})`,
      "u",
    ),
);
const RELAY_REQUEST_LOWER = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`\b(?:please\s+)?(?:pass|forward|relay|hand|share)\s+(?:this|that|it|the\s+(?:link|code|answer|message|update|summary|url|sign[- ]?in\s+link))\s+(?:on\s+)?to\s+(?:(?:the\s+user|him|her)\b|${name}${OWNER_NAME_END})`,
      "iu",
    ),
);

const DIRECT_ACTION_REQUEST = new RegExp(
  `\\b(?:please|could\\s+you|can\\s+you|would\\s+you)\\s+${ACTION_VERBS}\\b`,
  "iu",
);

const SEND_ME_REQUEST =
  /\b(?:send|give|share)\s+me\s+(?:a|an|the|your)\s+(?:[\w-]+\s+){0,3}(?:token|key|code|secret|link|answer|decision|approval|permission|credentials?|password|url)\b/iu;

const EXTERNAL_NEED_NOUNS =
  "(?:grant|policy|token|key|secret|approval|decision|answer|confirmation|permission|input|help|sign[- ]?in|login|action)";
const EXTERNAL_CHANGE_NOUN =
  "(?:tailscale|policy|dns|firewall|account|auth|billing|permission|access|grant|admin)\\s+change";

/** Requests needing someone else's action or external change; excludes self-work like "I need a small code change". */
const EXPLICIT_NEED = ownerRegExp(
  (name) =>
    new RegExp(
      `\\b(?:(?:i|we)\\s+need\\s+(?:(?:you|${name}|the\\s+user)\\s+to\\b|(?:a|an|the|your|some)\\s+(?:${EXTERNAL_CHANGE_NOUN}\\b|(?:(?!to\\b)[\\w-]+\\s+){0,2}${EXTERNAL_NEED_NOUNS}\\b))|needs?\\s+(?:your|${name}'s|the\\s+user's)\\s+(?:(?!to\\b)[\\w-]+\\s+){0,2}(?:change|${EXTERNAL_NEED_NOUNS})\\b)`,
      "iu",
    ),
);

// Wake patterns end the owner's name with OWNER_NAME_END, not `\b`, so "Blocked on 林." and
// "Blocked on Avery (QA)." wake the Bot too.
const WORKER_BLOCKED = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`\b(?:(?:one\s+thing\s+)?blocks?\s+me|i(?:'m|\s+am)\s+blocked\s+(?:on|by)|blocked\s+on\s+(?:${name}${OWNER_NAME_END}|(?:you|your|the\s+user|approval|a\s+decision|permission|access|sign[- ]?in|login|policy)\b))`,
      "iu",
    ),
);

// The owner's name ends at the header's delimiter, not at a word boundary, so a name such as 林
// or "Avery (QA)" still ends a "Needs <name>:" header.
const NEEDS_SECTION_HEADER = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?(?:(?:blocker|blocked|needs?\s+(?:your|decision|approval|input)|decision\s+needed|action\s+needed)\b|needs?\s+${name})(?:\*\*)?\s*` +
        /[:—-]/u.source,
      "imu",
    ),
);

const ANSWER_DELIVERY = /\bhere(?:'s|\s+is)\s+the\s+answer\s+(?:to|for)\b/iu;

const ADDRESSED_DELIVERY_CUE = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`\b(?:here(?:'s|\s+is)\s+the\s+answer|(?:the\s+)?answer\s+(?:is|to|for)\b|is\s+ready\b|ready\s+for\b|for\s+${name}${OWNER_NAME_END}|needs?\s+your\b|waiting\s+on\s+you\b)`,
      "iu",
    ),
);

/**
 * Whether a still-working worker's reply needs its watching Bot to wake now rather than waiting
 * for the worker's end. Checks the explicit `NEEDS BOT:` signal first, then direct questions,
 * time-limited auth links/codes, action or relay requests, blockers/decisions, and answers or
 * commands addressed directly to the Bot. Pure progress notes stay quiet.
 */
export function replyNeedsBot(raw: string, botName?: string): boolean {
  const text = raw.replace(FENCED_CODE_BLOCK, "");
  if (NEEDS_BOT_MARKER.test(text)) return true;
  const trimmedBot = botName?.trim();
  if (trimmedBot) {
    const escaped = escapeRegExp(trimmedBot);
    if (
      new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?NEEDS\\s+${escaped}\\b(?:\\*\\*)?\\s*:`, "imu").test(
        text,
      )
    )
      return true;
  }
  if (QUESTION_MARK.test(text)) return true;
  if ((LIVE_AUTH_URL.test(text) || BARE_AUTH_URL.test(text)) && URL_ACTION_CUE.test(text))
    return true;
  if (EXPIRY_PHRASE.test(text) && TIME_LIMITED_ARTIFACT.test(text)) return true;
  if (
    RELAY_REQUEST().test(text) ||
    RELAY_REQUEST_LOWER().test(text) ||
    DIRECT_ACTION_REQUEST.test(text) ||
    SEND_ME_REQUEST.test(text) ||
    EXPLICIT_NEED().test(text) ||
    WORKER_BLOCKED().test(text) ||
    NEEDS_SECTION_HEADER().test(text) ||
    ANSWER_DELIVERY.test(text)
  )
    return true;
  if (trimmedBot) {
    const escaped = escapeRegExp(trimmedBot);
    if (
      new RegExp(`^\\s*@?${escaped}[,:]\\s+${ACTION_VERBS}\\b`, "imu").test(text) ||
      (new RegExp(`^\\s*@?${escaped}[,:]\\s+`, "imu").test(text) &&
        ADDRESSED_DELIVERY_CUE().test(text))
    )
      return true;
  }
  return false;
}

/**
 * A reply from a worker that is still working wakes no Bot turn unless it needs the Bot: the Bot
 * reads it with the worker's end. A peer that does not say whether it needs the Bot still wakes.
 */
export const isQuietProgressReply = (reply: WorkerReply) => reply.asks === false;

function replyFrom(
  trigger: OrchestrationV2ConversationMessage | undefined,
  fromWatcher: (message: OrchestrationV2ConversationMessage) => boolean,
): WorkerReplyOrigin | undefined {
  if (trigger?.role !== "user" || trigger.notification || trigger.delegatedCompletion)
    return undefined;
  return fromWatcher(trigger) ? "watcher" : nukoIsJulioMessage(trigger) ? "julio" : undefined;
}

const isAutonomousTrigger = (trigger: OrchestrationV2ConversationMessage | undefined) =>
  trigger?.role === "user" && Boolean(trigger.notification || trigger.delegatedCompletion);

const writtenReplies = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
  messages.filter(
    (message) => message.role === "assistant" && !message.streaming && message.text.trim() !== "",
  );

const replyCacheKey = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);
const encodeCandidates = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(RunIdSchema)));
const unreadableReplies = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not read the worker’s replies.",
  });

// The home cursor can be pinned behind an active older run. Cache the current window per watcher.
type PeerReply = { readonly origin: WorkerReplyOrigin; readonly asks: boolean };
const peerClassifications = new WeakMap<
  SqlClient,
  Map<string, ReadonlyMap<string, PeerReply | null>>
>();

export const nukoWorkerReplyFields = Effect.fn("Nuko.workerReplies")(function* (
  scope: McpInvocationScope,
  input: OrchestratorMcpThreadReadInput,
  recentRuns: ReadonlyArray<OrchestratorMcpThreadRun>,
) {
  const watcher = scope.client?.senderThread;
  const after = input.nukoWatchAfter;
  if (watcher === undefined || after === undefined) return {};
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient));
  if (sql === undefined) return {};
  const classified = peerClassifications.get(sql) ?? new Map();
  peerClassifications.set(sql, classified);
  const completed = recentRuns.filter(
    (run) => run.status === "completed" && run.completedAt !== null,
  );
  const candidates = completed.filter((run) => run.ordinal > after);
  if (candidates.length === 0) return {};
  const key = replyCacheKey(
    watcher.environmentId,
    watcher.threadId,
    watcher.title ?? "",
    input.threadId,
  );
  const previous = classified.get(key);
  const known = new Map(
    completed.flatMap(({ runId }) => {
      const value = previous?.get(runId);
      return value === undefined ? [] : [[runId, value] as const];
    }),
  );
  const unseen = candidates.filter(({ runId }) => !known.has(runId)).map(({ runId }) => runId);
  if (unseen.length > 0) {
    const encoded = yield* encodeCandidates(unseen).pipe(Effect.mapError(unreadableReplies));
    // Autonomous runs (subagent completions, notifications) wake only the linked Bot that owns
    // this worker, never a remote manual observer watching another Bot's or a local worker.
    const [ownerRow] = yield* sql<{
      readonly ownerBotThreadId: string | null;
      readonly ownerEnvironmentId: string | null;
      readonly localOwnerId: string | null;
    }>`
        SELECT
          COALESCE(
            json_extract(thread.payload_json, '$.linkOrigin.nukoBotThreadId'),
            CASE
              WHEN json_extract(launch.payload_json, '$.linkedSender.nukoBotTurn') IS NOT NULL
                OR json_extract(launch.payload_json, '$.linkedSender.nukoBot') IS NOT NULL
                OR json_extract(launch.payload_json, '$.linkedSender.nukoBotTurnNote') IS NOT NULL
              THEN json_extract(launch.payload_json, '$.linkedSender.threadId')
              ELSE NULL
            END
          ) AS ownerBotThreadId,
          COALESCE(
            json_extract(thread.payload_json, '$.linkOrigin.nukoOriginEnvironmentId'),
            json_extract(launch.payload_json, '$.linkedSender.environmentId')
          ) AS ownerEnvironmentId,
          json_extract(thread.payload_json, '$.groupedUnderThreadId') AS localOwnerId
        FROM orchestration_v2_projection_threads AS thread
        LEFT JOIN orchestration_v2_projection_messages AS launch
          ON launch.thread_id = thread.thread_id AND launch.message_id = thread.thread_id
        WHERE thread.thread_id = ${input.threadId}
        LIMIT 1
      `.pipe(Effect.mapError(unreadableReplies));
    const watcherMayReceiveAutonomous =
      ownerRow?.localOwnerId == null &&
      ownerRow?.ownerBotThreadId === watcher.threadId &&
      ownerRow.ownerEnvironmentId === watcher.environmentId;
    // Keep message text on the peer. Classify every unseen qualifying run so an actionable reply
    // cannot be shadowed by a later quiet progress run in the same poll window.
    const rows = yield* sql<{
      readonly runId: string;
      readonly kind: "watcher" | "julio" | "autonomous";
      readonly text: string | null;
    }>`
        SELECT run.run_id AS runId,
          CASE
            WHEN json_extract(starter.payload_json, '$.notification') IS NOT NULL
              OR json_extract(starter.payload_json, '$.delegatedCompletion') IS NOT NULL
              THEN 'autonomous'
            WHEN json_extract(starter.payload_json, '$.linkedSender.threadId') = ${watcher.threadId}
              THEN 'watcher'
            ELSE 'julio'
          END AS kind,
          json_extract(answer.payload_json, '$.text') AS text
        FROM json_each(${encoded}) AS candidate
        JOIN orchestration_v2_projection_runs AS run ON run.run_id = candidate.value
        JOIN orchestration_v2_projection_messages AS starter
          ON starter.message_id = json_extract(run.payload_json, '$.userMessageId')
        JOIN orchestration_v2_projection_messages AS answer
          ON answer.run_id = run.run_id
          AND answer.thread_id = starter.thread_id
          AND answer.role = 'assistant'
          AND answer.streaming = 0
          AND trim(json_extract(answer.payload_json, '$.text'), char(9, 10, 11, 12, 13, 32)) <> ''
        WHERE run.thread_id = ${input.threadId} AND run.status = 'completed'
          AND starter.thread_id = run.thread_id AND starter.role = 'user'
          AND (
            (
              json_extract(starter.payload_json, '$.notification') IS NULL
              AND json_extract(starter.payload_json, '$.delegatedCompletion') IS NULL
              AND (
                (json_extract(starter.payload_json, '$.linkedSender.threadId') = ${watcher.threadId}
                  AND json_extract(starter.payload_json, '$.linkedSender.environmentId') = ${watcher.environmentId})
                OR (json_extract(starter.payload_json, '$.createdBy') = 'user'
                  AND json_extract(starter.payload_json, '$.creationSource') <> 'server'
                  AND json_extract(starter.payload_json, '$.senderThreadId') IS NULL
                  AND json_extract(starter.payload_json, '$.linkedSender') IS NULL
                  AND json_extract(starter.payload_json, '$.scheduledTaskId') IS NULL
                  AND json_extract(starter.payload_json, '$.context.guest') IS NULL)
              )
            )
            OR (
              ${watcherMayReceiveAutonomous ? 1 : 0} = 1
              AND (
                json_extract(starter.payload_json, '$.notification') IS NOT NULL
                OR json_extract(starter.payload_json, '$.delegatedCompletion') IS NOT NULL
              )
            )
          )
      `.pipe(Effect.mapError(unreadableReplies));
    const grouped = new Map<
      string,
      { readonly kind: "watcher" | "julio" | "autonomous"; readonly texts: Array<string> }
    >();
    for (const row of rows) {
      const existing = grouped.get(row.runId);
      if (existing === undefined) {
        grouped.set(row.runId, { kind: row.kind, texts: [row.text ?? ""] });
      } else {
        existing.texts.push(row.text ?? "");
      }
    }
    for (const runId of unseen) {
      const entry = grouped.get(runId);
      if (entry === undefined) {
        known.set(runId, null);
        continue;
      }
      const asks = entry.texts.some((text) => replyNeedsBot(text, watcher.title));
      if (entry.kind === "autonomous") {
        // Pure progress on a subagent/notification turn stays invisible; only Bot-needed replies wake.
        known.set(runId, asks ? { origin: "watcher", asks: true } : null);
      } else {
        known.set(runId, { origin: entry.kind, asks });
      }
    }
  }
  classified.delete(key);
  classified.set(key, known);
  if (classified.size > 256) classified.delete(classified.keys().next().value!);
  const ordered = candidates.toSorted((left, right) => right.ordinal - left.ordinal);
  const annotatedIds = new Set(
    ordered.filter(({ runId }) => known.get(runId)?.asks === true).map(({ runId }) => runId),
  );
  // Keep the newest quiet direct reply alongside any actionable runs so end-wake folding
  // is not lost when both arrive in the same poll window.
  const newestQuiet = ordered.find(({ runId }) => known.get(runId)?.asks === false);
  if (newestQuiet !== undefined) annotatedIds.add(newestQuiet.runId);
  if (annotatedIds.size === 0) return {};
  return {
    recentRuns: recentRuns.map((run) => {
      if (!annotatedIds.has(run.runId)) return run;
      const found = known.get(run.runId);
      return found == null
        ? run
        : { ...run, nukoReplyOrigin: found.origin, nukoReplyAsks: found.asks };
    }),
  };
});

export const localWorkerReply = Effect.fn("Nuko.localWorkerReply")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
  watchers: ReadonlySet<ThreadId>,
  options?: {
    readonly ownerId?: ThreadId | undefined;
    readonly watcherNames?: ReadonlyMap<ThreadId, string> | undefined;
  },
) {
  const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
    runIds: [runId],
    messageRunIds: [runId],
    messageRoles: ["user"],
  });
  const run = runs[0];
  if (run?.completedAt == null) return undefined;
  const trigger = messages.find((message) => message.id === run.userMessageId);
  const sender = trigger?.senderThreadId;
  const autonomous = isAutonomousTrigger(trigger);
  const directOrigin = autonomous
    ? undefined
    : replyFrom(trigger, () => sender !== undefined && watchers.has(sender));
  if (!autonomous && directOrigin === undefined) return undefined;
  const answer = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  });
  const written = writtenReplies(answer.messages);
  if (written.length === 0) return undefined;
  const asksFor = (botName?: string) =>
    written.some((message) => replyNeedsBot(message.text, botName));
  const targetBotId = sender ?? options?.ownerId;
  const botName =
    targetBotId !== undefined
      ? options?.watcherNames?.get(targetBotId)
      : options?.watcherNames?.size === 1
        ? [...options.watcherNames.values()][0]
        : undefined;
  const asks = asksFor(botName);
  if (autonomous) {
    if (!asks) return undefined;
    return {
      runId,
      ordinal: run.ordinal,
      completedAt: DateTime.formatIso(run.completedAt),
      origin: "watcher" as const,
      asks: true,
      sender: options?.ownerId,
      asksFor,
    };
  }
  return {
    runId,
    ordinal: run.ordinal,
    completedAt: DateTime.formatIso(run.completedAt),
    origin: directOrigin!,
    asks,
    sender,
    asksFor,
  };
});

/** Whether a finished run's written reply asks something. */
export const nukoRunAsks = Effect.fn("Nuko.runAsks")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
) {
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  });
  return writtenReplies(messages).some((message) =>
    QUESTION_MARK.test(message.text.replace(FENCED_CODE_BLOCK, "")),
  );
});

export const replyOriginText = (origin: WorkerReplyOrigin) =>
  origin === "watcher"
    ? "It replied to your message."
    : `It replied to a message ${ownerWords().name} typed in the worker’s thread.`;

export function workerReplyUpdate(
  thread: Pick<OrchestratorMcpThreadDetail, "pendingBackgroundTasks">,
  worker: string,
) {
  const waits = new Set<string>();
  for (const task of thread.pendingBackgroundTasks ?? []) {
    if (!backgroundWorkHoldsCompletion([task])) continue;
    waits.add(
      isPullRequestWatchTask(task)
        ? "a pull request watch"
        : task.kind === "subagent"
          ? "a delegated task"
          : task.kind === "command"
            ? "a background command"
            : task.kind === "monitor"
              ? "a monitor"
              : "a background task",
    );
  }
  const reason =
    waits.size === 0 ? "" : ` It is waiting on ${new Intl.ListFormat("en").format(waits)}.`;
  return `${worker} replied and is still working.${reason}`;
}

export const workerReplyGuidance = () =>
  renderOwnerText(
    "If this answers something {{owner}} is waiting for, tell {{them}} the answer and say the worker is still working. Keep the work open and leave it unreported.",
  );

export function foldedWorkerReply(reply: WorkerReply) {
  const owner = ownerWords();
  return `Earlier reply in run ${reply.ordinal}. ${replyOriginText(reply.origin)} Read that reply and tell ${owner.name} the answer if ${owner.they} ${owner.verb("is", "are")} waiting for it.`;
}
