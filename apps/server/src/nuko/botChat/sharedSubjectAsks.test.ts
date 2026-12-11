import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeOrchestration, provideBots } from "../../bots/BotTestkit.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { makeNukoAskSourcePort } from "../askSourcePort.ts";
import { NukoAskSourceHolder, type NukoAskSourcePort, nukoSubjectKey } from "./askSource.ts";
import { nukoBotAskAction } from "./askTool.ts";
import * as NukoBotChat from "./BotChatService.ts";
import { makeNukoQuestionDelivery } from "./questions.ts";
import { nukoPeerSharedAskAction } from "./sharedAskPeer.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../owner.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

type Chat = NukoBotChat.NukoBotChat["Service"];

const home = EnvironmentId.make("env-hermes-home");
const oled = EnvironmentId.make("env-oled");
const hermes = { environmentId: home, label: "hermes-home" };
const oledLink = { environmentId: oled, label: "OLED" };
const mwai = ThreadId.make("bot-miami-web-ai");
const jwc = ThreadId.make("bot-jwc");
const studio = ThreadId.make("bot-acme-studio");
const titles = new Map<string, string>([
  [mwai, "Miami Web AI"],
  [jwc, "JWC"],
  [studio, "Acme Studio"],
]);
/** The Behest mail thread of the email both Bots read. */
const mailThread = "thr_19c3a7f2e5d0";
const question = "Dana asks whether the Sunday livestream can run from the new booth. Say yes?";
const options = [{ label: "Yes" }, { label: "No, ask him to wait" }];

/** A server's own card store: hermes-home and the OLED each have their own database. */
const chatOnServer = Effect.gen(function* () {
  const context = yield* Layer.build(
    Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-shared-subject-test-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  return Context.get(context, NukoBotChat.NukoBotChat);
});

const threadsMock = (shells: Map<ThreadId, unknown>) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed({
        ...(shells.get(id) as object),
        activeRunId: RunId.make(`run-${id}`),
      } as never),
    getThreadRecords: () => Effect.succeed({ messages: [] } as never),
  });

/** `t3_bot_ask` as one Bot calls it on the server `environmentId` whose cards are `chat`. */
const asBot = (
  environmentId: EnvironmentId,
  botId: ThreadId,
  chat: Chat,
  port?: NukoAskSourcePort,
  /** Bots Julio archived. */
  archived: ReadonlyArray<ThreadId> = [],
) => {
  const orchestration = makeOrchestration();
  const shells = new Map(
    [...titles].map(([id, title]) => [
      ThreadId.make(id),
      orchestration.addThread(ThreadId.make(id), {
        botConfig: {} as ThreadBotConfig,
        title,
        ...(archived.includes(ThreadId.make(id)) ? { archivedAt: "1970-01-01T00:00:00.000Z" } : {}),
      }),
    ]),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(NukoBotChat.NukoBotChat, chat),
      Effect.provideService(NukoAskSourceHolder, port === undefined ? {} : { port }),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "shared-subject-test",
        client: undefined,
        thread: {
          threadId: botId,
          providerSessionId: `provider-${botId}`,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
      provideBots({
        ...orchestration,
        layer: Layer.merge(orchestration.layer, threadsMock(shells as never)),
      }),
    );
};

/**
 * The port on `from`, reaching the server `to` (whose cards are `there`) through its link: each
 * forwarded call runs `t3_bot_linked_shared_ask` there as the link's client, for the Bot here.
 */
const linkedPort = (
  from: { readonly environmentId: EnvironmentId; readonly label: string },
  to: { readonly environmentId: EnvironmentId; readonly label: string; readonly chat: Chat },
  link: { readonly access: "full-access" | "read-only"; readonly back: boolean } = {
    access: "full-access",
    back: true,
  },
) =>
  makeNukoAskSourcePort({
    environmentId: from.environmentId,
    threads: {
      getThreadShell: () => Effect.die("not used"),
      getThreadRecords: () => Effect.die("not used"),
      dispatch: () => Effect.die("not used"),
    },
    forwarding: {
      call: ((
        scope: { readonly thread: { readonly threadId: ThreadId } },
        _tool: unknown,
        environmentId: EnvironmentId,
        params: never,
      ) =>
        environmentId !== to.environmentId
          ? Effect.die("no such link")
          : nukoPeerSharedAskAction(params).pipe(
              Effect.provideService(NukoBotChat.NukoBotChat, to.chat),
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                environmentId: to.environmentId,
                capabilities: new Set(["orchestration"] as const),
                issuedAt: 1,
                requestNamespace: "link",
                client: {
                  sessionId: "link-session",
                  label: "link",
                  access: link.access,
                  linked: true,
                  peerEnvironmentId: from.environmentId,
                  senderThread: {
                    environmentId: from.environmentId,
                    threadId: scope.thread.threadId,
                    title: titles.get(scope.thread.threadId)!,
                  },
                },
              } as never),
              Effect.provideService(PeerLinks, {
                get: () =>
                  Effect.succeed(link.back ? Option.some({ label: from.label }) : Option.none()),
              } as never),
              Effect.provideService(ThreadManagementService.ThreadManagementService, {
                getThreadShell: (id: ThreadId) => Effect.succeed({ title: titles.get(id) }),
              } as never),
            )) as never,
      readThread: () => Effect.die("not used"),
      links: () =>
        Effect.succeed({
          environmentId: from.environmentId,
          notListed: "",
          links: [
            {
              environmentId: to.environmentId,
              label: to.label,
              status: "reachable",
              access: "full-access",
              expiresAt: "2027-01-01T00:00:00.000Z",
              lastError: null,
            },
          ],
        } as never),
    },
    scopeFor: (botThreadId) => Effect.succeed({ thread: { threadId: botThreadId } } as never),
  });

/** A server's answer delivery over Bot threads whose held answers start at once. */
const deliveryOn = (chat: Chat, port?: NukoAskSourcePort, refuse?: ThreadId) => {
  const sent: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
  const runs = new Map<string, OrchestrationV2Run>();
  const messages = new Map<string, { readonly runId: RunId }>();
  return {
    sent,
    make: makeNukoQuestionDelivery({
      chat,
      projections: {
        findThread: (id) => Effect.succeed({ id, archivedAt: null, deletedAt: null } as never),
        getMessagesById: (_threadId, ids) =>
          Effect.succeed(
            new Map(
              ids.flatMap((id) => (messages.has(id) ? [[id, messages.get(id)]] : [])),
            ) as never,
          ),
        getRun: (_threadId, runId) => Effect.succeed(runs.get(runId)),
        findFirstManualContinuation: () => Effect.succeed(undefined as never),
        getThreadRecords: () =>
          Effect.succeed({ runs: [], turnItems: [], providerTurns: [], attempts: [] } as never),
        hasRunInterruptRequest: () => Effect.succeed(false),
      },
      dispatch: (command) =>
        command.type === "message.dispatch" && command.threadId === refuse
          ? Effect.fail(new Error("refused") as never)
          : Effect.sync(() => {
              if (command.type === "message.dispatch") {
                sent.push({ threadId: command.threadId, text: command.text });
                const runId = `run-${command.messageId}`;
                messages.set(command.messageId, { runId: RunId.make(runId) });
                runs.set(runId, {
                  id: RunId.make(runId),
                  status: "queued",
                  queueHeld: true,
                  activeAttemptId: null,
                } as never);
              }
              return { sequence: 1 } as never;
            }),
      continuationPending: () => Effect.succeed(false),
      stopRequestedSince: () => Effect.succeed(false),
      ...(port === undefined ? {} : { sources: () => port }),
    }),
  };
};

const cardOf = (result: object) => {
  const card = "nukoChat" in result ? (result.nukoChat as { questionId?: string }) : undefined;
  if (card?.questionId === undefined) throw new Error("Expected a card");
  return card.questionId;
};

it("writes one key for each way a Bot may write the same item's id", () => {
  const pr = nukoSubjectKey("github.com/nuko-nova-dynamics/nuko#486");
  assert.strictEqual(pr, "subject:github.com/nuko-nova-dynamics/nuko#486");
  for (const id of [
    "https://github.com/Nuko-Nova-Dynamics/Nuko/pull/486/files?w=1#diff",
    "https://www.github.com/nuko-nova-dynamics/nuko/issues/486/",
    "Nuko-Nova-Dynamics/Nuko#486",
  ]) {
    assert.strictEqual(nukoSubjectKey(id), pr, id);
  }
  assert.strictEqual(
    nukoSubjectKey("<CAF=abc123@mail.gmail.com>"),
    nukoSubjectKey("CAF=abc123@mail.gmail.com"),
  );
  assert.strictEqual(nukoSubjectKey(`  ${mailThread} `), `subject:${mailThread}`);
  assert.isNull(nukoSubjectKey("   "));
});

it.effect(
  "two Bots asking about the same mail thread draw one card, and Julio's answer reaches both",
  () =>
    Effect.gen(function* () {
      const chat = yield* chatOnServer;
      const first = yield* asBot(
        home,
        jwc,
        chat,
      )(nukoBotAskAction({ question, options, subject: mailThread }));
      const questionId = cardOf(first);
      // The Miami Web AI Bot read the same mail and asks in its own words.
      const second = yield* asBot(
        home,
        mwai,
        chat,
      )(
        nukoBotAskAction({
          question: "Livestream from the new booth on Sunday?",
          options: [{ label: "Approve" }, { label: "Decline" }],
          subject: ` ${mailThread}`,
        }),
      );
      assert.isUndefined("nukoChat" in second ? second.nukoChat : undefined);
      assert.deepStrictEqual("sharedCard" in second ? second.sharedCard : undefined, {
        questionId,
        bot: "JWC",
      });
      assert.include(second.next, "Do not ask it again or another way.");
      assert.lengthOf(yield* chat.openQuestions(jwc), 1);
      assert.lengthOf(yield* chat.openQuestions(mwai), 0);
      // The refused Bot's chat shows no card.
      const shown = yield* Stream.runHead(chat.subscribe(mwai));
      assert.lengthOf(Option.getOrThrow(shown).questions ?? [], 0);

      const onServer = deliveryOn(chat);
      const delivery = yield* onServer.make;
      const recorded = yield* delivery.answer({
        threadId: jwc,
        questionId,
        answer: { option: 0 },
        client: "ios",
      });
      assert.isTrue(recorded.accepted);
      yield* delivery.reconcile;
      assert.deepStrictEqual(
        onServer.sent.map((message) => message.threadId),
        [jwc, mwai],
      );
      const [toOwner, toFollower] = onServer.sent;
      assert.include(toOwner!.text, "> A. Yes");
      // The follower hears the owner's question and his pick, and that the owner has it too.
      assert.include(toFollower!.text, `> ${question}`);
      assert.include(toFollower!.text, "> A. Yes");
      assert.include(toFollower!.text, "Julio answered this on JWC's card");
      assert.include(toFollower!.text, `(${mailThread})`);
      // Delivered once each, even when the Miami Web AI Bot asks again later that day.
      const again = yield* asBot(
        home,
        mwai,
        chat,
      )(nukoBotAskAction({ question, options, subject: mailThread }));
      assert.include(again.next, "Julio already answered this on JWC's card");
      yield* delivery.reconcile;
      yield* delivery.reconcile;
      assert.lengthOf(onServer.sent, 2);
    }).pipe(Effect.scoped),
);

it.effect("a named owner with they pronouns reads singular verbs after the name", () =>
  Effect.gen(function* () {
    setNukoOwner({ name: "Alex", pronouns: "they" });
    const chat = yield* chatOnServer;
    const first = yield* asBot(
      home,
      jwc,
      chat,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.include(
      first.next,
      "Alex sees the card in your chat; their answer arrives as their message.",
    );
    const second = yield* asBot(
      home,
      mwai,
      chat,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.include(second.next, "Alex is already asked about this on JWC's card");
  }).pipe(Effect.scoped),
);

// Sol round 1 on U5: Julio's answer about a mail held the draft reply to it for a day.
it.effect("a draft about a mail gets its own card, which Bots sending the same draft share", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const asked = cardOf(
      yield* asBot(home, jwc, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* chat.recordAnswer({
      threadId: jwc,
      questionId: asked,
      answer: { option: 0 },
      source: "web",
    });
    const draft = {
      kind: "email" as const,
      to: "dana@acme.example",
      body: "Yes, the booth works.",
    };
    const drafted = cardOf(
      yield* asBot(
        home,
        jwc,
        chat,
      )(nukoBotAskAction({ question: "Send this reply?", options, subject: mailThread, draft })),
    );
    assert.notStrictEqual(drafted, asked);
    const same = yield* asBot(
      home,
      mwai,
      chat,
    )(nukoBotAskAction({ question: "Send it?", options, subject: mailThread, draft }));
    assert.strictEqual("sharedCard" in same ? same.sharedCard?.questionId : undefined, drafted);
  }).pipe(Effect.scoped),
);

it.effect("a Bot on a linked machine is refused for the card there and gets its answer", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onOled = yield* chatOnServer;
    const questionId = cardOf(
      yield* asBot(oled, jwc, onOled)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    const port = linkedPort(hermes, { environmentId: oled, label: "OLED", chat: onOled });
    const refused = yield* asBot(
      home,
      mwai,
      onHome,
      port,
    )(
      nukoBotAskAction({
        question: "Livestream from the new booth on Sunday?",
        options,
        subject: mailThread,
      }),
    );
    assert.deepStrictEqual("sharedCard" in refused ? refused.sharedCard : undefined, {
      questionId,
      bot: "JWC",
      machine: "OLED",
    });
    assert.include(refused.next, "on JWC's card on OLED");
    assert.lengthOf(yield* onHome.openQuestions(mwai), 0);

    // Julio answers on the OLED; hermes-home finds it at its next look over the link.
    const oledDelivery = deliveryOn(onOled);
    yield* (yield* oledDelivery.make).answer({
      threadId: jwc,
      questionId,
      answer: { text: "Yes, but only after 10am" },
      client: "web",
    });
    const homeDelivery = deliveryOn(onHome, port);
    const looks = yield* homeDelivery.make;
    yield* looks.reconcile;
    assert.lengthOf(homeDelivery.sent, 0);
    yield* looks.followLinkedShared;
    yield* looks.reconcile;
    assert.deepStrictEqual(
      homeDelivery.sent.map((message) => message.threadId),
      [mwai],
    );
    assert.include(homeDelivery.sent[0]!.text, "Yes, but only after 10am");
    assert.include(homeDelivery.sent[0]!.text, "Julio answered this on JWC's card on OLED");
  }).pipe(Effect.scoped),
);

it.effect("Bots on two machines asking at the same moment keep the first card", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onOled = yield* chatOnServer;
    const toOled = linkedPort(hermes, { environmentId: oled, label: "OLED", chat: onOled });
    /** The port as it was when this Bot looked first, before the other machine saved its card. */
    const lookedTooEarly = (port: NukoAskSourcePort): NukoAskSourcePort => {
      let looks = 0;
      return {
        ...port,
        findSubject: (botThreadId, key, only) =>
          looks++ === 0
            ? Effect.succeed({ cards: [], reached: [home, oled] })
            : port.findSubject!(botThreadId, key, only),
      };
    };

    // Each machine saved its card before it heard of the other's. The JWC Bot's card on the
    // OLED is older: the Miami Web AI Bot's card gives way to it.
    const older = cardOf(
      yield* asBot(oled, jwc, onOled)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* TestClock.adjust("1 second");
    const later = yield* asBot(
      home,
      mwai,
      onHome,
      lookedTooEarly(toOled),
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.deepStrictEqual("sharedCard" in later ? later.sharedCard : undefined, {
      questionId: older,
      bot: "JWC",
      machine: "OLED",
    });
    assert.lengthOf(yield* onHome.openQuestions(mwai), 0);
    assert.lengthOf(yield* onOled.openQuestions(jwc), 1);

    // Saved at the same moment: both machines pick the same card, here hermes-home's.
    const issue = "https://github.com/nuko-nova-dynamics/nuko/issues/510";
    const there = cardOf(
      yield* asBot(
        oled,
        jwc,
        onOled,
      )(nukoBotAskAction({ question: "Fix the routines rate limit?", options, subject: issue })),
    );
    // A Bot on the OLED already follows the JWC Bot's card.
    yield* asBot(
      oled,
      studio,
      onOled,
    )(nukoBotAskAction({ question: "Fix the routines rate limit?", options, subject: issue }));
    const mine = yield* asBot(
      home,
      mwai,
      onHome,
      lookedTooEarly(toOled),
    )(nukoBotAskAction({ question: "Fix the routines rate limit?", options, subject: issue }));
    const kept = cardOf(mine);
    assert.deepStrictEqual((yield* onOled.questionState(there))?.closed, {
      by: "bot",
      reason: "Miami Web AI's card on hermes-home asks Julio about this",
    });
    assert.lengthOf(yield* onOled.openQuestions(jwc), 1);
    // The JWC Bot and the Bot that followed its card now follow that card, so Julio's answer
    // there reaches both.
    const keptCard = {
      environmentId: home,
      machine: "hermes-home",
      questionId: kept,
      owner: "Miami Web AI",
    };
    const waiting = yield* onOled.subjects.waiting;
    assert.deepStrictEqual(
      waiting.map((row) => [row.botThreadId, row.shared]),
      [
        [studio, keptCard],
        [jwc, keptCard],
      ],
    );
  }).pipe(Effect.scoped),
);

it.effect("a Bot on a machine with no link back follows the card offered to it", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onOled = yield* chatOnServer;
    // Only the OLED links to hermes-home.
    const toHome = linkedPort(oledLink, {
      environmentId: home,
      label: "hermes-home",
      chat: onHome,
    });
    const questionId = cardOf(
      yield* asBot(
        oled,
        jwc,
        onOled,
        toHome,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    const refused = yield* asBot(
      home,
      mwai,
      onHome,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.deepStrictEqual("sharedCard" in refused ? refused.sharedCard : undefined, {
      questionId,
      bot: "JWC",
      machine: "OLED",
    });
    // Julio answers on the OLED, which offers the answered card at its next look.
    const oled_ = deliveryOn(onOled, toHome);
    const oledLooks = yield* oled_.make;
    yield* oledLooks.answer({ threadId: jwc, questionId, answer: { option: 1 }, client: "web" });
    yield* oledLooks.followLinkedShared;
    const home_ = deliveryOn(onHome);
    const homeLooks = yield* home_.make;
    yield* homeLooks.followLinkedShared;
    yield* homeLooks.reconcile;
    assert.deepStrictEqual(
      home_.sent.map((message) => message.threadId),
      [mwai],
    );
    assert.include(home_.sent[0]!.text, "> B. No, ask him to wait");
  }).pipe(Effect.scoped),
);

it.effect("a card dismissed on its machine no longer holds the subject on a linked one", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onOled = yield* chatOnServer;
    const toHome = linkedPort(oledLink, {
      environmentId: home,
      label: "hermes-home",
      chat: onHome,
    });
    const toOled = linkedPort(hermes, { environmentId: oled, label: "OLED", chat: onOled });
    const questionId = cardOf(
      yield* asBot(
        oled,
        jwc,
        onOled,
        toHome,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    // Julio dismisses it before the OLED offers it again; hermes-home still holds the old offer.
    yield* onOled.dismissQuestion({ threadId: jwc, questionId });
    cardOf(
      yield* asBot(
        home,
        mwai,
        onHome,
        toOled,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
  }).pipe(Effect.scoped),
);

it.effect("over a one-way read-only link the offered card gives way, not the card there", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onOled = yield* chatOnServer;
    const toOled = linkedPort(
      hermes,
      { environmentId: oled, label: "OLED", chat: onOled },
      { access: "read-only", back: false },
    );
    // Both saved at the same moment; hermes-home's card would come first.
    const there = cardOf(
      yield* asBot(oled, jwc, onOled)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    const refused = yield* asBot(home, mwai, onHome, {
      ...toOled,
      findSubject: () => Effect.succeed({ cards: [], reached: [] }),
    })(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.deepStrictEqual("sharedCard" in refused ? refused.sharedCard : undefined, {
      questionId: there,
      bot: "JWC",
      machine: "OLED",
    });
    assert.lengthOf(yield* onOled.openQuestions(jwc), 1);
    assert.lengthOf(yield* onHome.openQuestions(mwai), 0);
  }).pipe(Effect.scoped),
);

it.effect("Julio hears of a card about a subject only once it stands", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const waiting = Stream.runHead(chat.questionsWaiting).pipe(
      Effect.map((head) => Option.getOrThrow(head).map((entry) => entry.threadId)),
    );
    // An ask cut off before its card was known to stand.
    const { questionId } = yield* chat.ask({
      botThreadId: jwc,
      question,
      options,
      runId: null,
      subject: nukoSubjectKey(mailThread)!,
      holdAnnounce: true,
    });
    // The chat state says the card is held, so a client leaves it out without the waiting list.
    const held = Stream.runHead(chat.subscribe(jwc)).pipe(
      Effect.map((state) =>
        (Option.getOrThrow(state).questions ?? []).map((card) => [card.questionId, card.held]),
      ),
    );
    assert.deepStrictEqual(yield* waiting, []);
    assert.deepStrictEqual(yield* held, [[questionId, true]]);
    yield* chat.announceStale;
    assert.deepStrictEqual(yield* waiting, []);
    yield* TestClock.adjust("3 minutes");
    yield* chat.announceStale;
    assert.deepStrictEqual(yield* waiting, [jwc]);
    assert.deepStrictEqual(yield* held, [[questionId, false]]);
    assert.lengthOf(yield* chat.openQuestions(jwc), 1);
    assert.isString(questionId);
  }).pipe(Effect.scoped),
);

it.effect("an open card of an archived Bot no longer holds its subject", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const orphan = cardOf(
      yield* asBot(home, jwc, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    // Julio archived the JWC Bot; the Miami Web AI Bot asks about the same mail.
    const asked = yield* asBot(home, mwai, chat, undefined, [jwc])(
      nukoBotAskAction({ question, options, subject: mailThread }),
    );
    cardOf(asked);
    assert.deepStrictEqual((yield* chat.questionState(orphan))?.closed, {
      by: "bot",
      reason: "Its Bot was archived or removed",
    });
  }).pipe(Effect.scoped),
);

it.effect(
  "a shared answer that could not be delivered shows in that Bot's chat to send again",
  () =>
    Effect.gen(function* () {
      const chat = yield* chatOnServer;
      const questionId = cardOf(
        yield* asBot(home, jwc, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
      );
      yield* asBot(home, mwai, chat)(nukoBotAskAction({ question, options, subject: mailThread }));
      const shown = (bot: ThreadId) =>
        Stream.runHead(chat.subscribe(bot)).pipe(
          Effect.map((state) => Option.getOrThrow(state).questions ?? []),
        );
      assert.lengthOf(yield* shown(mwai), 0);
      // The Miami Web AI Bot's thread refuses the message.
      const onServer = deliveryOn(chat, undefined, mwai);
      const delivery = yield* onServer.make;
      yield* delivery.answer({ threadId: jwc, questionId, answer: { option: 0 }, client: "web" });
      yield* delivery.reconcile;
      const [failed] = yield* shown(mwai);
      assert.strictEqual(failed?.delivery, "failed");
      assert.deepStrictEqual(failed?.answer, { option: 0 });
      const waiting = yield* Stream.runHead(chat.questionsWaiting);
      assert.include(
        Option.getOrThrow(waiting).map((entry) => entry.threadId),
        mwai,
      );
      // Julio can dismiss it there.
      const dismissed = yield* chat.dismissQuestion({
        threadId: mwai,
        questionId: failed!.questionId,
      });
      assert.strictEqual(dismissed.closed?.by, "julio");
    }).pipe(Effect.scoped),
);

it.effect("a card closed without an answer sends nothing to the Bots that followed it", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const questionId = cardOf(
      yield* asBot(home, jwc, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* asBot(home, mwai, chat)(nukoBotAskAction({ question, options, subject: mailThread }));
    yield* chat.closeQuestion({ botThreadId: jwc, questionId, reason: "Dana withdrew it" });
    const onServer = deliveryOn(chat);
    yield* (yield* onServer.make).reconcile;
    assert.lengthOf(onServer.sent, 0);
    assert.lengthOf(yield* chat.subjects.waiting, 0);
    // The subject is free again: a new card can ask about it.
    cardOf(
      yield* asBot(home, mwai, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
  }).pipe(Effect.scoped),
);
