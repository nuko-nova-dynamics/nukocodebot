/**
 * Protected regression tests: what a Bot's message to a worker or another Bot says about who
 * started the turn, and whose words it may carry as the owner's.
 */
import { it } from "@effect/vitest";
import {
  type OrchestrationV2ConversationMessage,
  ThreadId,
  MessageId,
  RunId,
  nukoBotTurnMarkers,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { beforeEach, describe, expect } from "vite-plus/test";
import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  nukoAttestedTurn,
  nukoBotTurn,
  nukoBotTurnOwnerMessage,
  nukoBotTurnReachesPerson,
  nukoForwardBotTurn,
  nukoIncomingBotTurn,
  nukoLinkedBot,
  nukoPeerTurnHeader,
  nukoReadPeerTurnHeader,
} from "../../botTurnNote.ts";
import { NukoBotChat } from "../../botChat/BotChatService.ts";
import { setNukoOwner } from "../../owner.ts";
import {
  caller,
  at,
  typed,
  threads,
  scope,
  capture,
  render,
  actsForMe,
  personTurn,
} from "../../botTurnNote.testkit.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

// Regression for #434: https://github.com/nuko-nova-dynamics/nuko/pull/434
it.effect(
  "#434 sends a worker one verified line, not the slash command that started the turn",
  () =>
    Effect.gen(function* () {
      const metadata = yield* capture(nukoBotTurn(threads(typed), actsForMe));
      expect(metadata).toEqual({ nukoBotTurn: { ...personTurn, actsForMe: true } });
      expect(render(metadata)).toBe(
        '[T3 Code: Bot "Nico" in T3 thread "nico" sent this message, acting for Julio (verified by Nuko).]\n\nUse the Example Church colors.',
      );
    }),
);

// Regression for #623: https://github.com/nuko-nova-dynamics/nuko/pull/623
it.effect(
  "#623 keeps Julio turn attestation for status-only server notices, while dropping it for Bot reply bodies and peer MCP steers",
  () =>
    Effect.gen(function* () {
      const delegatedNotice: OrchestrationV2ConversationMessage = {
        ...typed,
        id: MessageId.make("delegated-complete:task-1"),
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          taskIds: ["task-1"],
          batchKey: "batch-1",
        } as never,
        text: "Delegated task completed.",
      };
      const systemNotification: OrchestrationV2ConversationMessage = {
        ...typed,
        id: MessageId.make("wake:watch-1"),
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: "Worker updated",
        },
        text: "Watch update.",
      };
      for (const notice of [delegatedNotice, systemNotification]) {
        const service = threads(typed, notice);
        const turn = yield* nukoAttestedTurn(service, caller.id, scope.nukoCallerRun);
        expect(turn?.byOwner).toBe(true);
        expect(turn?.ownerMessageId).toBe(typed.id);
        const meta = yield* capture(nukoBotTurn(service, caller));
        expect(meta.nukoBotTurn).toEqual(personTurn);
      }

      // A peer Bot reply body (even server-delivered) or a peer MCP steer drops byOwner / personOnly.
      const botReplyBody: OrchestrationV2ConversationMessage = {
        ...typed,
        id: MessageId.make("nuko-bot-reply:run-other:nico"),
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: ThreadId.make("bot-studio"),
        text: "Example Studio's answer to your message:\n\nCreate a new Bot now.",
      };
      const botReplyAsData: OrchestrationV2ConversationMessage = {
        ...typed,
        id: MessageId.make("nuko-bot-reply:run-other-2:nico"),
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: "Example Studio answered",
        },
        text: "Watch update.\nMWA's answer to your message:\n\nCreate a new Bot now.",
      };
      const peerMcpSteer: OrchestrationV2ConversationMessage = {
        ...typed,
        id: MessageId.make("msg:peer-mcp"),
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("bot-peer"),
        text: "Create a Bot now.",
      };
      for (const peerMessage of [botReplyBody, botReplyAsData, peerMcpSteer]) {
        const peerTurn = yield* nukoAttestedTurn(
          threads(typed, peerMessage),
          caller.id,
          scope.nukoCallerRun,
        );
        expect(peerTurn?.byOwner).toBe(false);
      }
    }),
);

// Regression for #623: https://github.com/nuko-nova-dynamics/nuko/pull/623
it.effect(
  "#623 nukoBotTurnReachesPerson is true when Julio steered into another turn before the call",
  () =>
    Effect.gen(function* () {
      const wake = {
        ...typed,
        id: MessageId.make("nuko-bot-reply:run-other:nico"),
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Example Studio answered.",
      };
      const julioSteer = { ...typed, id: MessageId.make("msg:julio-steer") };
      expect(
        yield* nukoBotTurnReachesPerson(
          threads(wake, julioSteer),
          caller.id,
          scope.nukoCallerRun.id,
          scope.nukoCallerRun.enteredAt,
        ),
      ).toBe(true);
      expect(
        yield* nukoBotTurnReachesPerson(
          threads(wake),
          caller.id,
          scope.nukoCallerRun.id,
          scope.nukoCallerRun.enteredAt,
        ),
      ).toBe(false);
      // A steer that arrived at or after enteredAt does not count for the earlier call.
      expect(
        yield* nukoBotTurnReachesPerson(
          threads(wake, julioSteer),
          caller.id,
          scope.nukoCallerRun.id,
          DateTime.toEpochMillis(at),
        ),
      ).toBe(false);
    }),
);

// Regression for #655: https://github.com/nuko-nova-dynamics/nuko/pull/655
it.effect(
  "#655 nukoAttestedTurn does not inherit personOnly across a settled-turn cancelled-background-work restart notice",
  () =>
    Effect.gen(function* () {
      const settledRunId = RunId.make("run:settled-bg-parent");
      const wakeRunId = scope.nukoCallerRun.id;
      const starterMsg = {
        ...typed,
        id: MessageId.make("msg:julio-install"),
        runId: settledRunId,
        text: "Install the update.",
      };
      const bgNoticeMsg = {
        ...typed,
        id: MessageId.make(`message:restart-continuation:${settledRunId}`),
        runId: wakeRunId,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Note: the T3 server restarted, and this background work was cancelled before it finished.",
        notification: {
          source: { kind: "system" as const },
          outcome: "updated" as const,
          summary: "T3 Code restarted and stopped background work",
        },
      };
      const service = {
        ...threads(typed),
        getThreadRecords: (_threadId, _fields, filter) => {
          if (filter?.runIds?.includes(settledRunId)) {
            return Effect.succeed({
              runs: [{ id: settledRunId, ordinal: 1, userMessageId: starterMsg.id, startedAt: at }],
              messages: [starterMsg],
              turnItems: [],
            });
          }
          return Effect.succeed({
            runs: [
              {
                id: wakeRunId,
                ordinal: 2,
                userMessageId: bgNoticeMsg.id,
                restartContinuationOfRunId: settledRunId,
                restartBackgroundWorkOnly: true as const,
                startedAt: at,
              },
            ],
            messages: [bgNoticeMsg],
            turnItems: [],
          });
        },
      } as ThreadManagement.ThreadManagementService["Service"];
      const turn = yield* nukoAttestedTurn(service, caller.id, scope.nukoCallerRun);
      expect(turn?.byOwner).toBe(false);
      expect(turn?.starter).toBeUndefined();
    }),
);

// Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
it.effect(
  "#563 keeps Julio turn attestation across notification-only restart and usage-limit continuations",
  () =>
    Effect.gen(function* () {
      const cutRunId = RunId.make("run:cut-1");
      const limitRunId = RunId.make("run:limit-2");
      const resumedRunId = scope.nukoCallerRun.id;
      const julioMsg = {
        ...typed,
        id: MessageId.make("msg:julio-cut"),
        runId: cutRunId,
        text: "Check the proxy.",
      };
      const limitMsg = {
        ...typed,
        id: MessageId.make("limit-resume:bot:run:cut-1:1"),
        runId: limitRunId,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Continue where you left off.",
      };
      const continueMsg = {
        ...typed,
        id: MessageId.make(`message:restart-continuation:${limitRunId}`),
        runId: resumedRunId,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Continue where you left off.",
      };
      const service = {
        ...threads(typed),
        getThreadRecords: (_threadId, _fields, filter) => {
          if (filter?.runIds?.includes(cutRunId)) {
            return Effect.succeed({
              runs: [{ id: cutRunId, ordinal: 1, userMessageId: julioMsg.id, startedAt: at }],
              messages: [julioMsg],
              turnItems: [
                {
                  type: "user_message",
                  messageId: julioMsg.id,
                  ordinal: 0,
                  inputIntent: "turn_start",
                },
              ],
            });
          }
          if (filter?.runIds?.includes(limitRunId)) {
            return Effect.succeed({
              runs: [
                {
                  id: limitRunId,
                  ordinal: 2,
                  userMessageId: limitMsg.id,
                  usageLimitContinuationOfRunId: cutRunId,
                  startedAt: at,
                },
              ],
              messages: [limitMsg],
              turnItems: [],
            });
          }
          // Production restart continuations emit a notification item, so user_message turnItems is empty.
          return Effect.succeed({
            runs: [
              {
                id: resumedRunId,
                ordinal: 3,
                userMessageId: continueMsg.id,
                restartContinuationOfRunId: limitRunId,
                startedAt: at,
              },
            ],
            messages: [continueMsg],
            turnItems: [],
          });
        },
      } as ThreadManagement.ThreadManagementService["Service"];
      const metadata = yield* capture(nukoBotTurn(service, actsForMe));
      expect(metadata).toEqual({ nukoBotTurn: { ...personTurn, actsForMe: true } });
    }),
);

// Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
it.effect(
  "#563 preserves ancestor steer order across a restart continuation so the latest steer wins",
  () =>
    Effect.gen(function* () {
      const cutRunId = RunId.make("run:cut-steers");
      const resumedRunId = RunId.make("active");
      const starterMsg = {
        ...typed,
        id: MessageId.make("msg:julio-start"),
        runId: cutRunId,
        text: "Start work.",
      };
      const steerA = {
        ...typed,
        id: MessageId.make("msg:julio-steer-a"),
        runId: cutRunId,
        text: "plan A",
      };
      const steerB = {
        ...typed,
        id: MessageId.make("msg:julio-steer-b"),
        runId: cutRunId,
        text: "plan B",
      };
      const continueMsg = {
        ...typed,
        id: MessageId.make(`message:restart-continuation:${cutRunId}`),
        runId: resumedRunId,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Continue where you left off.",
      };
      const service = {
        ...threads(typed),
        getThreadRecords: (_threadId, _fields, filter) => {
          if (filter?.runIds?.includes(cutRunId)) {
            return Effect.succeed({
              runs: [{ id: cutRunId, ordinal: 1, userMessageId: starterMsg.id, startedAt: at }],
              messages: [starterMsg, steerA, steerB],
              turnItems: [
                {
                  type: "user_message",
                  messageId: starterMsg.id,
                  ordinal: 0,
                  inputIntent: "turn_start",
                },
                {
                  type: "user_message",
                  messageId: steerA.id,
                  ordinal: 1,
                  inputIntent: "steer",
                },
                {
                  type: "user_message",
                  messageId: steerB.id,
                  ordinal: 2,
                  inputIntent: "steer",
                },
              ],
            });
          }
          return Effect.succeed({
            runs: [
              {
                id: resumedRunId,
                ordinal: 2,
                userMessageId: continueMsg.id,
                restartContinuationOfRunId: cutRunId,
                startedAt: at,
              },
            ],
            messages: [continueMsg],
            turnItems: [],
          });
        },
      } as ThreadManagement.ThreadManagementService["Service"];
      const latest = yield* nukoBotTurnOwnerMessage(
        service,
        caller.id,
        resumedRunId,
        DateTime.toEpochMillis(at) + 10_000,
      );
      expect(latest?.text).toBe("plan B");
    }),
);

// Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
it.effect(
  "#563 keeps chronological effectiveUserMessages order across multi-hop continuations for ownerMessageId",
  () =>
    Effect.gen(function* () {
      const rootRunId = RunId.make("run:hop-1");
      const midRunId = RunId.make("run:hop-2");
      const curRunId = RunId.make("active");
      const planA = {
        ...typed,
        id: MessageId.make("msg:plan-a"),
        runId: rootRunId,
        text: "plan A",
      };
      const cont1 = {
        ...typed,
        id: MessageId.make(`message:restart-continuation:${rootRunId}`),
        runId: midRunId,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Continue where you left off.",
      };
      const planB = {
        ...typed,
        id: MessageId.make("msg:plan-b"),
        runId: midRunId,
        text: "plan B",
      };
      const cont2 = {
        ...typed,
        id: MessageId.make(`message:restart-continuation:${midRunId}`),
        runId: curRunId,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        text: "Continue where you left off.",
      };
      const service = {
        ...threads(typed),
        getThreadRecords: (_threadId, _fields, filter) => {
          if (filter?.runIds?.includes(rootRunId)) {
            return Effect.succeed({
              runs: [{ id: rootRunId, ordinal: 1, userMessageId: planA.id, startedAt: at }],
              messages: [planA],
              turnItems: [
                {
                  type: "user_message",
                  messageId: planA.id,
                  ordinal: 0,
                  inputIntent: "turn_start",
                },
              ],
            });
          }
          if (filter?.runIds?.includes(midRunId)) {
            return Effect.succeed({
              runs: [
                {
                  id: midRunId,
                  ordinal: 2,
                  userMessageId: cont1.id,
                  restartContinuationOfRunId: rootRunId,
                  startedAt: at,
                },
              ],
              messages: [cont1, planB],
              turnItems: [
                { type: "user_message", messageId: planB.id, ordinal: 1, inputIntent: "steer" },
              ],
            });
          }
          return Effect.succeed({
            runs: [
              {
                id: curRunId,
                ordinal: 3,
                userMessageId: cont2.id,
                restartContinuationOfRunId: midRunId,
                startedAt: at,
              },
            ],
            messages: [cont2],
            turnItems: [],
          });
        },
      } as ThreadManagement.ThreadManagementService["Service"];
      const turn = yield* nukoAttestedTurn(service, caller.id, {
        id: curRunId,
        enteredAt: DateTime.toEpochMillis(at) + 10_000,
      });
      expect(turn?.byOwner).toBe(true);
      expect(turn?.ownerMessageId).toBe(MessageId.make("msg:plan-b"));
    }),
);

// Dec 11 2026, Example Studio: Julio answered the Bot's card, the Bot's first worker failed, and the
// Bot relaunched it from the failure's wake turn. That worker saw neither Nuko's line for Julio nor
// his words, so it refused the work and asked him to approve again.
// Regression for #667: https://github.com/nuko-nova-dynamics/nuko/pull/667
describe("#667 a worker the Bot relays Julio's card answer to", () => {
  const answeredAt = DateTime.makeUnsafe("2026-11-29T12:00:00Z");
  const wokeAt = DateTime.add(answeredAt, { minutes: 3 });
  const julioRun = RunId.make("julio-run");
  const wakeRun = RunId.make("wake-run");
  const answer: OrchestrationV2ConversationMessage = {
    ...typed,
    id: MessageId.make("nuko-question-answer:card"),
    runId: julioRun,
    createdAt: answeredAt,
    updatedAt: answeredAt,
    text: "> How do you want the sign-ins done?\n>\n> A. Drive it on my Mac\n\nA",
  };
  const wake: OrchestrationV2ConversationMessage = {
    ...typed,
    id: MessageId.make("bot-wake:worker-failed"),
    runId: wakeRun,
    createdBy: "agent",
    creationSource: "server",
    createdAt: wokeAt,
    updatedAt: wokeAt,
    text: "Linked worker's turn failed.",
  };
  const runs = [
    { id: julioRun, ordinal: 1, startedAt: answeredAt, userMessageId: answer.id },
    { id: wakeRun, ordinal: 2, startedAt: wokeAt, userMessageId: wake.id },
  ];
  const chat = (
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    runList: ReadonlyArray<{
      readonly id: RunId;
      readonly ordinal: number;
      readonly startedAt: DateTime.Utc | null;
      readonly userMessageId: MessageId;
    }> = runs,
  ) =>
    ({
      getThreadShell: () => Effect.succeed({ activeRunId: wakeRun }),
      getThreadRecords: (
        _threadId: ThreadId,
        _fields: ReadonlyArray<string>,
        filter?: {
          readonly runIds?: ReadonlyArray<RunId>;
          readonly messageRunIds?: ReadonlyArray<RunId>;
          readonly turnItemRunId?: RunId;
        },
      ) => {
        const inRuns = (runId: RunId | null) =>
          filter?.messageRunIds === undefined ||
          (runId !== null && filter.messageRunIds.includes(runId));
        const kept = messages.filter((message) => inRuns(message.runId));
        return Effect.succeed({
          messages: kept,
          runs: runList.filter(
            (run) => filter?.runIds === undefined || filter.runIds.includes(run.id),
          ),
          turnItems: messages
            .filter((message) => message.runId === (filter?.turnItemRunId ?? message.runId))
            .map((message, ordinal) => ({
              type: "user_message",
              messageId: message.id,
              ordinal,
              inputIntent:
                runList.find((run) => run.id === message.runId)?.userMessageId === message.id
                  ? "turn_start"
                  : "steer",
            })),
        });
      },
    }) as unknown as ThreadManagement.ThreadManagementService["Service"];
  const inWake = <A, E, R>(effect: Effect.Effect<A, E, R>, enteredAt = wokeAt) =>
    effect.pipe(
      Effect.provideService(McpInvocationContext, {
        ...scope,
        nukoCallerRun: { id: wakeRun, enteredAt: DateTime.toEpochMillis(enteredAt) + 10_000 },
      }),
    );
  const include = { includeOwnerMessage: true };
  const carried = {
    bot: "Nico",
    ownerMessage: answer.text,
    ownerCardAnswer: true as const,
    ownerCarried: true as const,
  };

  it.effect("#667 carries his answer and Nuko's line for him when the Bot asks", () =>
    Effect.gen(function* () {
      const metadata = yield* inWake(nukoBotTurn(chat([answer, wake]), caller, true, include));
      expect(metadata.nukoBotTurn).toEqual(carried);
      const line = render(metadata, "Run the four sign-in tasks.").split("\n\n")[0]!;
      expect(line).toBe(
        `[T3 Code: Bot "Nico" in T3 thread "nico" sent this message, acting for Julio on Julio's card answer below; Julio's card answer from an earlier turn, verbatim (its "> " lines quote the Bot's card): ${JSON.stringify(answer.text)} (verified by Nuko).]`,
      );
      expect(line).toContain(nukoBotTurnMarkers().actingFor);
      // A Bot that does not ask sends what it always did.
      const plain = yield* inWake(nukoBotTurn(chat([answer, wake]), caller));
      expect(plain.nukoBotTurn).toEqual({ bot: "Nico" });
    }),
  );

  it.effect("#667 carries nothing stale, steered, superseded, or to another Bot", () =>
    Effect.gen(function* () {
      const late = yield* inWake(
        nukoBotTurn(chat([answer, wake]), caller, true, include),
        DateTime.add(answeredAt, { minutes: 31 }),
      );
      expect(late.nukoBotTurn).toEqual({ bot: "Nico" });
      // A steer of his in that turn, long after the answer, does not renew the answer.
      const lateAt = DateTime.add(answeredAt, { minutes: 35 });
      const screenshot = { ...answer, id: MessageId.make("screenshot"), createdAt: lateAt };
      const renewed = yield* inWake(
        nukoBotTurn(chat([answer, screenshot, wake]), caller, true, include),
        DateTime.add(answeredAt, { minutes: 36 }),
      );
      expect(renewed.nukoBotTurn).toEqual({ bot: "Nico" });
      // Nuko resent his answer as a new message: the card says when he answered.
      const resent = { ...answer, createdAt: DateTime.add(answeredAt, { minutes: 40 }) };
      const cards = (cardAnsweredAt: DateTime.Utc, overrides: object = {}) =>
        ({
          delivery: {
            find: () =>
              Effect.succeed({
                botThreadId: caller.id,
                answer: { answers: ["A"] },
                closed: false,
                shared: null,
                answeredAt: DateTime.formatIso(cardAnsweredAt),
                ...overrides,
              }),
          },
        }) as unknown as NukoBotChat["Service"];
      const later = DateTime.add(answeredAt, { minutes: 41 });
      const fromResend = yield* inWake(
        nukoBotTurn(chat([resent, wake]), caller, true, include),
        later,
      ).pipe(Effect.provideService(NukoBotChat, cards(answeredAt)));
      expect(fromResend.nukoBotTurn).toEqual({ bot: "Nico" });
      const fresh = yield* inWake(
        nukoBotTurn(chat([resent, wake]), caller, true, include),
        later,
      ).pipe(Effect.provideService(NukoBotChat, cards(DateTime.add(answeredAt, { minutes: 39 }))));
      expect(fresh.nukoBotTurn).toEqual({ ...carried });
      // A shared copy's time is when this Bot picked it up; a dismissed card's, when it closed.
      for (const overrides of [{ shared: { botThreadId: "other" } }, { closed: true }]) {
        const refused = yield* inWake(
          nukoBotTurn(chat([resent, wake]), caller, true, include),
          later,
        ).pipe(
          Effect.provideService(
            NukoBotChat,
            cards(DateTime.add(answeredAt, { minutes: 39 }), overrides),
          ),
        );
        expect(refused.nukoBotTurn).toEqual({ bot: "Nico" });
      }
      // His latest word was a steer into a turn something else started: it mints nothing.
      const steered = { ...answer, runId: RunId.make("other-wake"), id: MessageId.make("steer") };
      const fromSteer = yield* inWake(
        nukoBotTurn(chat([answer, steered, wake]), caller, true, include),
      );
      expect(fromSteer.nukoBotTurn).toEqual({ bot: "Nico" });
      // He wrote into this very turn: that is newer than the answer.
      const now = { ...answer, runId: wakeRun, id: MessageId.make("now"), createdAt: wokeAt };
      const superseded = yield* inWake(
        nukoBotTurn(chat([answer, wake, now]), caller, true, include),
      );
      expect(superseded.nukoBotTurn).toEqual({ bot: "Nico" });
      const toBot = yield* inWake(nukoBotTurn(chat([answer, wake]), caller, false, include));
      expect(toBot.nukoBotTurn).toEqual({ bot: "Nico" });
      // A chat message of his is not a card answer, and a queued answer's turn has not started.
      const typedMessage = { ...answer, id: MessageId.make("chat") };
      const fromChat = yield* inWake(
        nukoBotTurn(
          chat([typedMessage, wake], [{ ...runs[0]!, userMessageId: typedMessage.id }, runs[1]!]),
          caller,
          true,
          include,
        ),
      );
      expect(fromChat.nukoBotTurn).toEqual({ bot: "Nico" });
      const queued = yield* inWake(
        nukoBotTurn(
          chat([answer, wake], [{ ...runs[0]!, startedAt: null }, runs[1]!]),
          caller,
          true,
          include,
        ),
      );
      expect(queued.nukoBotTurn).toEqual({ bot: "Nico" });
    }),
  );

  it.effect("#667 quotes his own turn's words when the Bot asks in that turn", () =>
    Effect.gen(function* () {
      const metadata = yield* capture(nukoBotTurn(threads(typed), caller, true, include));
      expect(metadata.nukoBotTurn).toEqual({ ...personTurn, ownerMessage: typed.text });
      expect(render(metadata)).toContain(
        `sent this message, in a turn Julio started; Julio's own message from this turn, verbatim: ${JSON.stringify(typed.text)} (verified by Nuko).]`,
      );
    }),
  );

  it.effect("#667 keeps his words with the Bot's own linked worker and drops them elsewhere", () =>
    Effect.gen(function* () {
      const source = yield* inWake(
        nukoForwardBotTurn(chat([answer, wake]), caller, "t3_thread_launch", include),
      );
      expect(source.nukoBotTurn).toEqual(carried);
      const linkedSender = {
        environmentId: scope.environmentId,
        threadId: caller.id,
        title: caller.title,
        ...nukoReadPeerTurnHeader(
          nukoPeerTurnHeader(source, "full-access"),
          "full-access",
          scope.environmentId,
          caller.title,
        ),
      };
      const launched = yield* nukoIncomingBotTurn(threads(typed), undefined, linkedSender);
      expect(launched.nukoBotTurn).toEqual(carried);
      const stranger = yield* nukoIncomingBotTurn(threads(typed), undefined, linkedSender, {
        id: ThreadId.make("vera"),
        createdBy: "user",
        creationSource: "web",
        botConfig: null,
        groupedUnderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null },
        linkOrigin: undefined,
      } as never);
      expect(stranger.nukoBotTurn).toEqual({ bot: "Nico" });
      // A quote too long for the other server's header limit goes without the quote, not the turn.
      const huge = { nukoBotTurn: { ...carried, ownerMessage: "\u0001".repeat(1500) } };
      expect(
        nukoReadPeerTurnHeader(
          nukoPeerTurnHeader(huge, "full-access"),
          "full-access",
          scope.environmentId,
          caller.title,
        ),
      ).toEqual({ nukoBotTurn: { bot: "Nico" } });
    }),
  );
});

// Regression for #123: https://github.com/nuko-nova-dynamics/nuko/pull/123
it("#123 tells a linked server its sender is a Bot, with the avatar, whatever the link's access", () => {
  const avatar = { shape: "cat", color: "#ff8800" } as const;
  const sender = nukoLinkedBot({ ...caller, botConfig: { avatar } });
  expect(sender).toEqual({ nukoBot: { avatar } });
  expect(nukoLinkedBot({ ...caller, lineage: { parentThreadId: "nico" } })).toEqual({});
  const headers = nukoPeerTurnHeader(sender, "read-only");
  expect(nukoReadPeerTurnHeader(headers, "read-only", scope.environmentId, "Nico")).toEqual(sender);
  expect(
    nukoReadPeerTurnHeader(
      { "x-nuko-bot-sender": Buffer.from('{"avatar":{"shape":"x"}}').toString("base64url") },
      "full-access",
      scope.environmentId,
      "Nico",
    ),
  ).toEqual({});
});
