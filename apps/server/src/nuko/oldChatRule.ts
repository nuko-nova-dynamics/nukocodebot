import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isBotChatMessage,
  isBotChatReplyInput,
  isBotPeerMessage,
  isBotTextWithoutContent,
  nukoPrivateUntilJoined,
} from "@t3tools/contracts/bots";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";

export type OldChatEntry =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly messageId: string;
      readonly runId: string | null;
      readonly createdBy: string;
      readonly creationSource?: string | undefined;
      readonly idleCompaction?: string | undefined;
      readonly scheduledTaskId?: string | undefined;
      readonly senderThreadId?: ThreadId | undefined;
      readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
      readonly nukoBotGroup?: unknown;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly runId: string | null;
      readonly text: string;
      readonly streaming?: boolean | undefined;
      readonly status?: string | undefined;
      readonly phase?: string | undefined;
      readonly delivery?: string | undefined;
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

type RunReplyOwner =
  | { readonly kind: "human" }
  | { readonly kind: "setup" }
  | { readonly kind: "peer"; readonly peerKey: string }
  | { readonly kind: "group" }
  | { readonly kind: "other" };

function isEligibleAnswer(entry: Extract<OldChatEntry, { readonly kind: "assistant" }>): boolean {
  return (
    entry.text.trim() !== "" &&
    entry.streaming !== true &&
    (entry.status === undefined || entry.status === "completed") &&
    (entry.phase === undefined || entry.phase === "final_answer") &&
    entry.delivery !== "async"
  );
}

/**
 * What the apps' chat showed of a Bot's turns before each text carried `nukoShows`. Only the
 * one-time run over old turns may use it. It goes with that run, once every server with Bots ran it.
 */
export function nukoTextsTheOldChatShowed(
  entries: ReadonlyArray<OldChatEntry>,
  options: {
    readonly finalAnswerOnlyRunIds: ReadonlySet<string>;
    readonly knownHumanChatRunIds: ReadonlySet<string>;
    readonly setupPromptId?: string | undefined;
  },
): { readonly shown: ReadonlySet<string>; readonly toBots: ReadonlySet<string> } {
  const runHasPhaseLabel = new Set<string>();
  for (const entry of entries)
    if (entry.kind === "assistant" && entry.runId !== null && entry.phase !== undefined)
      runHasPhaseLabel.add(entry.runId);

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
  const finalAnswerOnly = (runId: string) => options.finalAnswerOnlyRunIds.has(runId);
  const wasPrivate = (runId: string) =>
    options.finalAnswerOnlyRunIds.has(nukoPrivateUntilJoined(runId));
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
    if (options.knownHumanChatRunIds.has(runId)) return { kind: "setup" };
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
        const peerKey = isBotPeerMessage({ ...entry, id: entry.messageId }) ? "peer" : undefined;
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
          const showsFromItsStart =
            options.knownHumanChatRunIds.has(runId) && !finalAnswerOnly(runId);
          if (ownerByRun.get(runId)?.kind !== "human") {
            ownerByRun.set(
              runId,
              showsFromItsStart
                ? { kind: "human" }
                : entry.nukoBotGroup !== undefined
                  ? { kind: "group" }
                  : { kind: "peer", peerKey },
            );
          }
        } else if (entry.id === options.setupPromptId) {
          ownerByRun.set(runId, { kind: "setup" });
        } else if (!ownerByRun.has(runId)) {
          if (options.knownHumanChatRunIds.has(runId) && entry.scheduledTaskId === undefined) {
            ownerByRun.set(runId, { kind: "setup" });
          } else {
            ownerByRun.set(runId, { kind: "other" });
          }
        }
        lastPeerCandidateByRun.delete(runId);
        closingTextByRun.delete(runId);
      }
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
  const humanFinalReplyIds = new Set<string>();
  const allSeenRunIds = new Set<string>([
    ...ownerByRun.keys(),
    ...lastHumanCandidateByRun.keys(),
    ...lastPeerCandidateByRun.keys(),
  ]);
  for (const runId of allSeenRunIds) {
    const owner = getOwner(runId);
    if (
      (owner.kind === "human" ||
        owner.kind === "setup" ||
        options.knownHumanChatRunIds.has(runId)) &&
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
      if (!runHasPhaseLabel.has(runId) && candidate.followedByWork) continue;
      peerReplyPeerById.set(candidate.id, candidate.peerKey);
    }
  }

  return {
    shown: new Set([...humanAnsweredReplyIds, ...humanFinalReplyIds]),
    toBots: new Set(peerReplyPeerById.keys()),
  };
}
