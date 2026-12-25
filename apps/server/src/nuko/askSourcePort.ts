import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerForwarding from "../peer/PeerForwarding.ts";
import { NUKO_BOT_REPLY_NAMESPACE } from "./botChat/linkedReply.ts";
import {
  NUKO_SUBJECT_ANSWER_HOLD_MS,
  type NukoAskSource,
  type NukoAskSourceFailure,
  type NukoAskSourcePort,
  type NukoAskSourceQuestion,
  type NukoAskSourceRead,
  type NukoSubjectCard,
  type NukoSubjectCardThere,
  type NukoSubjectOffer,
} from "./botChat/askSource.ts";
import { NukoPeerSharedAsk, type NukoPeerSharedAskParameters } from "./botChat/sharedAskPeer.ts";
import {
  clearNukoPeerWaiting,
  getNukoPeerResetSeq,
  noteNukoPeerReset,
  setNukoPeerWaiting,
  NukoPeerCoalescedProbe,
} from "./peerDownGate.ts";
import { nukoIsPluginUserInput, nukoIsPluginUserInputItemId } from "./pluginUserInput.ts";
import { AnswerSender, nukoAnswerAllowsText } from "./questionAnswerPrompt.ts";

const PendingRequest = ThreadToolkit.tools.t3_pending_request;
/** One look at a linked machine's cards about a subject; a sleeping machine is skipped. */
const SUBJECT_CALL_TIMEOUT = "5 seconds";
const OPEN_SUBJECT_ACK_REFRESH_MS = NUKO_SUBJECT_ANSWER_HOLD_MS / 2;
const SUBJECT_ACK_PRUNE_GRACE_MS = 60_000;
const SUBJECT_LINKS_RECHECK_MS = 60_000;

interface SubjectOfferAck {
  readonly fingerprint: string;
  readonly ackedAt: number;
}

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
};

const subjectOfferFingerprint = (subjectKey: string, card: NukoSubjectCard): string =>
  stableJson({ subjectKey, card });

const sourceQuestions = (
  questions: ReadonlyArray<{
    readonly id: string;
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly value?: string | undefined;
    }>;
    readonly multiSelect?: boolean | undefined;
    readonly allowCustomAnswer?: boolean | undefined;
  }>,
): ReadonlyArray<NukoAskSourceQuestion> =>
  questions.map((question) => ({
    id: question.id,
    options: question.options.map((option) =>
      option.value === undefined
        ? { label: option.label }
        : { label: option.label, value: option.value },
    ),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
    ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
  }));

/** The worker's machine said its question is over: answered, dismissed, or gone. */
const settledThere = (failure: OrchestratorMcpFailure) =>
  failure.code === "thread_not_found" ||
  (failure.code === "invalid_request" &&
    /already answered|no longer pending|was not found/u.test(failure.message));

/** What a refused answer on another machine says about the worker's question. */
const linkedFailure = (failure: OrchestratorMcpFailure): NukoAskSourceFailure =>
  settledThere(failure)
    ? "settled"
    : failure.code === "capability_denied" || failure.code === "invalid_request"
      ? "refused"
      : "unreachable";

/**
 * Reads and answers the worker questions that Bots' cards relay: on this machine from the thread's
 * records, on a linked one through the same forwarded `t3_pending_request` the Bot would call.
 */
export const makeNukoAskSourcePort = (deps: {
  readonly environmentId: EnvironmentId;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords" | "dispatch"
  >;
  readonly forwarding: Pick<PeerForwarding.PeerForwarding["Service"], "call" | "readThread"> &
    Partial<Pick<PeerForwarding.PeerForwarding["Service"], "links">>;
  /** The Bot's scope for calls to other machines; undefined once it is gone. */
  readonly scopeFor: (botThreadId: ThreadId) => Effect.Effect<McpInvocationScope | undefined>;
  readonly linkNames?: () => Effect.Effect<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >;
  readonly linkGeneration?: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<string>>;
}): NukoAskSourcePort => {
  const { threads, forwarding } = deps;

  const readHere = Effect.fn("Nuko.askSource.readHere")(function* (source: NukoAskSource) {
    const shell = yield* threads
      .getThreadShell(source.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) {
      return { kind: "settled", answered: false } satisfies NukoAskSourceRead;
    }
    const { runtimeRequests, turnItems } = yield* threads
      .getThreadRecords(source.threadId, ["runtimeRequests", "turnItems"], {
        turnItemTypes: ["user_input_request"],
      })
      .pipe(Effect.mapError(() => "unreachable" as const));
    const request = runtimeRequests.find(
      (candidate) => candidate.id === source.requestId && candidate.kind === "user_input",
    );
    if (request === undefined)
      return { kind: "settled", answered: false } satisfies NukoAskSourceRead;
    if (request.status !== "pending") {
      return {
        kind: "settled",
        answered: request.status === "resolved",
      } satisfies NukoAskSourceRead;
    }
    const item = turnItems.find(
      (candidate) =>
        candidate.type === "user_input_request" && candidate.requestId === source.requestId,
    );
    const userOnly =
      item?.type !== "user_input_request" ||
      nukoIsPluginUserInput(request.nativeRequestRef ?? item.nativeItemRef) ||
      nukoIsPluginUserInputItemId(item.id);
    const liveNonText =
      item?.type === "user_input_request" &&
      request.responseCapability?.type === "live" &&
      !nukoAnswerAllowsText(item.nativeItemRef?.driver);
    return {
      kind: "pending" as const,
      title: shell.title ?? null,
      // A user-only prompt is answered on its own card: nothing here can map an answer to it.
      questions: userOnly ? [] : sourceQuestions(item.questions),
      userOnly,
      liveNonText,
    };
  });

  const readThere = Effect.fn("Nuko.askSource.readThere")(function* (
    scope: McpInvocationScope,
    source: NukoAskSource,
    withTitle: boolean,
  ) {
    const read = yield* forwarding
      .call(scope, PendingRequest, source.environmentId, {
        action: "read",
        threadId: source.threadId,
        requestId: source.requestId,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((failure) => Effect.succeed({ ok: false as const, failure })),
      );
    if (!read.ok) {
      // Only the worker's machine saying the question is over closes a card: a refused or lost
      // call (links turned off here, an expired link) leaves it open.
      if (!settledThere(read.failure)) return yield* Effect.fail("unreachable" as const);
      return {
        kind: "settled",
        answered: /already answered/u.test(read.failure.message),
      } satisfies NukoAskSourceRead;
    }
    if (!("questions" in read.result)) return yield* Effect.fail("unreachable" as const);
    const thread = !withTitle
      ? null
      : yield* forwarding
          .readThread(scope, source.environmentId, {
            threadId: source.threadId,
            view: "activity",
            limit: 1,
            maxCharsPerItem: 1,
          })
          .pipe(
            Effect.map((page) => page.thread.title ?? null),
            Effect.orElseSucceed(() => null),
          );
    return {
      kind: "pending",
      title: thread,
      questions: sourceQuestions(read.result.questions),
    } satisfies NukoAskSourceRead;
  });

  const here = (source: NukoAskSource) => source.environmentId === deps.environmentId;

  const read: NukoAskSourcePort["read"] = (botThreadId, source, withTitle = false) =>
    here(source)
      ? readHere(source).pipe(
          Effect.map((read) =>
            read.kind === "pending"
              ? ({
                  kind: "pending",
                  title: read.title,
                  questions: read.questions,
                } satisfies NukoAskSourceRead)
              : read,
          ),
        )
      : deps
          .scopeFor(botThreadId)
          .pipe(
            Effect.flatMap((scope) =>
              scope === undefined
                ? Effect.fail("unreachable" as const)
                : readThere(scope, source, withTitle),
            ),
          );

  const respond: NukoAskSourcePort["respond"] = Effect.fn("Nuko.askSource.respond")(
    function* (botThreadId, source, answers, sender) {
      if (here(source)) {
        const current = yield* readHere(source);
        if (
          current.kind === "pending" &&
          (current.userOnly || (sender !== undefined && current.liveNonText))
        ) {
          return yield* Effect.fail("refused" as const);
        }
        // Sent even when the question reads as settled: a try that answered it before a restart
        // replays under the same command id, and any other answer refuses this one.
        const dispatch = threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`nuko-relay-answer:${source.threadId}:${source.requestId}`),
          threadId: source.threadId,
          requestId: source.requestId,
          answers,
          ...(sender === undefined ? {} : { createdBy: "agent", creationSource: "server" }),
        });
        yield* (
          sender === undefined
            ? dispatch
            : dispatch.pipe(
                Effect.provideService(AnswerSender, {
                  nukoBotTurn: { bot: sender.name, actsForMe: true },
                  senderThreadId: sender.botThreadId,
                }),
              )
        ).pipe(
          Effect.mapError(() =>
            current.kind === "settled" ? ("settled" as const) : ("refused" as const),
          ),
        );
        return;
      }
      // Never forward a chief-answered card over NUKO_BOT_REPLY_NAMESPACE (which strips Bot
      // provenance as the owner's own answer); let the asking Bot pass it on instead.
      if (sender !== undefined) return yield* Effect.fail("refused" as const);
      const bot = yield* deps.scopeFor(botThreadId);
      if (bot === undefined) return yield* Effect.fail("unreachable" as const);
      // the owner's answer, not a turn of the Bot's: sent like an automatic reply, so the worker's
      // server passes his answer on as given, with no Bot note in it.
      const scope = { ...bot, requestNamespace: `${NUKO_BOT_REPLY_NAMESPACE}${botThreadId}` };
      yield* forwarding
        .call(scope, PendingRequest, source.environmentId, {
          action: "respond",
          threadId: source.threadId,
          requestId: source.requestId,
          answers,
        })
        .pipe(Effect.mapError(linkedFailure));
    },
  );

  const launcherOf: NonNullable<NukoAskSourcePort["launcherOf"]> = Effect.fn(
    "Nuko.askSource.launcherOf",
  )(
    function* (botThreadId, environmentId, threadId) {
      const scope = yield* deps.scopeFor(botThreadId);
      if (scope === undefined || environmentId === deps.environmentId) return undefined;
      const { thread, items } = yield* forwarding.readThread(scope, environmentId, {
        threadId,
        view: "messages",
        afterPosition: -1,
        limit: 1,
        maxCharsPerItem: 1,
      });
      if (thread.relationshipToParent === "subagent") return thread.parentThreadId ?? undefined;
      const [first] = items;
      return thread.createdBy === "agent" &&
        thread.creationSource === "mcp" &&
        first?.type === "user_message" &&
        first.createdBy === "agent" &&
        first.creationSource === "mcp"
        ? first.senderThreadId
        : undefined;
    },
    Effect.timeoutOption(SUBJECT_CALL_TIMEOUT),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

  const timedOut = () => Effect.fail("unreachable" as const);
  const subjectCall = (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    params: NukoPeerSharedAskParameters,
  ) =>
    forwarding.call(scope, NukoPeerSharedAsk, environmentId, params).pipe(
      Effect.provideService(NukoPeerCoalescedProbe, true),
      Effect.mapError(() => "unreachable" as const),
      Effect.timeoutOrElse({ duration: SUBJECT_CALL_TIMEOUT, orElse: timedOut }),
    );

  const findSubject: NonNullable<NukoAskSourcePort["findSubject"]> = Effect.fn(
    "Nuko.askSource.findSubject",
  )(function* (botThreadId, subjectKey, only) {
    const none = { cards: [], reached: [] };
    const scope = yield* deps.scopeFor(botThreadId);
    if (scope === undefined || forwarding.links === undefined) return none;
    const listed = yield* forwarding.links(scope).pipe(Effect.option);
    if (listed._tag === "None") return none;
    for (const link of listed.value.links) {
      if (link.status !== "reachable") {
        noteNukoPeerReset(link.environmentId);
        dropPeerAcks(link.environmentId);
        lastListedAt = -Infinity;
      }
    }
    const links = listed.value.links.filter(
      (link) =>
        link.status === "reachable" && (only === undefined || only.includes(link.environmentId)),
    );
    const found = yield* Effect.forEach(
      links,
      (link) =>
        subjectCall(scope, link.environmentId, { action: "find", subject: subjectKey }).pipe(
          Effect.map((result) => ({ link, card: result.card as NukoSubjectCard | undefined })),
          Effect.option,
        ),
      { concurrency: 4 },
    );
    const cards: Array<NukoSubjectCardThere> = [];
    const reached: Array<EnvironmentId> = [];
    for (const result of found) {
      if (result._tag === "None") continue;
      const { link, card } = result.value;
      reached.push(link.environmentId);
      if (card !== undefined && card.status !== "closed") {
        cards.push({ environmentId: link.environmentId, machine: link.label, card });
      }
    }
    return { cards, reached };
  });

  const readSubjectCard: NonNullable<NukoAskSourcePort["readSubjectCard"]> = (
    botThreadId,
    environmentId,
    questionId,
  ) =>
    deps.scopeFor(botThreadId).pipe(
      Effect.flatMap((scope) =>
        scope === undefined
          ? Effect.fail("unreachable" as const)
          : subjectCall(scope, environmentId, { action: "read", questionId }),
      ),
      Effect.map((result) => (result.card as NukoSubjectCard | undefined) ?? null),
    );

  const offeredAcks = new Map<string, Map<EnvironmentId, SubjectOfferAck>>();
  let lastListedLinks:
    | ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly label: string;
        readonly access: string;
        readonly status: string;
      }>
    | undefined;
  let lastListedAt = -Infinity;
  const lastAckedResetSeq = new Map<EnvironmentId, number>();
  const lastAckedGeneration = new Map<EnvironmentId, string>();

  const dropPeerAcks = (peerId: EnvironmentId) => {
    for (const [questionId, peerAcks] of offeredAcks) {
      peerAcks.delete(peerId);
      if (peerAcks.size === 0) offeredAcks.delete(questionId);
    }
  };

  const syncPeerResetAndGeneration = Effect.fnUntraced(function* (
    peerIds: ReadonlyArray<EnvironmentId>,
  ) {
    let invalidated = false;
    for (const peerId of peerIds) {
      const seq = getNukoPeerResetSeq(peerId);
      const prevSeq = lastAckedResetSeq.get(peerId);
      if (prevSeq === undefined) {
        lastAckedResetSeq.set(peerId, seq);
      } else if (prevSeq !== seq) {
        dropPeerAcks(peerId);
        lastAckedResetSeq.set(peerId, seq);
        invalidated = true;
      }
      if (deps.linkGeneration !== undefined) {
        const genOpt = yield* deps.linkGeneration(peerId);
        const prevGen = lastAckedGeneration.get(peerId);
        if (Option.isNone(genOpt)) {
          if (prevGen !== undefined) {
            dropPeerAcks(peerId);
            lastAckedGeneration.delete(peerId);
            invalidated = true;
          }
        } else {
          if (prevGen !== undefined && prevGen !== genOpt.value) {
            dropPeerAcks(peerId);
            invalidated = true;
          }
          lastAckedGeneration.set(peerId, genOpt.value);
        }
      }
    }
    return invalidated;
  });

  const isOfferPendingForLink = (
    link: { readonly environmentId: EnvironmentId; readonly access: string },
    subjectKey: string,
    card: NukoSubjectCard,
    now: number,
  ): boolean => {
    if (link.access === "read-only") return card.status === "open";
    const ack = offeredAcks.get(card.questionId)?.get(link.environmentId);
    if (ack === undefined || ack.fingerprint !== subjectOfferFingerprint(subjectKey, card)) {
      return true;
    }
    return card.status === "open" && now - ack.ackedAt >= OPEN_SUBJECT_ACK_REFRESH_MS;
  };

  /** The links reachable now for `scope`, dropping acks for peers that went unreachable. */
  const reachableLinksOf = Effect.fnUntraced(function* (scope: McpInvocationScope) {
    if (forwarding.links === undefined) return undefined;
    const listed = yield* forwarding.links(scope).pipe(Effect.option);
    if (listed._tag === "None") return undefined;
    lastListedLinks = listed.value.links;
    lastListedAt = yield* Clock.currentTimeMillis;
    const links = listed.value.links.filter((link) => link.status === "reachable");
    const reachableIds = new Set(links.map((link) => link.environmentId));
    for (const link of listed.value.links) {
      if (link.status !== "reachable") {
        noteNukoPeerReset(link.environmentId);
        dropPeerAcks(link.environmentId);
        lastAckedResetSeq.set(link.environmentId, getNukoPeerResetSeq(link.environmentId));
      }
    }
    for (const [questionId, peerAcks] of offeredAcks) {
      for (const peerId of peerAcks.keys()) {
        if (!reachableIds.has(peerId)) peerAcks.delete(peerId);
      }
      if (peerAcks.size === 0) offeredAcks.delete(questionId);
    }
    yield* syncPeerResetAndGeneration(links.map((link) => link.environmentId));
    return links;
  });

  const offerToLinks = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    links: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly access: string;
    }>,
    subjectKey: string,
    card: NukoSubjectCard,
  ) {
    const fingerprint = subjectOfferFingerprint(subjectKey, card);
    const now = yield* Clock.currentTimeMillis;
    const cardAcks = offeredAcks.get(card.questionId);
    const pendingLinks = links.filter((link) => {
      if (link.access === "read-only") return card.status === "open";
      const ack = cardAcks?.get(link.environmentId);
      if (ack === undefined || ack.fingerprint !== fingerprint) return true;
      return card.status === "open" && now - ack.ackedAt >= OPEN_SUBJECT_ACK_REFRESH_MS;
    });
    if (pendingLinks.length === 0) return [];
    const answers = yield* Effect.forEach(
      pendingLinks,
      (link) =>
        subjectCall(scope, link.environmentId, {
          action: "offer",
          subject: subjectKey,
          card,
        }).pipe(
          Effect.map((result) => {
            if (result.standing !== undefined) {
              return [
                {
                  environmentId: link.environmentId,
                  machine: link.label,
                  card: result.standing as NukoSubjectCard,
                },
              ];
            }
            if (link.access !== "read-only") {
              let acks = offeredAcks.get(card.questionId);
              if (acks === undefined) {
                acks = new Map();
                offeredAcks.set(card.questionId, acks);
              }
              acks.set(link.environmentId, { fingerprint, ackedAt: now });
            }
            return [];
          }),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: 4 },
    );
    return answers.flat();
  });

  const offerSubject: NonNullable<NukoAskSourcePort["offerSubject"]> = Effect.fn(
    "Nuko.askSource.offerSubject",
  )(function* (botThreadId, subjectKey, card) {
    const scope = yield* deps.scopeFor(botThreadId);
    if (scope === undefined) return [];
    const links = yield* reachableLinksOf(scope);
    if (links === undefined || links.length === 0) return [];
    return yield* offerToLinks(scope, links, subjectKey, card);
  });

  const offerSubjects: NonNullable<NukoAskSourcePort["offerSubjects"]> = Effect.fn(
    "Nuko.askSource.offerSubjects",
  )(function* (offers: ReadonlyArray<NukoSubjectOffer>, onStanding) {
    const now = yield* Clock.currentTimeMillis;
    const activeIds = new Set(offers.map((offer) => offer.card.questionId));
    for (const [questionId, peerAcks] of offeredAcks) {
      if (activeIds.has(questionId)) continue;
      let newest = -Infinity;
      for (const ack of peerAcks.values()) {
        if (ack.ackedAt > newest) newest = ack.ackedAt;
      }
      if (now - newest >= SUBJECT_ACK_PRUNE_GRACE_MS) offeredAcks.delete(questionId);
    }
    if (offers.length === 0 || forwarding.links === undefined) {
      clearNukoPeerWaiting("askSource");
      return new Map();
    }
    const invalidatedBeforeList =
      lastListedLinks === undefined
        ? false
        : yield* syncPeerResetAndGeneration(lastListedLinks.map((link) => link.environmentId));
    if (
      !invalidatedBeforeList &&
      lastListedLinks !== undefined &&
      now >= lastListedAt &&
      now - lastListedAt < SUBJECT_LINKS_RECHECK_MS &&
      (lastListedLinks.length > 0 || deps.linkNames !== undefined) &&
      lastListedLinks.every((link) => link.status === "reachable")
    ) {
      let peerSetMatches = true;
      if (deps.linkNames !== undefined) {
        const currentNames = yield* deps.linkNames();
        if (currentNames.length !== lastListedLinks.length) {
          peerSetMatches = false;
        } else {
          const knownLabels = new Map(
            lastListedLinks.map((link) => [link.environmentId, link.label] as const),
          );
          for (const entry of currentNames) {
            if (knownLabels.get(entry.environmentId) !== entry.label) {
              peerSetMatches = false;
              break;
            }
          }
        }
      }
      if (peerSetMatches) {
        const anyPending = offers.some((offer) =>
          lastListedLinks!.some((link) =>
            isOfferPendingForLink(link, offer.subjectKey, offer.card, now),
          ),
        );
        if (!anyPending) {
          clearNukoPeerWaiting("askSource");
          return new Map();
        }
      }
    }
    const scopes = new Map<ThreadId, McpInvocationScope | undefined>();
    let linkScope: McpInvocationScope | undefined;
    for (const offer of offers) {
      if (scopes.has(offer.botThreadId)) continue;
      const scope = yield* deps.scopeFor(offer.botThreadId);
      scopes.set(offer.botThreadId, scope);
      if (linkScope === undefined && scope !== undefined) linkScope = scope;
    }
    if (linkScope === undefined) return new Map();
    const links = yield* reachableLinksOf(linkScope);
    const waitingPeers = new Set<string>();
    for (const link of lastListedLinks ?? []) {
      if (link.status === "unreachable") waitingPeers.add(link.environmentId);
    }
    if (links === undefined || links.length === 0) {
      setNukoPeerWaiting("askSource", waitingPeers);
      return new Map();
    }
    const entries = yield* Effect.forEach(
      offers,
      Effect.fnUntraced(function* (offer) {
        const scope = scopes.get(offer.botThreadId);
        if (scope === undefined) return undefined;
        const standing = yield* offerToLinks(scope, links, offer.subjectKey, offer.card);
        if (standing.length === 0) return undefined;
        if (onStanding !== undefined) yield* onStanding(offer.card.questionId, standing);
        return [offer.card.questionId, standing] as const;
      }),
      { concurrency: 4 },
    );
    const afterNow = yield* Clock.currentTimeMillis;
    for (const link of links) {
      if (
        offers.some((offer) => isOfferPendingForLink(link, offer.subjectKey, offer.card, afterNow))
      ) {
        waitingPeers.add(link.environmentId);
      }
    }
    setNukoPeerWaiting("askSource", waitingPeers);
    const standingById = new Map<string, ReadonlyArray<NukoSubjectCardThere>>();
    for (const entry of entries) {
      if (entry !== undefined) standingById.set(entry[0], entry[1]);
    }
    return standingById;
  });

  return {
    environmentId: deps.environmentId,
    read,
    respond,
    launcherOf,
    findSubject,
    readSubjectCard,
    offerSubject,
    offerSubjects,
  };
};
