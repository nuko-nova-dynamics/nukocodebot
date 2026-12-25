import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_STANDBY_WS_METHODS, StandbyError } from "@t3tools/contracts/nuko/standby";
import {
  NUKO_STANDBY_CHAT_WS_METHODS,
  type StandbyBotRef,
  type StandbyChatCopy,
  type StandbyChatSendResult,
  type StandbyChatView,
  type StandbyExchange,
} from "@t3tools/contracts/nuko/standbyChat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as Socket from "effect/socket/Socket";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { SupervisorConnectionState } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { isRpcClientError, request, requestGuarded } from "../rpc/client.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  squashAtomCommandFailure,
} from "../state/runtime.ts";

/** A bot's permanent identity: the machine it lives on and its thread there. */
export const standbyIdentityKey = (ref: StandbyBotRef) =>
  `${ref.homeEnvironmentId}:${ref.botThreadId}`;

/** How long a client waits for home to answer a direct check before it counts as unreachable. */
const HOME_PROBE_TIMEOUT_MS = 5_000;
const HOME_PROBE_INTERVAL_MS = 5_000;
/** Replies arrive on the standby's schedule; the poll is short while the chat is in use. */
const STANDBY_POLL_MS = 3_000;
/** Home only learns of imported exchanges when the standby hands them back. */
const IMPORTED_POLL_MS = 15_000;

/**
 * What a direct, authenticated check of home found. `unknown` is any answer that proves neither
 * way (a rejected credential, a failure that is not about the connection): it never offers the
 * standby.
 */
export type HomeProbe = "reachable" | "unreachable" | "unknown";

/**
 * A typed answer from home's own server means home is up. A failed connection, or no answer within
 * the bound, means it is not. Anything else is ambiguous.
 */
export function classifyHomeProbeFailure(error: unknown): HomeProbe {
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
  if (tag === "StandbyError") return "reachable";
  if (
    tag === "EnvironmentRpcUnavailableError" ||
    (isRpcClientError(error) && isSocketErrorReason(error.reason))
  )
    return "unreachable";
  return "unknown";
}

const isSocketErrorReason = Schema.is(Socket.SocketErrorReason);

function hasInconclusiveFailure(state: SupervisorConnectionState): boolean {
  const failure = state.lastFailure;
  if (failure === null) return false;
  if (failure._tag === "ConnectionBlockedError") {
    return (
      failure.reason !== "configuration" ||
      failure.httpStatus === undefined ||
      failure.httpStatus < 500 ||
      failure.httpStatus >= 600
    );
  }
  return failure.reason === "approval-pending" || failure.reason === "session-pending";
}

/** Ask home itself over its existing authenticated connection. */
const probeHome = Effect.fn("StandbyChat.probeHome")(function* (
  homeEnvironmentId: EnvironmentId,
  botThreadId: ThreadId,
) {
  const registry = yield* EnvironmentRegistry;
  let latest: SupervisorConnectionState | undefined;
  const canProbe = (state: SupervisorConnectionState) =>
    state.desired && !(state.phase === "blocked" && hasInconclusiveFailure(state));

  const answer = yield* Effect.gen(function* () {
    latest = yield* registry.state(homeEnvironmentId);
    if (!canProbe(latest)) return "unknown" as const;
    if (latest.phase !== "connected") {
      // RetryNow cancels an in-flight connection attempt.
      if (latest.phase !== "connecting") yield* registry.retryNow(homeEnvironmentId);
      const next = yield* registry.stateChanges(homeEnvironmentId).pipe(
        Stream.tap((state) =>
          Effect.sync(() => {
            latest = state;
          }),
        ),
        Stream.filter((state) => state.phase === "connected" || !canProbe(state)),
        Stream.runHead,
      );
      if (Option.isNone(next) || !canProbe(next.value)) return "unknown" as const;
    }
    yield* registry.run(
      homeEnvironmentId,
      request(NUKO_STANDBY_WS_METHODS.standbyGet, { botThreadId }),
    );
    return "reachable" as const;
  }).pipe(
    Effect.catch((error) => Effect.succeed(classifyHomeProbeFailure(error))),
    Effect.timeoutOption(HOME_PROBE_TIMEOUT_MS),
  );
  return Option.getOrElse(answer, (): HomeProbe =>
    latest === undefined || !latest.desired || hasInconclusiveFailure(latest)
      ? "unknown"
      : "unreachable",
  );
});

/** Which chat the client shows for a bot. Home reachable always wins. */
export type StandbyRoute = "home" | "offer" | "standby";

export function standbyRoute(input: {
  readonly hasCopy: boolean;
  readonly probe: HomeProbe | null;
  readonly chosen: boolean;
}): StandbyRoute {
  if (!input.hasCopy || input.probe !== "unreachable") return "home";
  return input.chosen ? "standby" : "offer";
}

/** Whether the standby takes a message now; the draft stays put until it does. */
export function standbyAccepts(view: Pick<StandbyChatView, "state"> | null): boolean {
  return view?.state === "ready" || view?.state === "serving";
}

export interface NukoBotIdentity<T> {
  readonly key: string;
  readonly homeEnvironmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly name: string;
  /** The bot's thread on its home, when the client has it live or cached. */
  readonly home: T | null;
  /** The standby's copy, when a standby is connected. */
  readonly copy: StandbyChatCopy | null;
}

/**
 * One entry per permanent identity. A bot the client has on its home keeps its place; a copy whose
 * home the client has never seen (a cold start with home offline) follows, by name.
 */
export function mergeBotIdentities<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly title: string;
  },
>(
  bots: ReadonlyArray<T>,
  copies: ReadonlyArray<StandbyChatCopy>,
): ReadonlyArray<NukoBotIdentity<T>> {
  const copyByKey = new Map(copies.map((copy) => [standbyIdentityKey(copy), copy] as const));
  const entries: Array<NukoBotIdentity<T>> = [];
  const seen = new Set<string>();
  for (const bot of bots) {
    const ref = { homeEnvironmentId: bot.environmentId, botThreadId: bot.id };
    const key = standbyIdentityKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ key, ...ref, name: bot.title, home: bot, copy: copyByKey.get(key) ?? null });
  }
  const copyOnly = [...copyByKey.entries()]
    .filter(([key]) => !seen.has(key))
    .map(([key, copy]): NukoBotIdentity<T> => ({
      key,
      homeEnvironmentId: copy.homeEnvironmentId,
      botThreadId: copy.botThreadId,
      name: copy.name,
      home: null,
      copy,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return [...entries, ...copyOnly];
}

/** The identity's copy among every connected machine's list. */
export function copyFor(
  copies: ReadonlyArray<StandbyChatCopy>,
  ref: StandbyBotRef,
): StandbyChatCopy | null {
  return (
    copies.find(
      (copy) =>
        copy.homeEnvironmentId === ref.homeEnvironmentId && copy.botThreadId === ref.botThreadId,
    ) ?? null
  );
}

/** A message the client has sent, or tried to send, to the standby and not yet seen there. */
export interface PendingSend {
  readonly messageId: MessageId;
  readonly text: string;
  /** `uncertain`: the answer was lost, so the standby may or may not hold it. */
  readonly status: "sending" | "retrying" | "uncertain";
}

/** What the owner has typed and sent for one bot on the standby; it outlives the view. */
export interface StandbyComposer {
  readonly draft: string;
  readonly chosen: boolean;
  readonly sends: ReadonlyArray<PendingSend>;
}

export const EMPTY_STANDBY_COMPOSER: StandbyComposer = { draft: "", chosen: false, sends: [] };

export const hasHeldStandbyText = (composer: StandbyComposer): boolean =>
  composer.draft !== "" || composer.sends.length > 0;

export const standbyComposerAtom = Atom.family((key: string) =>
  Atom.make(EMPTY_STANDBY_COMPOSER).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nuko:standby:composer:${key}`),
  ),
);

/** Move the draft into a send with a stable id. Nothing is sent from an empty draft. */
export function beginStandbySend(composer: StandbyComposer, messageId: MessageId): StandbyComposer {
  const text = composer.draft;
  if (text.trim() === "") return composer;
  return {
    ...composer,
    draft: "",
    sends: [...composer.sends, { messageId, text, status: "sending" }],
  };
}

/** A send the destination answered for is the destination's now; drop it from the pending list. */
export function settleStandbySend(
  composer: StandbyComposer,
  messageId: MessageId,
): StandbyComposer {
  return { ...composer, sends: composer.sends.filter((send) => send.messageId !== messageId) };
}

/**
 * The standby refused (typed error): it holds nothing, so the text goes back to the draft.
 * Anything else is a lost answer: the send stays visible as uncertain and is checked by id.
 */
export function failStandbySend(
  composer: StandbyComposer,
  messageId: MessageId,
  error: unknown,
): StandbyComposer {
  const send = composer.sends.find((entry) => entry.messageId === messageId);
  if (send === undefined) return composer;
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
  if (
    send.status === "sending" &&
    (tag === "StandbyError" || tag === "EnvironmentAuthorizationError")
  ) {
    return {
      ...composer,
      draft: composer.draft === "" ? send.text : `${send.text}\n${composer.draft}`,
      sends: composer.sends.filter((entry) => entry.messageId !== messageId),
    };
  }
  return {
    ...composer,
    sends: composer.sends.map((entry) =>
      entry.messageId === messageId ? { ...entry, status: "uncertain" } : entry,
    ),
  };
}

export function finishStandbySend(
  composer: StandbyComposer,
  messageId: MessageId,
  result: AtomCommandResult<StandbyChatSendResult, unknown>,
): StandbyComposer {
  return result._tag === "Success"
    ? settleStandbySend(composer, messageId)
    : failStandbySend(composer, messageId, squashAtomCommandFailure(result));
}

/** Acknowledged messages settle by ID, whether reported by the standby or imported by home. */
export function reconcileStandbySends(
  composer: StandbyComposer,
  view: Pick<StandbyChatView, "exchanges">,
): StandbyComposer {
  const known = new Set(view.exchanges.map((exchange) => exchange.messageId));
  const sends = composer.sends.filter((send) => !known.has(send.messageId));
  return sends.length === composer.sends.length ? composer : { ...composer, sends };
}

/**
 * Send an uncertain message again to the same standby under the same id, so a standby that did
 * receive it answers with the exchange it already holds.
 */
export function resumeStandbySend(
  composer: StandbyComposer,
  messageId: MessageId,
): StandbyComposer {
  return {
    ...composer,
    sends: composer.sends.map((send) =>
      send.messageId === messageId ? { ...send, status: "retrying" } : send,
    ),
  };
}

/** An uncertain send back into the draft, for the owner to edit or send again as a new message. */
export function discardStandbySend(
  composer: StandbyComposer,
  messageId: MessageId,
): StandbyComposer {
  const send = composer.sends.find((entry) => entry.messageId === messageId);
  if (send === undefined) return composer;
  return {
    ...composer,
    draft: composer.draft === "" ? send.text : `${send.text}\n${composer.draft}`,
    sends: composer.sends.filter((entry) => entry.messageId !== messageId),
  };
}

export function runningOnStandbyLabel(resolve: M = mSource): string {
  return resolve(msg("Running on standby"));
}

export function answeredOnStandbyLabel(resolve: M = mSource): string {
  return resolve(msg("Answered on standby"));
}

/** The note under an exchange; none for one that was answered normally. */
export function exchangeNote(
  exchange: Pick<StandbyExchange, "status" | "memoryUnavailable" | "failureReason">,
  resolve: M = mSource,
): string | null {
  switch (exchange.status) {
    case "pending":
      return resolve(msg("Waiting for a reply"));
    case "interrupted":
      return resolve(msg("Interrupted before it finished"));
    case "failed":
      return exchange.failureReason ?? resolve(msg("No reply: the standby could not answer"));
    case "answered":
      return exchange.memoryUnavailable ? resolve(msg("Answered without memory")) : null;
  }
}

/** Why the standby is not taking a message yet, or null when it is. */
export function standbyStateNote(
  view: Pick<StandbyChatView, "state" | "reason">,
  resolve: M = mSource,
): string | null {
  switch (view.state) {
    case "ready":
    case "serving":
      return null;
    case "waiting":
      return resolve(msg("The standby takes messages after home has been silent for 30 seconds"));
    case "returning":
      return resolve(msg("Home is back; the standby is handing the chat back"));
    case "unavailable":
      return view.reason ?? resolve(msg("The standby cannot answer"));
    case "home":
      return view.reason;
  }
}

export const newStandbyMessageId = (randomUuid: () => string) => MessageId.make(randomUuid());

/**
 * The standby chat of the connected machines: the copies each lists, the view of one bot's chat,
 * the send, and the direct check of home.
 */
export function createStandbyChatEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:nuko:standby-chat:list",
    tag: NUKO_STANDBY_CHAT_WS_METHODS.standbyChatList,
    staleTimeMs: 10_000,
    refreshIntervalMs: 30_000,
  });
  const view = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:nuko:standby-chat:view",
    tag: NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet,
    staleTimeMs: 0,
    refreshIntervalMs: STANDBY_POLL_MS,
  });
  const imported = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:nuko:standby-chat:imported",
    tag: NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet,
    staleTimeMs: 10_000,
    refreshIntervalMs: IMPORTED_POLL_MS,
    onAnswer: ({ input }, answer, registry) =>
      Effect.sync(() => {
        if (
          answer.state !== "home" ||
          answer.homeEnvironmentId !== input.homeEnvironmentId ||
          answer.botThreadId !== input.botThreadId ||
          answer.exchanges.length === 0
        )
          return;
        const atom = standbyComposerAtom(standbyIdentityKey(input));
        const current = registry.get(atom);
        const reconciled = reconcileStandbySends(current, answer);
        if (current !== reconciled) registry.set(atom, reconciled);
      }),
  });
  const probeResults = Atom.family((key: string) => {
    const [homeEnvironmentId, botThreadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return runtime
      .atom(() =>
        Stream.fromEffect(probeHome(homeEnvironmentId, botThreadId)).pipe(
          Stream.repeat(Schedule.spaced(HOME_PROBE_INTERVAL_MS)),
        ),
      )
      .pipe(Atom.withLabel(`nuko:standby:probe:${key}`));
  });
  const homeProbe = (ref: StandbyBotRef) =>
    probeResults(JSON.stringify([ref.homeEnvironmentId, ref.botThreadId]));
  const send = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:nuko:standby-chat:send",
    tag: NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend,
    execute: (input) =>
      probeHome(input.homeEnvironmentId, input.botThreadId).pipe(
        Effect.flatMap((status) =>
          status === "unreachable"
            ? requestGuarded(NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend, input)
            : Effect.fail(
                new StandbyError({
                  message:
                    status === "reachable"
                      ? "Home is reachable. Send your message there."
                      : "The client could not verify that home is unavailable.",
                }),
              ),
        ),
      ),
    onSettled: ({ input }, registry) => Effect.sync(() => registry.refresh(homeProbe(input))),
    concurrency: {
      mode: "serial",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.messageId]),
    },
  });
  return { list, view, imported, send, homeProbe };
}
