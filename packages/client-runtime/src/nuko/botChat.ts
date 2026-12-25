// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- A sighting is stamped and retried where the client sees it, outside an Effect runtime.
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoMessageSeenClient,
} from "@t3tools/contracts/nuko/botChat";
import { NUKO_PUSH_WS_METHODS, type NukoDesktopPresenceClient } from "@t3tools/contracts/nuko/push";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "../state/runtime.ts";

/**
 * The cards in a Bot's chat that wait on the owner, live, and his answers to them: Update or Not now
 * on a proposed change to its instructions, an answer to its question, Undo on something it saved
 * to memory, and Dismiss on work it never reported.
 */
export function createBotChatEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:live",
      tag: NUKO_BOT_CHAT_WS_METHODS.subscribe,
    }),
    decideProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:decide-proposal",
      tag: NUKO_BOT_CHAT_WS_METHODS.decideProposal,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.proposalId]),
      },
    }),
    /** the owner's answer to a question card: an option or his own words. */
    answerQuestion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:answer-question",
      tag: NUKO_BOT_CHAT_WS_METHODS.answerQuestion,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        // Only the same answer joins a request in flight; another one gets its own outcome.
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.questionId, input.answer]),
      },
    }),
    /** Send again, on a card whose answer did not reach the Bot: the stored answer goes out. */
    retryAnswer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:retry-answer",
      tag: NUKO_BOT_CHAT_WS_METHODS.retryAnswer,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.questionId]),
      },
    }),
    /** The owner dismisses an open or failed question card without messaging the Bot. */
    dismissQuestion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:dismiss-question",
      tag: NUKO_BOT_CHAT_WS_METHODS.dismissQuestion,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.questionId]),
      },
    }),
    replyToQuestion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:reply-to-question",
      tag: NUKO_BOT_CHAT_WS_METHODS.replyToQuestion,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.questionId, input.text]),
      },
    }),
    /** One card, for a card the chat shows that the live state no longer lists. */
    questionState: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:question-state",
      tag: NUKO_BOT_CHAT_WS_METHODS.questionState,
      staleTimeMs: 60_000,
    }),
    /** The mailboxes an email draft card can send from, read from the Bot's Behest. */
    draftMailboxes: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:draft-mailboxes",
      tag: NUKO_BOT_CHAT_WS_METHODS.draftMailboxes,
      staleTimeMs: 5 * 60_000,
    }),
    /** Contacts that match what the user types in an email draft's To, Cc or Bcc. */
    draftContacts: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:draft-contacts",
      tag: NUKO_BOT_CHAT_WS_METHODS.draftContacts,
      staleTimeMs: 60_000,
    }),
    /** Per Bot, its question cards that wait on the user, for Needs you. */
    questionsWaiting: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:questions-waiting",
      tag: NUKO_BOT_CHAT_WS_METHODS.questionsWaiting,
    }),
    /** Per Bot, its open proposals and pending suggestions, for Needs you. */
    proposalsWaiting: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:proposals-waiting",
      tag: NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting,
    }),
    waitingOnBots: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:waiting-on-bots",
      tag: NUKO_BOT_CHAT_WS_METHODS.waitingOnBots,
    }),
    undoMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:undo-memory",
      tag: NUKO_BOT_CHAT_WS_METHODS.undoMemory,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.saveId]),
      },
    }),
    /** Whether each of a Bot's own skills, MCP servers and secrets is on its machine. */
    inspectTools: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:inspect-tools",
      tag: NUKO_BOT_CHAT_WS_METHODS.inspectTools,
      // It reads skill folders and 1Password, so a page open for a while asks again only now and then.
      staleTimeMs: 30_000,
    }),
    /** The same check asked once, for a caller that must not read another caller's answer. */
    inspectToolsOnce: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:inspect-tools-once",
      tag: NUKO_BOT_CHAT_WS_METHODS.inspectTools,
    }),
    /** The Bot's machines besides its home, for the chips on Skills & tools. */
    toolMachines: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:tool-machines",
      tag: NUKO_BOT_CHAT_WS_METHODS.toolMachines,
      staleTimeMs: 60_000,
    }),
    /** The Bot's names as one of those machines sees them, asked over the peer link. */
    inspectToolsOn: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:inspect-tools-on",
      tag: NUKO_BOT_CHAT_WS_METHODS.inspectToolsOn,
      // Each answer reads the Bot's secrets in 1Password on that machine, so it is asked on demand
      // and shows its age, never on a timer.
      staleTimeMs: 30_000,
    }),
    /** Which of the Bot's own tools it handed each worker it shows. */
    workerTools: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:worker-tools",
      tag: NUKO_BOT_CHAT_WS_METHODS.workerTools,
    }),
    /** Saves a value for one of the Bot's secret names to its machine's vault. */
    addToolSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:add-tool-secret",
      tag: NUKO_BOT_CHAT_WS_METHODS.addToolSecret,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.name]),
      },
    }),
    tryToolAgain: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:try-tool-again",
      tag: NUKO_BOT_CHAT_WS_METHODS.tryToolAgain,
    }),
    /** A project's skills and MCP servers, for the New Bot sheet before the Bot exists. */
    projectTools: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:project-tools",
      tag: NUKO_BOT_CHAT_WS_METHODS.projectTools,
      staleTimeMs: 30_000,
    }),
    recordSeen: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:record-seen",
      tag: NUKO_BOT_CHAT_WS_METHODS.recordSeen,
    }),
    setDesktopPresence: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:push:set-desktop-presence",
      tag: NUKO_PUSH_WS_METHODS.setDesktopPresence,
    }),
    /** This server's copy of the Bot roster layout. */
    sidebarLayout: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:sidebar-layout",
      tag: NUKO_BOT_CHAT_WS_METHODS.sidebarLayout,
    }),
    setSidebarLayout: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:set-sidebar-layout",
      tag: NUKO_BOT_CHAT_WS_METHODS.setSidebarLayout,
    }),
    dismissListedOpenWork: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:dismiss-listed-open-work",
      tag: NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.itemId, input.round]),
      },
    }),
    dismissOpenWork: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:dismiss-open-work",
      tag: NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.itemId]),
      },
    }),
  };
}

export interface NukoSeenMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}

const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

/**
 * Reports each `send_to_user` bubble once per app run, when the user can see it. A failed report
 * (a dropped connection, an older server) is sent again a few times with its first time, then
 * forgotten, so the next sighting tries again.
 */
export function createNukoMessageSeenReporter(input: {
  readonly command: ReturnType<typeof createBotChatEnvironmentAtoms>["recordSeen"];
  readonly client: NukoMessageSeenClient;
  readonly appVersion: string;
}) {
  const reported = new Set<string>();
  return (registry: AtomRegistry.AtomRegistry, message: NukoSeenMessage) => {
    const key = JSON.stringify([message.environmentId, message.threadId, message.itemId]);
    if (reported.has(key)) return;
    reported.add(key);
    const target = {
      environmentId: message.environmentId,
      input: {
        threadId: message.threadId,
        itemId: message.itemId,
        client: input.client,
        appVersion: input.appVersion,
        seenAt: new Date().toISOString(),
      },
    };
    const send = (attempt: number) =>
      void runAtomCommand(registry, input.command, target, { reportFailure: false }).then(
        (result) => {
          if (!AsyncResult.isFailure(result)) return;
          const delay = RETRY_DELAYS_MS[attempt];
          if (delay === undefined) reported.delete(key);
          else setTimeout(() => send(attempt + 1), delay);
        },
      );
    send(0);
  };
}

export interface NukoDesktopPresenceReport {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}

/**
 * Reports whether the user is actively viewing a Bot's chat on desktop or web so the server can
 * downgrade non-urgent phone alert pushes to silent background updates while active.
 */
export function createNukoDesktopPresenceReporter(input: {
  readonly command: ReturnType<typeof createBotChatEnvironmentAtoms>["setDesktopPresence"];
  readonly client: NukoDesktopPresenceClient;
}) {
  return (registry: AtomRegistry.AtomRegistry, target: NukoDesktopPresenceReport) => {
    void runAtomCommand(
      registry,
      input.command,
      {
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          client: input.client,
        },
      },
      { reportFailure: false },
    );
  };
}

export function createWaitingOnBotsAtom(
  environmentsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "connection">>
  >,
  { waitingOnBots }: Pick<ReturnType<typeof createBotChatEnvironmentAtoms>, "waitingOnBots">,
) {
  return Atom.family((threadId: ThreadId) =>
    Atom.make((get) =>
      [...get(environmentsAtom)].flatMap(([environmentId, { connection }]) =>
        connection.phase === "connected"
          ? AsyncResult.getOrElse(
              get(waitingOnBots({ environmentId, input: { threadId } })),
              () => [],
            )
          : [],
      ),
    ),
  );
}
