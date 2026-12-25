import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BotAvatarChoice,
  isBotChatMessage,
  isBotChatReplyInput,
  isBotPeerMessage,
  isBotTextWithoutContent,
  nukoLinkedBotIdentity,
  nukoPrivateUntilJoined,
} from "@t3tools/contracts/bots";
import {
  type NukoBotGroupMember,
  type NukoBotGroupMeta,
  nukoBotGroupKey,
  nukoBotGroupMemberKey,
} from "@t3tools/contracts/nuko/botGroupChat";
import type {
  OrchestrationV2LinkedSender,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/** Identifies the other Bot, thread, or named Bot group chat in the peer lane. */
export interface NukoPeerRef {
  /** Stable key grouping local and cross-machine traffic for the same peer or group. */
  readonly key: string;
  readonly threadId: ThreadId;
  /** Set when the peer lives on a linked machine (different from this Bot's home environment). */
  readonly environmentId?: EnvironmentId | undefined;
  readonly name?: string | undefined;
  readonly avatar?: BotAvatarChoice | null | undefined;
  /** True when metadata already confirms the peer is a Bot (e.g. handoff or linked nukoBot). */
  readonly isBot?: boolean | undefined;
  /** Set when this entry represents a named Bot-to-Bot group chat (`key === group:<groupId>`). */
  readonly groupId?: string | undefined;
  /** Known members of a group chat, used for stacked avatars and header member names. */
  readonly members?: ReadonlyArray<NukoBotGroupMember> | undefined;
}

export type NukoPeerMessageDirection = "from-peer" | "to-peer";

/** One message inside a Bot's separate Bot-to-Bot channel (1-on-1 or named group). */
export interface NukoPeerChatMessage {
  readonly id: string;
  readonly peer: NukoPeerRef;
  readonly direction: NukoPeerMessageDirection;
  readonly text: string;
  readonly createdAt: string;
  readonly runId: string | null;
  readonly kind: "incoming" | "handoff" | "reply";
  /** For group chat messages from another member, identifies which member Bot spoke. */
  readonly sender?: NukoBotGroupMember | undefined;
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
      readonly creationSource?: string | undefined;
      readonly idleCompaction?: string | undefined;
      readonly scheduledTaskId?: string | undefined;
      readonly senderThreadId?: ThreadId | undefined;
      readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
      readonly nukoBotGroup?: NukoBotGroupMeta | undefined;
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
      readonly kind: "group-outbound";
      readonly id: string;
      readonly runId: string | null;
      readonly groupId: string;
      readonly groupName: string;
      readonly members: ReadonlyArray<NukoBotGroupMember>;
      readonly text: string;
      readonly createdAt: string;
    }
  | {
      readonly kind: "group-passive";
      readonly id: string;
      readonly groupId: string;
      readonly groupName: string;
      readonly sender: NukoBotGroupMember;
      readonly members: ReadonlyArray<NukoBotGroupMember>;
      readonly text: string;
      readonly createdAt: string;
    }
  | {
      readonly kind: "sent-to-user";
      readonly runId: string | null;
      readonly text: string;
      readonly listOnly: boolean;
    }
  | {
      readonly kind: "work";
      readonly runId?: string | null | undefined;
      readonly bookkeeping?: boolean;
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

function mergeGroupMembers(
  existing: ReadonlyArray<NukoBotGroupMember> | undefined,
  incoming: ReadonlyArray<NukoBotGroupMember> | undefined,
): ReadonlyArray<NukoBotGroupMember> | undefined {
  if (existing === undefined) return incoming;
  if (incoming === undefined) return existing;
  const byKey = new Map<string, NukoBotGroupMember>();
  for (const member of existing) {
    byKey.set(nukoBotGroupMemberKey(member.threadId, member.environmentId), member);
  }
  for (const member of incoming) {
    const key = nukoBotGroupMemberKey(member.threadId, member.environmentId);
    const prev = byKey.get(key);
    byKey.set(
      key,
      prev === undefined
        ? member
        : {
            threadId: prev.threadId,
            environmentId: prev.environmentId ?? member.environmentId,
            name: member.name || prev.name,
            avatar: member.avatar ?? prev.avatar,
          },
    );
  }
  return [...byKey.values()];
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
    groupId: existing.groupId ?? incoming.groupId,
    members: mergeGroupMembers(existing.members, incoming.members),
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
  | { readonly kind: "group" }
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

export interface NukoAnsweredCard {
  readonly requestId: string;
  readonly runId: string | null;
  readonly responseMode?: "message" | undefined;
  readonly answerQueued?: true | undefined;
  readonly answeredAt: string;
}

export function nukoQueuedCardAnswerIds(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<string> {
  return new Set(
    rows.flatMap(({ item }) =>
      item.type === "user_message" &&
      item.inputIntent === "queued_turn" &&
      item.status === "pending" &&
      item.messageId.startsWith("async-answer:")
        ? [item.messageId]
        : [],
    ),
  );
}

export function nukoWithQueuedCardAnswer<Entry extends object>(
  entry: Entry,
  item: OrchestrationV2TurnItem,
  queuedAnswerIds: ReadonlySet<string>,
): Entry & { readonly nukoAnswerQueued?: true } {
  return item.type === "user_input_request" &&
    item.questionAnswer !== undefined &&
    queuedAnswerIds.has(`async-answer:${item.questionAnswer.requestId}`)
    ? { ...entry, nukoAnswerQueued: true }
    : entry;
}

export function nukoAnsweredCard(
  item: OrchestrationV2TurnItem,
  runId: string | null,
  createdAt: string,
  answerQueued?: true | undefined,
): NukoAnsweredCard | null {
  if (item.type !== "user_input_request" || item.questionAnswer === undefined) return null;
  return {
    requestId: item.questionAnswer.requestId,
    runId,
    responseMode: item.responseMode,
    answerQueued,
    answeredAt:
      item.responseMode === "message"
        ? DateTime.formatIso(item.completedAt ?? item.updatedAt)
        : createdAt,
  };
}

export function nukoProgressLine(
  entries: ReadonlyArray<NukoPeerScanEntry>,
  runId: string,
): string | undefined {
  const latest = entries.findLast(
    (entry) =>
      (entry.kind === "user" ||
        (entry.kind === "assistant" && !isBotTextWithoutContent(entry.text))) &&
      entry.runId === runId,
  );
  if (latest?.kind !== "assistant") return undefined;
  return latest.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}

export function nukoCardAnswerJoinsRun(
  card: Pick<NukoAnsweredCard, "requestId" | "responseMode" | "answerQueued">,
  answerMessageIds: ReadonlySet<string>,
): boolean {
  return (
    card.responseMode !== "message" ||
    (card.answerQueued !== true && !answerMessageIds.has(`async-answer:${card.requestId}`))
  );
}

export function nukoCardAnswerScan(answerMessageIds: ReadonlySet<string>) {
  const held: Array<Extract<NukoPeerScanEntry, { readonly kind: "user" }>> = [];
  return {
    add(result: NukoPeerScanEntry[], card: NukoAnsweredCard) {
      if (!nukoCardAnswerJoinsRun(card, answerMessageIds)) return;
      const answerId = `async-answer:${card.requestId}`;
      const join = {
        kind: "user" as const,
        id: answerId,
        messageId: answerId,
        runId: card.runId,
        text: "",
        createdAt: card.answeredAt,
        createdBy: "user",
      };
      if (card.responseMode === "message") {
        held.push(join);
        held.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      } else {
        result.push(join);
      }
    },
    release(result: NukoPeerScanEntry[], before?: string) {
      while (held.length > 0 && (before === undefined || held[0]!.createdAt <= before)) {
        result.push(held.shift()!);
      }
    },
  };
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
    readonly finalAnswerOnlyRunIds?: ReadonlySet<string> | undefined;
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
  const groupIncomingByEntryId = new Map<
    string,
    { readonly body: string; readonly sender: NukoBotGroupMember }
  >();
  for (const entry of entries) {
    if (entry.kind === "user") {
      const msg = {
        id: entry.messageId,
        createdBy: entry.createdBy,
        creationSource: entry.creationSource,
        idleCompaction: entry.idleCompaction,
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
        const groupMeta = entry.nukoBotGroup;
        if (groupMeta !== undefined) {
          const groupKey = nukoBotGroupKey(groupMeta.groupId);
          const senderEnv = rawEnv ?? options.homeEnvironmentId;
          const sender: NukoBotGroupMember = {
            threadId,
            ...(senderEnv === undefined ? {} : { environmentId: senderEnv }),
            name: linkedBot?.name ?? linked?.title.trim() ?? groupMeta.sender.name,
            avatar: linkedBot?.avatar ?? groupMeta.sender.avatar,
          };
          registerPeer({
            key: groupKey,
            threadId,
            name: groupMeta.groupName,
            isBot: true,
            groupId: groupMeta.groupId,
            members: groupMeta.members,
          });
          peerKeyByEntryId.set(entry.id, groupKey);
          groupIncomingByEntryId.set(entry.id, { body: entry.text, sender });
        } else {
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
        }
      }
      if (entry.id === options.setupPromptId || isBotChatReplyInput(msg)) {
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
    } else if (entry.kind === "group-outbound") {
      peerHandoffIds.add(entry.id);
      const groupKey = nukoBotGroupKey(entry.groupId);
      registerPeer({
        key: groupKey,
        threadId: entry.members[0]?.threadId ?? (entry.groupId as ThreadId),
        name: entry.groupName,
        isBot: true,
        groupId: entry.groupId,
        members: entry.members,
      });
      peerKeyByEntryId.set(entry.id, groupKey);
    } else if (entry.kind === "group-passive") {
      peerMessageIds.add(entry.id);
      const groupKey = nukoBotGroupKey(entry.groupId);
      registerPeer({
        key: groupKey,
        threadId: entry.sender.threadId,
        name: entry.groupName,
        isBot: true,
        groupId: entry.groupId,
        members: entry.members,
      });
      peerKeyByEntryId.set(entry.id, groupKey);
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
  const lastHumanFinalAnswerByRun = new Map<string, string>();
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
  const gaveFinalAnswerRunIds = new Set<string>();
  const commentaryIds = new Set<string>();
  const answeredBeforeJoinByRun = new Map<string, string>();
  const sentTextsByRun = new Map<string, Set<string>>();
  const lastTextByRun = new Map<
    string,
    { id: string; length: number; thenNoted: boolean; fullerIds: ReadonlyArray<string> }
  >();
  const finalAnswerOnly = (runId: string) => options.finalAnswerOnlyRunIds?.has(runId) === true;
  const wasPrivate = (runId: string) =>
    options.finalAnswerOnlyRunIds?.has(nukoPrivateUntilJoined(runId)) === true;
  const humanJoinedRunIds = new Set<string>();
  const finalAnswerByRun = new Map<
    string,
    { readonly id: string; readonly phase: string | undefined; readonly followedByWork: boolean }
  >();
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

  const closingTextByRun = new Map<string, string>();
  let latestRunId: string | null = null;
  const settledFinalAnswerId = (runId: string) => {
    const candidate = finalAnswerByRun.get(runId);
    if (candidate === undefined || peerReplyPeerById.has(candidate.id)) return undefined;
    const settled = runHasPhaseLabel.has(runId)
      ? candidate.phase === "final_answer" || closingTextByRun.get(runId) === candidate.id
      : !candidate.followedByWork;
    return settled ? candidate.id : undefined;
  };

  const noteWork = (runId: string | null | undefined, bookkeeping = false) => {
    if (runId == null) {
      if (latestRunId !== null) closingTextByRun.delete(latestRunId);
      lastTextByRun.clear();
      pendingAnswerByRun.clear();
      for (const [key, candidate] of lastPeerCandidateByRun) {
        lastPeerCandidateByRun.set(key, { ...candidate, followedByWork: true });
      }
      for (const [key, candidate] of finalAnswerByRun) {
        finalAnswerByRun.set(key, { ...candidate, followedByWork: true });
      }
      return;
    }
    const lastText = lastTextByRun.get(runId);
    if (!bookkeeping) lastTextByRun.delete(runId);
    else if (lastText !== undefined) lastText.thenNoted = true;
    pendingAnswerByRun.delete(runId);
    closingTextByRun.delete(runId);
    if (sentTextsByRun.has(runId) && commentaryIds.has(lastHumanCandidateByRun.get(runId) ?? "")) {
      const answered = answeredBeforeJoinByRun.get(runId);
      if (answered === undefined) lastHumanCandidateByRun.delete(runId);
      else lastHumanCandidateByRun.set(runId, answered);
    }
    const finalAnswer = finalAnswerByRun.get(runId);
    if (finalAnswer !== undefined) {
      finalAnswerByRun.set(runId, { ...finalAnswer, followedByWork: true });
    }
    const peerCandidate = lastPeerCandidateByRun.get(runId);
    if (peerCandidate !== undefined) {
      lastPeerCandidateByRun.set(runId, { ...peerCandidate, followedByWork: true });
    }
  };

  for (const entry of entries) {
    if ("runId" in entry) latestRunId = entry.runId ?? latestRunId;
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
        const answeredFinal = lastHumanFinalAnswerByRun.get(runId);
        if (answeredFinal !== undefined) humanAnsweredReplyIds.add(answeredFinal);
        for (const id of lastTextByRun.get(runId)?.fullerIds ?? []) humanAnsweredReplyIds.add(id);
        if (isBotChatReplyInput({ ...entry, id: entry.messageId })) {
          if (finalAnswerOnly(runId) && !humanJoinedRunIds.has(runId)) {
            const answerId = wasPrivate(runId) ? undefined : settledFinalAnswerId(runId);
            if (answerId === undefined) lastHumanCandidateByRun.delete(runId);
            else {
              lastHumanCandidateByRun.set(runId, answerId);
              answeredBeforeJoinByRun.set(runId, answerId);
            }
          }
          humanJoinedRunIds.add(runId);
          ownerByRun.set(runId, { kind: "human" });
          lastHumanFinalAnswerByRun.delete(runId);
          gaveFinalAnswerRunIds.delete(runId);
          if (isBotChatMessage(entry)) sentTextsByRun.delete(runId);
        } else if (peerKey !== undefined) {
          // Another Bot's message never takes a run of the human's chat over: its sender gets an
          // answer only through a tool, and the closing text is the human's.
          const showsFromItsStart =
            options.knownHumanChatRunIds?.has(runId) === true && !finalAnswerOnly(runId);
          if (ownerByRun.get(runId)?.kind !== "human") {
            ownerByRun.set(
              runId,
              showsFromItsStart
                ? { kind: "human" }
                : groupIncomingByEntryId.has(entry.id)
                  ? { kind: "group" }
                  : { kind: "peer", peerKey },
            );
          }
        } else if (entry.id === options.setupPromptId) {
          ownerByRun.set(runId, { kind: "setup" });
        } else if (!ownerByRun.has(runId)) {
          // A restart/usage-limit continuation of a human chat run carries a hidden server system
          // prompt, so keep the server-resolved human chat ownership instead of demoting to "other".
          if (
            options.knownHumanChatRunIds?.has(runId) === true &&
            entry.scheduledTaskId === undefined
          ) {
            ownerByRun.set(runId, { kind: "setup" });
          } else {
            ownerByRun.set(runId, { kind: "other" });
          }
        }
        lastPeerCandidateByRun.delete(runId);
        closingTextByRun.delete(runId);
      }
    } else if (entry.kind === "handoff" || entry.kind === "group-outbound") {
      noteWork(entry.runId);
    } else if (entry.kind === "group-passive") {
      continue;
    } else if (entry.kind === "sent-to-user" && entry.listOnly) {
      const lastText = lastTextByRun.get(entry.runId ?? "");
      if (lastText !== undefined) lastText.thenNoted = true;
    } else if (entry.kind === "sent-to-user") {
      if (entry.runId !== null) {
        const sent = sentTextsByRun.get(entry.runId) ?? new Set();
        sentTextsByRun.set(entry.runId, sent.add(entry.text.trim()));
      }
      noteWork(entry.runId);
    } else if (entry.kind === "work") {
      noteWork(entry.runId, entry.bookkeeping);
    } else if (entry.kind === "assistant") {
      if (isBotTextWithoutContent(entry.text) || entry.runId === null) continue;
      const runId = entry.runId;
      const owner = getOwner(runId);
      const eligible = isEligibleAnswer(entry);
      if (eligible) closingTextByRun.set(runId, entry.id);
      else closingTextByRun.delete(runId);
      const showsToOwner =
        owner.kind === "human" || owner.kind === "setup" || finalAnswerOnly(runId);
      if (showsToOwner && sentTextsByRun.get(runId)?.has(entry.text.trim())) continue;
      if (
        eligible &&
        finalAnswerOnly(runId) &&
        !humanJoinedRunIds.has(runId) &&
        (entry.phase === "final_answer" || finalAnswerByRun.get(runId)?.phase !== "final_answer")
      ) {
        finalAnswerByRun.set(runId, { id: entry.id, phase: entry.phase, followedByWork: false });
      }
      if (owner.kind === "human" || owner.kind === "setup") {
        const isFinal = eligible && entry.phase === "final_answer";
        if (isFinal) gaveFinalAnswerRunIds.add(runId);
        else if (entry.phase === "commentary") commentaryIds.add(entry.id);
        if (isFinal || !gaveFinalAnswerRunIds.has(runId)) {
          lastHumanCandidateByRun.set(runId, entry.id);
          if (owner.kind === "human" && entry.streaming !== true) {
            const before = lastTextByRun.get(runId);
            const { length } = entry.text;
            const fullerIds =
              before?.thenNoted && before.length > length ? [...before.fullerIds, before.id] : [];
            lastTextByRun.set(runId, { id: entry.id, length, thenNoted: false, fullerIds });
          }
        }
      }
      if (owner.kind === "human") {
        if (eligible) {
          if (entry.phase === "final_answer") lastHumanFinalAnswerByRun.set(runId, entry.id);
          pendingAnswerByRun.set(runId, { id: entry.id, owner });
        } else {
          pendingAnswerByRun.delete(runId);
        }
      } else if (owner.kind === "setup") {
        // Setup prompts are detected by position (which a windowed history can confuse with an
        // internal wake), so they only contribute a settled-run final reply, never mid-turn answers.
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
    if (
      (owner.kind === "human" ||
        owner.kind === "setup" ||
        options.knownHumanChatRunIds?.has(runId) === true) &&
      finalAnswerOnly(runId) &&
      !humanJoinedRunIds.has(runId)
    ) {
      const answerId = settledFinalAnswerId(runId);
      if (answerId !== undefined) humanFinalReplyIds.add(answerId);
    } else if (owner.kind === "human" || owner.kind === "setup") {
      for (const id of lastTextByRun.get(runId)?.fullerIds ?? []) humanFinalReplyIds.add(id);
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
      const groupIncoming = groupIncomingByEntryId.get(entry.id);
      rawMessages.push({
        entryId: entry.id,
        msg: {
          id: entry.id,
          peer,
          direction: "from-peer",
          text:
            groupIncoming !== undefined ? groupIncoming.body : nukoStripBotAnswerPrefix(entry.text),
          createdAt: entry.createdAt,
          runId: entry.runId,
          kind: "incoming",
          ...(groupIncoming === undefined ? {} : { sender: groupIncoming.sender }),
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
    } else if (entry.kind === "group-outbound") {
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
    } else if (entry.kind === "group-passive") {
      const peerKey = peerKeyByEntryId.get(entry.id);
      const peer = peerKey === undefined ? undefined : peersByKey.get(peerKey);
      if (peer === undefined) continue;
      rawMessages.push({
        entryId: entry.id,
        msg: {
          id: entry.id,
          peer,
          direction: "from-peer",
          text: entry.text,
          createdAt: entry.createdAt,
          runId: null,
          kind: "incoming",
          sender: entry.sender,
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

function sameGroupMembers(
  a: ReadonlyArray<NukoBotGroupMember> | undefined,
  b: ReadonlyArray<NukoBotGroupMember> | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  return a.every((member, index) => {
    const other = b[index]!;
    return (
      member.threadId === other.threadId &&
      member.environmentId === other.environmentId &&
      member.name === other.name &&
      member.avatar?.shape === other.avatar?.shape &&
      member.avatar?.color === other.avatar?.color
    );
  });
}

/** Structural equality check for row memoization in timelines and feeds. */
export function nukoSamePeerChatMarker(a: NukoPeerChatMarker, b: NukoPeerChatMarker): boolean {
  return (
    a.id === b.id &&
    a.peer.key === b.peer.key &&
    a.peer.groupId === b.peer.groupId &&
    a.peer.name === b.peer.name &&
    a.peer.avatar?.shape === b.peer.avatar?.shape &&
    a.peer.avatar?.color === b.peer.avatar?.color &&
    a.peer.isBot === b.peer.isBot &&
    sameGroupMembers(a.peer.members, b.peer.members) &&
    a.createdAt === b.createdAt &&
    a.lastAt === b.lastAt &&
    a.messageCount === b.messageCount &&
    a.sentCount === b.sentCount &&
    a.receivedCount === b.receivedCount &&
    a.anchorMessageId === b.anchorMessageId &&
    a.preview === b.preview
  );
}
