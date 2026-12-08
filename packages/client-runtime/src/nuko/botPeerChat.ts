import {
  type BotAvatarChoice,
  type EnvironmentId,
  isBotChatMessage,
  isBotPeerMessage,
  nukoLinkedBotIdentity,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";

/** Identifies the other Bot or thread in a Bot-to-Bot / peer conversation. */
export interface NukoPeerRef {
  /** Stable key grouping local and cross-machine traffic for the same peer. */
  readonly key: string;
  readonly threadId: ThreadId;
  /** Set when the peer lives on a linked machine (different from this Bot's home environment). */
  readonly environmentId?: EnvironmentId | undefined;
  readonly name?: string | undefined;
  readonly avatar?: BotAvatarChoice | null | undefined;
  /** True when metadata already confirms the peer is a Bot (e.g. handoff or linked nukoBot). */
  readonly isBot?: boolean | undefined;
}

export type NukoPeerMessageDirection = "from-peer" | "to-peer";

/** One message inside a Bot's separate Bot-to-Bot channel. */
export interface NukoPeerChatMessage {
  readonly id: string;
  readonly peer: NukoPeerRef;
  readonly direction: NukoPeerMessageDirection;
  readonly text: string;
  readonly createdAt: string;
  readonly runId: string | null;
  readonly kind: "incoming" | "handoff" | "reply";
}

/**
 * Compact marker shown in the main human chat timeline where a contiguous Bot-to-Bot exchange
 * with one peer happened; clicking/tapping it opens the Bot-to-Bot channel at `anchorMessageId`.
 */
export interface NukoPeerChatMarker {
  readonly id: string;
  readonly peer: NukoPeerRef;
  readonly createdAt: string;
  readonly lastAt: string;
  readonly messageCount: number;
  readonly sentCount: number;
  readonly receivedCount: number;
  readonly anchorMessageId: string;
  readonly preview: string;
}

/** All Bot-to-Bot messages with a single peer, ordered chronologically. */
export interface NukoPeerConversation {
  readonly peer: NukoPeerRef;
  readonly messages: ReadonlyArray<NukoPeerChatMessage>;
  readonly lastAt: string;
}

/** Normalized timeline entry shape consumed by `nukoExtractPeerChat` across web and mobile. */
export type NukoPeerScanEntry =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly messageId: string;
      readonly runId: string | null;
      readonly text: string;
      readonly createdAt: string;
      readonly createdBy: string;
      readonly scheduledTaskId?: string | undefined;
      readonly senderThreadId?: ThreadId | undefined;
      readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
      readonly inputIntent?: string | undefined;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly runId: string | null;
      readonly text: string;
      readonly createdAt: string;
      readonly streaming?: boolean | undefined;
      readonly status?: string | undefined;
      readonly phase?: string | undefined;
      readonly delivery?: string | undefined;
    }
  | {
      readonly kind: "handoff";
      readonly id: string;
      readonly runId: string | null;
      readonly threadId: ThreadId;
      readonly environmentId?: EnvironmentId | undefined;
      readonly name: string;
      readonly text: string;
      readonly createdAt: string;
    }
  | {
      readonly kind: "work";
      readonly runId?: string | null | undefined;
    };

export interface NukoPeerChatExtraction {
  /** Entry ids of incoming peer user messages (moved out of main chat). */
  readonly peerMessageIds: ReadonlySet<string>;
  /** Entry ids of outbound Bot handoff tool events (moved out of main chat). */
  readonly peerHandoffIds: ReadonlySet<string>;
  /** Run ids that an incoming peer message started or joined. */
  readonly peerRunIds: ReadonlySet<string>;
  /** Run ids with peer traffic and NO human chat message (keeps peer-only noise out of main chat). */
  readonly peerOnlyRunIds: ReadonlySet<string>;
  /** Mid-run completed replies that directly answered a human message before the next input. */
  readonly humanAnsweredReplyIds: ReadonlySet<string>;
  /** Settled-run final replies whose run ended owned by a human message (or known human chat run). */
  readonly humanFinalReplyIds: ReadonlySet<string>;
  /** Maps any moved entry id (incoming message, outbound handoff, or peer reply) to its message. */
  readonly entryPeerMessage: ReadonlyMap<string, NukoPeerChatMessage>;
  /** All peer conversations in this Bot's loaded timeline, most recently active first. */
  readonly conversations: ReadonlyArray<NukoPeerConversation>;
}

const BOT_ANSWER_PREFIX =
  /^[^\r\n]+'s answer to your message(?:, cut at \d+ characters \([^)]+\))?:\r?\n\r?\n([\s\S]+)$/;

/**
 * Strips the automatic `replyToSender` wrapper (`"<Bot>'s answer to your message:\n\n..."`) when
 * displaying inside the Bot-to-Bot channel, where the sender's name and avatar already head the row.
 */
export function nukoStripBotAnswerPrefix(text: string): string {
  const match = BOT_ANSWER_PREFIX.exec(text);
  if (match === null) return text;
  const body = match[1]!;
  return body.trim() === "" ? text : body;
}

/** Reads the full outbound message text from a `t3_bot_message`/`t3_thread_send` tool item when present. */
export function nukoOutboundHandoffText(
  item: OrchestrationV2TurnItem | undefined,
  fallbackText: string,
): string {
  if (item?.type === "dynamic_tool" && typeof item.input === "object" && item.input !== null) {
    const raw = (item.input as { readonly message?: unknown }).message;
    if (typeof raw === "string" && raw.trim() !== "") return raw;
  }
  return fallbackText;
}

/** Stable key for a peer thread across local and linked sends. */
export function nukoPeerKey(
  threadId: ThreadId,
  environmentId?: EnvironmentId,
  homeEnvironmentId?: EnvironmentId,
): string {
  const remoteEnv =
    environmentId !== undefined && environmentId !== homeEnvironmentId ? environmentId : undefined;
  return remoteEnv === undefined ? String(threadId) : `${remoteEnv}:${threadId}`;
}

function mergePeerRef(existing: NukoPeerRef | undefined, incoming: NukoPeerRef): NukoPeerRef {
  if (existing === undefined) return incoming;
  return {
    key: existing.key,
    threadId: existing.threadId,
    environmentId: existing.environmentId ?? incoming.environmentId,
    name: incoming.name || existing.name,
    avatar: incoming.avatar ?? existing.avatar,
    isBot: existing.isBot === true || incoming.isBot === true ? true : undefined,
  };
}

function oneLinePreview(text: string): string {
  const line = text
    .split(/\r?\n/)
    .find((candidate) => candidate.trim() !== "")
    ?.trim();
  if (line === undefined) return "";
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

type RunReplyOwner =
  | { readonly kind: "human" }
  | { readonly kind: "setup" }
  | { readonly kind: "peer"; readonly peerKey: string }
  | { readonly kind: "other" };

function isEligibleAnswer(
  entry: Extract<NukoPeerScanEntry, { readonly kind: "assistant" }>,
): boolean {
  return (
    entry.text.trim() !== "" &&
    entry.streaming !== true &&
    (entry.status === undefined || entry.status === "completed") &&
    (entry.phase === undefined || entry.phase === "final_answer") &&
    entry.delivery !== "async"
  );
}

/**
 * Extracts all Bot-to-Bot / peer traffic from a Bot's ordered timeline entries and attributes
 * every assistant reply to the exact input (human vs peer) it answered, so both web and mobile
 * drive main chat and the Bot-to-Bot channel from one shared classifier.
 */
export function nukoExtractPeerChat(
  entries: ReadonlyArray<NukoPeerScanEntry>,
  options: {
    readonly activeRunId: string | null;
    readonly homeEnvironmentId?: EnvironmentId | undefined;
    readonly knownHumanChatRunIds?: ReadonlySet<string> | undefined;
    readonly setupPromptId?: string | undefined;
  },
): NukoPeerChatExtraction {
  const humanChatRunIds = new Set<string>(options.knownHumanChatRunIds);
  const peerRunIds = new Set<string>();
  const peerMessageIds = new Set<string>();
  const peerHandoffIds = new Set<string>();
  const peersByKey = new Map<string, NukoPeerRef>();
  const runHasPhaseLabel = new Set<string>();

  const registerPeer = (candidate: NukoPeerRef): NukoPeerRef => {
    const merged = mergePeerRef(peersByKey.get(candidate.key), candidate);
    peersByKey.set(merged.key, merged);
    return merged;
  };

  // First pass: collect run ownership metadata and whether each run has provider phase labels.
  const peerKeyByEntryId = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind === "user") {
      const msg = {
        id: entry.messageId,
        createdBy: entry.createdBy,
        scheduledTaskId: entry.scheduledTaskId,
        senderThreadId: entry.senderThreadId,
        linkedSender: entry.linkedSender,
      };
      if (isBotPeerMessage(msg)) {
        peerMessageIds.add(entry.id);
        if (entry.runId !== null) peerRunIds.add(entry.runId);
        const linked = entry.linkedSender;
        const linkedBot = linked ? nukoLinkedBotIdentity(linked) : null;
        const threadId = linked?.threadId ?? entry.senderThreadId!;
        const rawEnv = linked?.environmentId;
        const environmentId =
          rawEnv !== undefined && rawEnv !== options.homeEnvironmentId ? rawEnv : undefined;
        const key = nukoPeerKey(threadId, environmentId, options.homeEnvironmentId);
        registerPeer({
          key,
          threadId,
          environmentId,
          name: linkedBot?.name ?? linked?.title.trim() ?? undefined,
          avatar: linkedBot?.avatar,
          isBot: linkedBot !== null ? true : undefined,
        });
        peerKeyByEntryId.set(entry.id, key);
      } else if (entry.id === options.setupPromptId || isBotChatMessage(msg)) {
        if (entry.runId !== null) humanChatRunIds.add(entry.runId);
      }
    } else if (entry.kind === "handoff") {
      peerHandoffIds.add(entry.id);
      const environmentId =
        entry.environmentId !== undefined && entry.environmentId !== options.homeEnvironmentId
          ? entry.environmentId
          : undefined;
      const key = nukoPeerKey(entry.threadId, environmentId, options.homeEnvironmentId);
      registerPeer({
        key,
        threadId: entry.threadId,
        environmentId,
        name: entry.name.trim() || undefined,
        isBot: true,
      });
      peerKeyByEntryId.set(entry.id, key);
    } else if (entry.kind === "assistant") {
      if (entry.runId !== null && entry.phase !== undefined) {
        runHasPhaseLabel.add(entry.runId);
      }
    }
  }

  const peerOnlyRunIds = new Set<string>();
  for (const runId of peerRunIds) {
    if (!humanChatRunIds.has(runId)) peerOnlyRunIds.add(runId);
  }

  // Second pass: walk entries chronologically and assign each reply to the active input owner.
  const ownerByRun = new Map<string, RunReplyOwner>();
  const pendingAnswerByRun = new Map<
    string,
    {
      readonly id: string;
      readonly owner:
        | { readonly kind: "human" }
        | { readonly kind: "peer"; readonly peerKey: string };
    }
  >();
  const lastHumanCandidateByRun = new Map<string, string>();
  const lastPeerCandidateByRun = new Map<
    string,
    {
      readonly id: string;
      readonly peerKey: string;
      readonly followedByWork: boolean;
    }
  >();

  const humanAnsweredReplyIds = new Set<string>();
  const peerReplyPeerById = new Map<string, string>();

  const getOwner = (runId: string): RunReplyOwner => {
    const existing = ownerByRun.get(runId);
    if (existing !== undefined) return existing;
    // Windowed history can start mid-turn above the loaded starter; treat clipped runs like setup
    // so only a settled final reply (never pre-steer text) can appear in main chat.
    if (options.knownHumanChatRunIds?.has(runId) === true) return { kind: "setup" };
    return { kind: "other" };
  };

  const noteWork = (runId: string | null | undefined) => {
    if (runId == null) {
      pendingAnswerByRun.clear();
      for (const [key, candidate] of lastPeerCandidateByRun) {
        lastPeerCandidateByRun.set(key, { ...candidate, followedByWork: true });
      }
      return;
    }
    pendingAnswerByRun.delete(runId);
    const peerCandidate = lastPeerCandidateByRun.get(runId);
    if (peerCandidate !== undefined) {
      lastPeerCandidateByRun.set(runId, { ...peerCandidate, followedByWork: true });
    }
  };

  for (const entry of entries) {
    if (entry.kind === "user") {
      const runId = entry.runId;
      if (runId !== null) {
        const pending = pendingAnswerByRun.get(runId);
        if (pending !== undefined) {
          if (pending.owner.kind === "human") {
            humanAnsweredReplyIds.add(pending.id);
          } else {
            peerReplyPeerById.set(pending.id, pending.owner.peerKey);
          }
          pendingAnswerByRun.delete(runId);
        }
        const peerKey = peerKeyByEntryId.get(entry.id);
        if (peerKey !== undefined) {
          ownerByRun.set(runId, { kind: "peer", peerKey });
        } else if (
          isBotChatMessage({
            id: entry.messageId,
            createdBy: entry.createdBy,
            scheduledTaskId: entry.scheduledTaskId,
            senderThreadId: entry.senderThreadId,
            linkedSender: entry.linkedSender,
          })
        ) {
          ownerByRun.set(runId, { kind: "human" });
        } else if (entry.id === options.setupPromptId) {
          ownerByRun.set(runId, { kind: "setup" });
        } else if (!ownerByRun.has(runId)) {
          ownerByRun.set(runId, { kind: "other" });
        }
        lastPeerCandidateByRun.delete(runId);
      }
    } else if (entry.kind === "handoff") {
      noteWork(entry.runId);
    } else if (entry.kind === "work") {
      noteWork(entry.runId);
    } else if (entry.kind === "assistant") {
      if (entry.text.trim() === "" || entry.runId === null) continue;
      const runId = entry.runId;
      const owner = getOwner(runId);
      const eligible = isEligibleAnswer(entry);
      if (owner.kind === "human") {
        lastHumanCandidateByRun.set(runId, entry.id);
        if (eligible) {
          pendingAnswerByRun.set(runId, { id: entry.id, owner });
        } else {
          pendingAnswerByRun.delete(runId);
        }
      } else if (owner.kind === "setup") {
        // Setup prompts are detected by position (which a windowed history can confuse with an
        // internal wake), so they only contribute a settled-run final reply, never mid-turn answers.
        lastHumanCandidateByRun.set(runId, entry.id);
        pendingAnswerByRun.delete(runId);
      } else if (owner.kind === "peer") {
        if (eligible) {
          pendingAnswerByRun.set(runId, { id: entry.id, owner });
          lastPeerCandidateByRun.set(runId, {
            id: entry.id,
            peerKey: owner.peerKey,
            followedByWork: false,
          });
        } else {
          pendingAnswerByRun.delete(runId);
        }
      } else {
        pendingAnswerByRun.delete(runId);
      }
    }
  }

  // Final replies of settled runs belong to whoever owns the run at settlement.
  const humanFinalReplyIds = new Set<string>();
  const allSeenRunIds = new Set<string>([
    ...ownerByRun.keys(),
    ...lastHumanCandidateByRun.keys(),
    ...lastPeerCandidateByRun.keys(),
  ]);
  for (const runId of allSeenRunIds) {
    if (runId === options.activeRunId) continue;
    const owner = getOwner(runId);
    if (owner.kind === "human" || owner.kind === "setup") {
      const finalId = lastHumanCandidateByRun.get(runId);
      if (finalId !== undefined && !peerReplyPeerById.has(finalId)) {
        humanFinalReplyIds.add(finalId);
      }
    } else if (owner.kind === "peer") {
      const candidate = lastPeerCandidateByRun.get(runId);
      if (candidate === undefined) continue;
      // Mirror server replyToSender.ts: in an unlabelled turn, text followed by tool work is
      // commentary rather than a delivered final answer.
      if (!runHasPhaseLabel.has(runId) && candidate.followedByWork) continue;
      peerReplyPeerById.set(candidate.id, candidate.peerKey);
    }
  }

  const rawMessages: Array<{ readonly entryId: string; readonly msg: NukoPeerChatMessage }> = [];
  for (const entry of entries) {
    if (entry.kind === "user" && peerMessageIds.has(entry.id)) {
      const peerKey = peerKeyByEntryId.get(entry.id);
      const peer = peerKey === undefined ? undefined : peersByKey.get(peerKey);
      if (peer === undefined) continue;
      rawMessages.push({
        entryId: entry.id,
        msg: {
          id: entry.id,
          peer,
          direction: "from-peer",
          text: nukoStripBotAnswerPrefix(entry.text),
          createdAt: entry.createdAt,
          runId: entry.runId,
          kind: "incoming",
        },
      });
    } else if (entry.kind === "handoff") {
      const peerKey = peerKeyByEntryId.get(entry.id);
      const peer = peerKey === undefined ? undefined : peersByKey.get(peerKey);
      if (peer === undefined) continue;
      rawMessages.push({
        entryId: entry.id,
        msg: {
          id: entry.id,
          peer,
          direction: "to-peer",
          text: entry.text,
          createdAt: entry.createdAt,
          runId: entry.runId,
          kind: "handoff",
        },
      });
    } else if (entry.kind === "assistant") {
      const peerKey = peerReplyPeerById.get(entry.id);
      const peer = peerKey === undefined ? undefined : peersByKey.get(peerKey);
      if (peer === undefined) continue;
      rawMessages.push({
        entryId: entry.id,
        msg: {
          id: entry.id,
          peer,
          direction: "to-peer",
          text: entry.text,
          createdAt: entry.createdAt,
          runId: entry.runId,
          kind: "reply",
        },
      });
    }
  }

  const entryPeerMessage = new Map<string, NukoPeerChatMessage>();
  const messagesByPeer = new Map<string, NukoPeerChatMessage[]>();
  for (const { entryId, msg } of rawMessages) {
    // Re-attach the richest peer metadata collected across the whole timeline.
    const enriched: NukoPeerChatMessage = {
      ...msg,
      peer: peersByKey.get(msg.peer.key) ?? msg.peer,
    };
    entryPeerMessage.set(entryId, enriched);
    const list = messagesByPeer.get(enriched.peer.key);
    if (list === undefined) messagesByPeer.set(enriched.peer.key, [enriched]);
    else list.push(enriched);
  }

  const conversations: NukoPeerConversation[] = [];
  for (const [key, messages] of messagesByPeer) {
    const peer = peersByKey.get(key) ?? messages[0]!.peer;
    const lastAt = messages.at(-1)?.createdAt ?? "";
    conversations.push({ peer, messages, lastAt });
  }
  conversations.sort((left, right) => {
    const delta = Date.parse(right.lastAt) - Date.parse(left.lastAt);
    return Number.isNaN(delta) || delta === 0 ? left.peer.key.localeCompare(right.peer.key) : delta;
  });

  return {
    peerMessageIds,
    peerHandoffIds,
    peerRunIds,
    peerOnlyRunIds,
    humanAnsweredReplyIds,
    humanFinalReplyIds,
    entryPeerMessage,
    conversations,
  };
}

/**
 * Buffers consecutive Bot-to-Bot messages between two human main-chat rows and flushes ONE compact
 * marker per peer, so interleaved Bot exchanges stay a single quiet line per colleague.
 */
export function createPeerGapBuffer() {
  const pending = new Map<string, NukoPeerChatMarker>();
  return {
    add(message: NukoPeerChatMessage) {
      const existing = pending.get(message.peer.key);
      const sentInc = message.direction === "to-peer" ? 1 : 0;
      const receivedInc = message.direction === "from-peer" ? 1 : 0;
      const preview = oneLinePreview(message.text);
      if (existing === undefined) {
        pending.set(message.peer.key, {
          id: `nuko-peer-chat:${message.id}`,
          peer: message.peer,
          createdAt: message.createdAt,
          lastAt: message.createdAt,
          messageCount: 1,
          sentCount: sentInc,
          receivedCount: receivedInc,
          anchorMessageId: message.id,
          preview,
        });
      } else {
        pending.set(message.peer.key, {
          ...existing,
          peer: message.peer,
          lastAt: message.createdAt,
          messageCount: existing.messageCount + 1,
          sentCount: existing.sentCount + sentInc,
          receivedCount: existing.receivedCount + receivedInc,
          preview: preview || existing.preview,
        });
      }
    },
    flush(): NukoPeerChatMarker[] {
      if (pending.size === 0) return [];
      const markers = [...pending.values()];
      pending.clear();
      return markers;
    },
  };
}

/** Structural equality check for row memoization in timelines and feeds. */
export function nukoSamePeerChatMarker(a: NukoPeerChatMarker, b: NukoPeerChatMarker): boolean {
  return (
    a.id === b.id &&
    a.peer.key === b.peer.key &&
    a.peer.name === b.peer.name &&
    a.peer.avatar?.shape === b.peer.avatar?.shape &&
    a.peer.avatar?.color === b.peer.avatar?.color &&
    a.peer.isBot === b.peer.isBot &&
    a.createdAt === b.createdAt &&
    a.lastAt === b.lastAt &&
    a.messageCount === b.messageCount &&
    a.sentCount === b.sentCount &&
    a.receivedCount === b.receivedCount &&
    a.anchorMessageId === b.anchorMessageId &&
    a.preview === b.preview
  );
}
