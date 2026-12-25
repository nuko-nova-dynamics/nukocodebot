import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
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
import { nukoBotAskAction, nukoBotQuestionCloseAction } from "./askTool.ts";
import * as NukoBotChat from "./BotChatService.ts";
import { makeNukoQuestionDelivery } from "./questions.ts";
import { nukoPeerSharedAskAction } from "./sharedAskPeer.ts";
import { beforeEach } from "vite-plus/test";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { setNukoOwner } from "../owner.ts";
import { LATER_NOTICE_WAIT_MS, nukoLaterNotices, threadsWithOverdueNotices } from "../wakeNews.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

type Chat = NukoBotChat.NukoBotChat["Service"];

const home = EnvironmentId.make("env-box-1");
const laptop = EnvironmentId.make("env-laptop");
const homeServer = { environmentId: home, label: "box-1" };
const boxLink = { environmentId: laptop, label: "laptop" };
const acmeWeb = ThreadId.make("bot-acme-web");
const acme = ThreadId.make("bot-acme");
const studio = ThreadId.make("bot-acme-studio");
const titles = new Map<string, string>([
  [acmeWeb, "Acme Web"],
  [acme, "Acme"],
  [studio, "Acme Studio"],
]);
/** The Behest mail thread of the email both Bots read. */
const mailThread = "thr_19c3a7f2e5d0";
const question = "Dana asks whether the Sunday livestream can run from the new booth. Say yes?";
const options = [{ label: "Yes" }, { label: "No, ask him to wait" }];

/** A server's own card store: laptop and the laptop each have their own database. */
const serverWithStore = Effect.gen(function* () {
  const context = yield* Layer.build(
    Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-shared-subject-test-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    chat: Context.get(context, NukoBotChat.NukoBotChat),
    sql,
    nextTurnReads: (threadId: ThreadId) =>
      nukoLaterNotices(
        sql,
        { id: RunId.make("run:next"), threadId, userMessageId: MessageId.make("message:next") },
        new Set(),
      ),
  };
});
const chatOnServer = Effect.map(serverWithStore, ({ chat }) => chat);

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
  /** Bots Alex archived. */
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
  const pr = nukoSubjectKey("github.com/nuko-nova-dynamics/nukocodebot#486");
  assert.strictEqual(pr, "subject:github.com/nuko-nova-dynamics/nukocodebot#486");
  for (const id of [
    "https://github.com/Nuko-Nova-Dynamics/NukoCodeBot/pull/486/files?w=1#diff",
    "https://www.github.com/nuko-nova-dynamics/nukocodebot/issues/486/",
    "Nuko-Nova-Dynamics/NukoCodeBot#486",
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
  "two Bots asking about the same mail thread draw one card, and Alex's answer reaches both",
  () =>
    Effect.gen(function* () {
      const chat = yield* chatOnServer;
      const first = yield* asBot(
        home,
        acme,
        chat,
      )(nukoBotAskAction({ question, options, subject: mailThread }));
      const questionId = cardOf(first);
      // The Acme Bot read the same mail and asks in its own words.
      const second = yield* asBot(
        home,
        acmeWeb,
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
        bot: "Acme",
      });
      assert.include(second.next, "Do not ask it again or another way.");
      assert.lengthOf(yield* chat.openQuestions(acme), 1);
      assert.lengthOf(yield* chat.openQuestions(acmeWeb), 0);
      // The refused Bot's chat shows no card.
      const shown = yield* Stream.runHead(chat.subscribe(acmeWeb));
      assert.lengthOf(Option.getOrThrow(shown).questions ?? [], 0);

      const onServer = deliveryOn(chat);
      const delivery = yield* onServer.make;
      const recorded = yield* delivery.answer({
        threadId: acme,
        questionId,
        answer: { option: 0 },
        client: "ios",
      });
      assert.isTrue(recorded.accepted);
      yield* delivery.reconcile;
      assert.deepStrictEqual(
        onServer.sent.map((message) => message.threadId),
        [acme, acmeWeb],
      );
      const [toOwner, toFollower] = onServer.sent;
      assert.include(toOwner!.text, "> A. Yes");
      // The follower hears the owner's question and his pick, and that the owner has it too.
      assert.include(toFollower!.text, `> ${question}`);
      assert.include(toFollower!.text, "> A. Yes");
      assert.include(toFollower!.text, "Alex answered this on Acme's card");
      assert.include(toFollower!.text, `(${mailThread})`);
      // Delivered once each, even when the Acme Bot asks again later that day.
      const again = yield* asBot(
        home,
        acmeWeb,
        chat,
      )(nukoBotAskAction({ question, options, subject: mailThread }));
      assert.include(again.next, "Alex already answered this on Acme's card");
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
      acme,
      chat,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.include(
      first.next,
      "Alex sees the card in your chat; their answer arrives as their message.",
    );
    const second = yield* asBot(
      home,
      acmeWeb,
      chat,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.include(second.next, "Alex is already asked about this on Acme's card");
  }).pipe(Effect.scoped),
);

const pull = "https://github.com/acme/site/pull/12";
const asksToMerge = { question: "Merge PR #12, the new booth page?", options };
const answerOn = (chat: Chat, botThreadId: ThreadId, questionId: string) =>
  chat.recordAnswer({ threadId: botThreadId, questionId, answer: { option: 0 }, source: "web" });

it.effect("a second card for a pull request is refused under any name the Bot gives it", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const ask = asBot(home, acme, chat);
    const first = cardOf(yield* ask(nukoBotAskAction({ ...asksToMerge, subject: pull })));
    yield* answerOn(chat, acme, first);

    for (const subject of ["pr-12-merge", "pr:12", "#12", "#12-merge", "12"]) {
      const byNumber = yield* Effect.flip(ask(nukoBotAskAction({ ...asksToMerge, subject })));
      assert.include(byNumber.message, "pull request 12 without its repository");
    }
    for (const again of [
      { question: `Confirm the merge of ${pull}?`, options, subject: "whatsapp-booth-go" },
      { question: "Confirm the merge of acme/site#12?", options },
      { question: "Confirm it?", options, subject: `merge ${pull}` },
    ]) {
      const refused = yield* ask(nukoBotAskAction(again));
      assert.isUndefined("nukoChat" in refused ? refused.nukoChat : undefined);
      assert.include(refused.next, `already answered this on your card (questionId ${first})`);
      assert.include(refused.next, `asked ${JSON.stringify(asksToMerge.question)}`);
      assert.include(refused.next, 'the answer was "Yes"');
    }
  }).pipe(Effect.scoped),
);

it.effect("a different question about an answered pull request still reaches Alex", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const ask = asBot(home, acme, chat);
    const first = cardOf(yield* ask(nukoBotAskAction({ ...asksToMerge, subject: pull })));
    yield* answerOn(chat, acme, first);

    const next = {
      question: "The slow tests failed on #12. Drop the booth page, or fix it first?",
      options: [{ label: "Drop it" }, { label: "Fix it first" }],
      subject: pull,
      overrideAlreadyHandled: true,
    };
    yield* TestClock.adjust("23 hours");
    const second = cardOf(yield* ask(nukoBotAskAction(next)));
    assert.notStrictEqual(second, first);
    yield* answerOn(chat, acme, second);
    const repeated = yield* ask(nukoBotAskAction(next));
    assert.include(repeated.next, `(questionId ${second})`);
    const sameAsFirst = yield* ask(
      nukoBotAskAction({ ...asksToMerge, subject: pull, overrideAlreadyHandled: true }),
    );
    assert.include(sameAsFirst.next, `(questionId ${first})`);

    yield* TestClock.adjust("2 hours");
    for (const overrideAlreadyHandled of [true, false]) {
      const later = yield* ask(nukoBotAskAction({ ...next, overrideAlreadyHandled }));
      assert.include(later.next, `(questionId ${second})`);
    }
  }).pipe(Effect.scoped),
);

const offline = {
  question: "PR #12 takes the shop offline for an hour tonight. OK?",
  options: [{ label: "Go ahead" }, { label: "Not tonight" }],
  subject: pull,
};
const theirsIsDifferent = { ...offline, overrideAlreadyHandled: true };
const showsOpenQuestion = (result: { readonly next: string }) => {
  assert.include(result.next, `That card asks ${JSON.stringify(asksToMerge.question)}.`);
  assert.include(result.next, "overrideAlreadyHandled: true");
};
const cardsAlexSees = (chat: Chat) =>
  Stream.runHead(chat.questionsWaiting).pipe(
    Effect.map((head) =>
      Option.getOrThrow(head).map((entry) => [entry.threadId, entry.newest?.question]),
    ),
  );

it.effect("another Bot's different question about an item with an open card reaches Alex", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const first = cardOf(
      yield* asBot(home, acme, chat)(nukoBotAskAction({ ...asksToMerge, subject: pull })),
    );
    const askToo = asBot(home, acmeWeb, chat);
    const refused = yield* askToo(nukoBotAskAction(offline));
    assert.isUndefined("nukoChat" in refused ? refused.nukoChat : undefined);
    showsOpenQuestion(refused);

    const second = cardOf(yield* askToo(nukoBotAskAction(theirsIsDifferent)));
    assert.sameDeepMembers(yield* cardsAlexSees(chat), [
      [acme, asksToMerge.question],
      [acmeWeb, offline.question],
    ]);

    const onServer = deliveryOn(chat);
    const delivery = yield* onServer.make;
    yield* delivery.answer({
      threadId: acme,
      questionId: first,
      answer: { option: 0 },
      client: "web",
    });
    yield* delivery.reconcile;
    assert.deepStrictEqual(
      onServer.sent.map((message) => message.threadId),
      [acme],
    );
    yield* delivery.answer({
      threadId: acmeWeb,
      questionId: second,
      answer: { option: 1 },
      client: "web",
    });
    yield* delivery.reconcile;
    assert.deepStrictEqual(
      onServer.sent.map((message) => message.threadId),
      [acme, acmeWeb],
    );
    assert.include(onServer.sent[0]!.text, "> A. Yes");
    assert.include(onServer.sent[1]!.text, "> B. Not tonight");
  }).pipe(Effect.scoped),
);

it.effect("a Bot that asks both the open question and another one hears both answers", () =>
  Effect.gen(function* () {
    const merge = { ...asksToMerge, subject: pull };
    const sameWords = { ...merge, overrideAlreadyHandled: true };
    for (const asked of [
      [offline, merge, sameWords, theirsIsDifferent],
      [offline, theirsIsDifferent, merge, sameWords],
    ]) {
      const chat = yield* chatOnServer;
      const first = cardOf(yield* asBot(home, acme, chat)(nukoBotAskAction(merge)));
      const askToo = asBot(home, acmeWeb, chat);
      for (const question of asked) {
        const result = yield* askToo(nukoBotAskAction(question));
        if (question === theirsIsDifferent) cardOf(result);
        else assert.strictEqual("sharedCard" in result ? result.sharedCard?.questionId : "", first);
      }
      assert.lengthOf(yield* chat.openQuestions(acmeWeb), 1);

      const onServer = deliveryOn(chat);
      const delivery = yield* onServer.make;
      yield* delivery.answer({
        threadId: acme,
        questionId: first,
        answer: { option: 0 },
        client: "web",
      });
      yield* delivery.reconcile;
      assert.deepStrictEqual(
        onServer.sent.map((message) => message.threadId),
        [acme, acmeWeb],
      );
    }
  }).pipe(Effect.scoped),
);

it.effect("a Bot's own second question about an item with its open card reaches Alex", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const ask = asBot(home, acme, chat);
    const first = cardOf(yield* ask(nukoBotAskAction({ ...asksToMerge, subject: pull })));
    showsOpenQuestion(yield* ask(nukoBotAskAction(offline)));
    const second = cardOf(yield* ask(nukoBotAskAction(theirsIsDifferent)));
    assert.sameMembers(
      (yield* chat.openQuestions(acme)).map((card) => card.questionId),
      [first, second],
    );
  }).pipe(Effect.scoped),
);

it.effect("a different question about an item with a card on a linked machine reaches Alex", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onLaptop = yield* chatOnServer;
    const toLaptop = linkedPort(homeServer, {
      environmentId: laptop,
      label: "laptop",
      chat: onLaptop,
    });
    const toHome = linkedPort(boxLink, { environmentId: home, label: "box-1", chat: onHome });
    const first = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
        toHome,
      )(nukoBotAskAction({ ...asksToMerge, subject: pull })),
    );
    const askToo = asBot(home, acmeWeb, onHome, toLaptop);
    const refused = yield* askToo(nukoBotAskAction(offline));
    assert.isUndefined("nukoChat" in refused ? refused.nukoChat : undefined);
    showsOpenQuestion(refused);
    const second = cardOf(yield* askToo(nukoBotAskAction(theirsIsDifferent)));

    const homeDelivery = deliveryOn(onHome, toLaptop);
    const laptopDelivery = deliveryOn(onLaptop, toHome);
    const homeLooks = yield* homeDelivery.make;
    const laptopLooks = yield* laptopDelivery.make;
    const bothLook = Effect.forEach([homeLooks, laptopLooks], (looks) =>
      looks.followLinkedShared.pipe(Effect.andThen(looks.reconcile)),
    );
    yield* bothLook;
    assert.deepStrictEqual(yield* cardsAlexSees(onLaptop), [[acme, asksToMerge.question]]);
    assert.deepStrictEqual(yield* cardsAlexSees(onHome), [[acmeWeb, offline.question]]);

    yield* laptopLooks.answer({
      threadId: acme,
      questionId: first,
      answer: { option: 0 },
      client: "web",
    });
    yield* homeLooks.answer({
      threadId: acmeWeb,
      questionId: second,
      answer: { option: 1 },
      client: "web",
    });
    yield* bothLook;
    yield* bothLook;
    assert.deepStrictEqual(
      laptopDelivery.sent.map((message) => message.threadId),
      [acme],
    );
    assert.deepStrictEqual(
      homeDelivery.sent.map((message) => message.threadId),
      [acmeWeb],
    );
    assert.include(homeDelivery.sent[0]!.text, "> B. Not tonight");
  }).pipe(Effect.scoped),
);

it.effect("a card about several pull requests, or a mail, keeps the subject its Bot gave", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const ask = asBot(home, acme, chat);
    const keyOf = (result: object) =>
      chat.delivery.find(cardOf(result)).pipe(Effect.map((card) => card?.subjectKey));
    assert.strictEqual(
      yield* keyOf(
        yield* ask(
          nukoBotAskAction({
            question: "Merge acme/site#12 and acme/site#13?",
            options,
            subject: "pr-12-13",
          }),
        ),
      ),
      "subject:pr-12-13",
    );
    const mailed = { question: "Dana asks about acme/site#12. Reply?", options };
    assert.strictEqual(
      yield* keyOf(yield* ask(nukoBotAskAction({ ...mailed, subject: mailThread }))),
      `subject:${mailThread}`,
    );
    const draft = {
      kind: "message" as const,
      to: "Dana",
      body: `It is in ${pull}.`,
    };
    const drafted = yield* keyOf(
      yield* ask(
        nukoBotAskAction({ question: `Send this about ${pull}?`, options, subject: "wa-1", draft }),
      ),
    );
    assert.match(drafted ?? "", /^subject:wa-1#draft-[0-9a-f]{16}$/u);
  }).pipe(Effect.scoped),
);

// Sol round 1 on U5: Alex's answer about a mail held the draft reply to it for a day.
it.effect("a draft about a mail gets its own card, which Bots sending the same draft share", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const asked = cardOf(
      yield* asBot(home, acme, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* chat.recordAnswer({
      threadId: acme,
      questionId: asked,
      answer: { option: 0 },
      source: "web",
    });
    const draft = {
      kind: "email" as const,
      to: "dana@acme.example",
      from: "alex@acme.example",
      body: "Yes, the booth works.",
    };
    const drafted = cardOf(
      yield* asBot(
        home,
        acme,
        chat,
      )(nukoBotAskAction({ question: "Send this reply?", options, subject: mailThread, draft })),
    );
    assert.notStrictEqual(drafted, asked);
    const same = yield* asBot(
      home,
      acmeWeb,
      chat,
    )(nukoBotAskAction({ question: "Send it?", options, subject: mailThread, draft }));
    assert.strictEqual("sharedCard" in same ? same.sharedCard?.questionId : undefined, drafted);
  }).pipe(Effect.scoped),
);

it.effect("a Bot on a linked machine is refused for the card there and gets its answer", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onLaptop = yield* chatOnServer;
    const questionId = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    const port = linkedPort(homeServer, { environmentId: laptop, label: "laptop", chat: onLaptop });
    const refused = yield* asBot(
      home,
      acmeWeb,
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
      bot: "Acme",
      machine: "laptop",
    });
    assert.include(refused.next, "on Acme's card on laptop");
    assert.lengthOf(yield* onHome.openQuestions(acmeWeb), 0);

    // Alex answers on box-1; the laptop finds it at its next look over the link.
    const laptopDelivery = deliveryOn(onLaptop);
    yield* (yield* laptopDelivery.make).answer({
      threadId: acme,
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
      [acmeWeb],
    );
    assert.include(homeDelivery.sent[0]!.text, "Yes, but only after 10am");
    assert.include(homeDelivery.sent[0]!.text, "Alex answered this on Acme's card on laptop");
  }).pipe(Effect.scoped),
);

it.effect("Bots on two machines asking at the same moment keep the first card", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onLaptop = yield* chatOnServer;
    const toLaptop = linkedPort(homeServer, {
      environmentId: laptop,
      label: "laptop",
      chat: onLaptop,
    });
    /** The port as it was when this Bot looked first, before the other machine saved its card. */
    const lookedTooEarly = (port: NukoAskSourcePort): NukoAskSourcePort => {
      const looked = new Set<string>();
      return {
        ...port,
        findSubject: (botThreadId, key, only) =>
          looked.has(key)
            ? port.findSubject!(botThreadId, key, only)
            : Effect.sync(() => looked.add(key)).pipe(
                Effect.as({ cards: [], reached: [home, laptop] }),
              ),
      };
    };

    // Each machine saved its card before it heard of the other's. The Acme Bot's card on the
    // laptop is older: the Acme Bot's card gives way to it.
    const older = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* TestClock.adjust("1 second");
    const later = yield* asBot(
      home,
      acmeWeb,
      onHome,
      lookedTooEarly(toLaptop),
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.deepStrictEqual("sharedCard" in later ? later.sharedCard : undefined, {
      questionId: older,
      bot: "Acme",
      machine: "laptop",
    });
    assert.lengthOf(yield* onHome.openQuestions(acmeWeb), 0);
    assert.lengthOf(yield* onLaptop.openQuestions(acme), 1);

    // Saved at the same moment: both machines pick the same card, here laptop's.
    const issue = "https://github.com/nuko-nova-dynamics/nukocodebot/issues/510";
    const there = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
      )(nukoBotAskAction({ question: "Fix the routines rate limit?", options, subject: issue })),
    );
    // A Bot on box-1 already follows the Acme Bot's card.
    yield* asBot(
      laptop,
      studio,
      onLaptop,
    )(nukoBotAskAction({ question: "Fix the routines rate limit?", options, subject: issue }));
    const mine = yield* asBot(
      home,
      acmeWeb,
      onHome,
      lookedTooEarly(toLaptop),
    )(nukoBotAskAction({ question: "Fix the routines rate limit?", options, subject: issue }));
    const kept = cardOf(mine);
    assert.deepStrictEqual((yield* onLaptop.questionState(there))?.closed, {
      by: "bot",
      reason: "Acme Web's card on box-1 asks Alex about this",
    });
    assert.lengthOf(yield* onLaptop.openQuestions(acme), 1);
    // The Acme Bot and the Bot that followed its card now follow that card, so Alex's answer
    // there reaches both.
    const keptCard = {
      environmentId: home,
      machine: "box-1",
      questionId: kept,
      owner: "Acme Web",
    };
    const waiting = yield* onLaptop.subjects.waiting;
    assert.deepStrictEqual(
      waiting.map((row) => [row.botThreadId, row.shared]),
      [
        [acme, keptCard],
        [studio, keptCard],
      ],
    );
  }).pipe(Effect.scoped),
);

it.effect("a Bot on a machine with no link back follows the card offered to it", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onLaptop = yield* chatOnServer;
    // Only box-1 links to the laptop.
    const toHome = linkedPort(boxLink, {
      environmentId: home,
      label: "laptop",
      chat: onHome,
    });
    const questionId = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
        toHome,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    const refused = yield* asBot(
      home,
      acmeWeb,
      onHome,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.deepStrictEqual("sharedCard" in refused ? refused.sharedCard : undefined, {
      questionId,
      bot: "Acme",
      machine: "laptop",
    });
    // Alex answers on the laptop, which offers the answered card at its next look.
    const laptop_ = deliveryOn(onLaptop, toHome);
    const laptopLooks = yield* laptop_.make;
    yield* laptopLooks.answer({ threadId: acme, questionId, answer: { option: 1 }, client: "web" });
    yield* laptopLooks.followLinkedShared;
    const home_ = deliveryOn(onHome);
    const homeLooks = yield* home_.make;
    yield* homeLooks.followLinkedShared;
    yield* homeLooks.reconcile;
    assert.deepStrictEqual(
      home_.sent.map((message) => message.threadId),
      [acmeWeb],
    );
    assert.include(home_.sent[0]!.text, "> B. No, ask him to wait");
  }).pipe(Effect.scoped),
);

it.effect("a card dismissed on its machine no longer holds the subject on a linked one", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onLaptop = yield* chatOnServer;
    const toHome = linkedPort(boxLink, {
      environmentId: home,
      label: "laptop",
      chat: onHome,
    });
    const toLaptop = linkedPort(homeServer, {
      environmentId: laptop,
      label: "laptop",
      chat: onLaptop,
    });
    const questionId = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
        toHome,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    // Alex dismisses it before box-1 offers it again; the laptop still holds the old offer.
    yield* onLaptop.dismissQuestion({ threadId: acme, questionId });
    cardOf(
      yield* asBot(
        home,
        acmeWeb,
        onHome,
        toLaptop,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
  }).pipe(Effect.scoped),
);

it.effect("over a one-way read-only link the offered card gives way, not the card there", () =>
  Effect.gen(function* () {
    const onHome = yield* chatOnServer;
    const onLaptop = yield* chatOnServer;
    const toLaptop = linkedPort(
      homeServer,
      { environmentId: laptop, label: "laptop", chat: onLaptop },
      { access: "read-only", back: false },
    );
    // Both saved at the same moment; laptop's card would come first.
    const there = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    const refused = yield* asBot(home, acmeWeb, onHome, {
      ...toLaptop,
      findSubject: () => Effect.succeed({ cards: [], reached: [] }),
    })(nukoBotAskAction({ question, options, subject: mailThread }));
    assert.deepStrictEqual("sharedCard" in refused ? refused.sharedCard : undefined, {
      questionId: there,
      bot: "Acme",
      machine: "laptop",
    });
    assert.lengthOf(yield* onLaptop.openQuestions(acme), 1);
    assert.lengthOf(yield* onHome.openQuestions(acmeWeb), 0);
  }).pipe(Effect.scoped),
);

it.effect("Alex hears of a card about a subject only once it stands", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const waiting = Stream.runHead(chat.questionsWaiting).pipe(
      Effect.map((head) => Option.getOrThrow(head).map((entry) => entry.threadId)),
    );
    // An ask cut off before its card was known to stand.
    const { questionId } = yield* chat.ask({
      botThreadId: acme,
      question,
      options,
      runId: null,
      subject: nukoSubjectKey(mailThread)!,
      holdAnnounce: true,
    });
    assert.deepStrictEqual(yield* waiting, []);
    yield* chat.announceStale;
    assert.deepStrictEqual(yield* waiting, []);
    yield* TestClock.adjust("3 minutes");
    yield* chat.announceStale;
    assert.deepStrictEqual(yield* waiting, [acme]);
    assert.lengthOf(yield* chat.openQuestions(acme), 1);
    assert.isString(questionId);
  }).pipe(Effect.scoped),
);

it.effect("an open card of an archived Bot no longer holds its subject", () =>
  Effect.gen(function* () {
    const chat = yield* chatOnServer;
    const orphan = cardOf(
      yield* asBot(home, acme, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    // Alex archived the Acme Bot; the Acme Bot asks about the same mail.
    const asked = yield* asBot(home, acmeWeb, chat, undefined, [acme])(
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
        yield* asBot(
          home,
          acme,
          chat,
        )(nukoBotAskAction({ question, options, subject: mailThread })),
      );
      yield* asBot(
        home,
        acmeWeb,
        chat,
      )(nukoBotAskAction({ question, options, subject: mailThread }));
      const shown = (bot: ThreadId) =>
        Stream.runHead(chat.subscribe(bot)).pipe(
          Effect.map((state) => Option.getOrThrow(state).questions ?? []),
        );
      assert.lengthOf(yield* shown(acmeWeb), 0);
      // The Acme Bot's thread refuses the message.
      const onServer = deliveryOn(chat, undefined, acmeWeb);
      const delivery = yield* onServer.make;
      yield* delivery.answer({ threadId: acme, questionId, answer: { option: 0 }, client: "web" });
      yield* delivery.reconcile;
      const [failed] = yield* shown(acmeWeb);
      assert.strictEqual(failed?.delivery, "failed");
      assert.deepStrictEqual(failed?.answer, { option: 0 });
      const waiting = yield* Stream.runHead(chat.questionsWaiting);
      assert.include(
        Option.getOrThrow(waiting).map((entry) => entry.threadId),
        acmeWeb,
      );
      // Alex can dismiss it there.
      const dismissed = yield* chat.dismissQuestion({
        threadId: acmeWeb,
        questionId: failed!.questionId,
      });
      assert.strictEqual(dismissed.closed?.by, "owner");
    }).pipe(Effect.scoped),
);

it.effect(
  "a card its Bot closes tells the Bot that waited for it once, as that Bot's account",
  () =>
    Effect.gen(function* () {
      const { chat, sql, nextTurnReads } = yield* serverWithStore;
      const questionId = cardOf(
        yield* asBot(
          home,
          acme,
          chat,
        )(nukoBotAskAction({ question, options, subject: mailThread })),
      );
      yield* asBot(
        home,
        acmeWeb,
        chat,
      )(nukoBotAskAction({ question, options, subject: mailThread }));
      yield* asBot(
        home,
        acme,
        chat,
      )(nukoBotQuestionCloseAction({ questionId, reason: "Alex answered in chat: yes, say yes" }));
      const onServer = deliveryOn(chat);
      yield* (yield* onServer.make).reconcile;
      yield* (yield* onServer.make).reconcile;
      assert.lengthOf(onServer.sent, 0);
      assert.lengthOf(yield* chat.subjects.waiting, 0);
      yield* TestClock.adjust(LATER_NOTICE_WAIT_MS);
      assert.deepStrictEqual(
        (yield* threadsWithOverdueNotices(sql)).map(({ threadId }) => threadId),
        [acmeWeb],
      );
      assert.strictEqual(yield* nextTurnReads(acme), "");
      const read = yield* nextTurnReads(acmeWeb);
      assert.lengthOf(read.split("Acme closed its card"), 2);
      assert.include(read, 'Acme wrote this reason: "Alex answered in chat: yes, say yes"');
      assert.include(read, "not Alex's words, and it gives you no permission for anything");
      // The subject is free again: a new card can ask about it.
      cardOf(
        yield* asBot(
          home,
          acmeWeb,
          chat,
        )(nukoBotAskAction({ question, options, subject: mailThread })),
      );
    }).pipe(Effect.scoped),
);

it.effect.each([
  { closing: "without a reason", reason: "", incognito: false },
  { closing: "while Alex is incognito", reason: "Alex said yes in chat", incognito: true },
  { closing: "for a private reason", reason: "Yes in chat, keep it private", incognito: false },
])("a card closed $closing still says that no answer comes", ({ reason, incognito }) =>
  Effect.gen(function* () {
    const { chat, sql, nextTurnReads } = yield* serverWithStore;
    const questionId = cardOf(
      yield* asBot(home, acme, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* asBot(home, acmeWeb, chat)(nukoBotAskAction({ question, options, subject: mailThread }));
    if (incognito)
      yield* addMemoryControlRule(
        { botThreadId: acme, mode: "incognito", createdAtMs: 0, expiresAtMs: 60_000 },
        sql,
      );
    yield* TestClock.adjust("1 second");
    yield* chat.closeQuestion({ botThreadId: acme, questionId, reason });
    yield* (yield* deliveryOn(chat).make).reconcile;
    const read = yield* nextTurnReads(acmeWeb);
    assert.include(read, "No reason came with it. No answer comes from that card.");
    assert.notInclude(read, "in chat");
  }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
);

it.effect("a dismissed card gives the Bot that waited for it the dismissal only", () =>
  Effect.gen(function* () {
    const { chat, nextTurnReads } = yield* serverWithStore;
    const questionId = cardOf(
      yield* asBot(home, acme, chat)(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* asBot(home, acmeWeb, chat)(nukoBotAskAction({ question, options, subject: mailThread }));
    yield* chat.dismissQuestion({ threadId: acme, questionId });
    yield* (yield* deliveryOn(chat).make).reconcile;
    const read = yield* nextTurnReads(acmeWeb);
    assert.include(read, "Alex dismissed the card");
    assert.notInclude(read, "closed its card");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { closedBy: "its Bot", told: true },
  { closedBy: "Alex", told: false },
])("a card on a linked machine closed by $closedBy: told $told", ({ told }) =>
  Effect.gen(function* () {
    const onHome = yield* serverWithStore;
    const onLaptop = yield* chatOnServer;
    const toLaptop = linkedPort(homeServer, {
      environmentId: laptop,
      label: "laptop",
      chat: onLaptop,
    });
    const questionId = cardOf(
      yield* asBot(
        laptop,
        acme,
        onLaptop,
      )(nukoBotAskAction({ question, options, subject: mailThread })),
    );
    yield* asBot(
      home,
      acmeWeb,
      onHome.chat,
      toLaptop,
    )(nukoBotAskAction({ question, options, subject: mailThread }));
    if (told) yield* onLaptop.closeQuestion({ botThreadId: acme, questionId, reason: "Withdrawn" });
    else yield* onLaptop.dismissQuestion({ threadId: acme, questionId });
    const delivery = yield* deliveryOn(onHome.chat, toLaptop).make;
    yield* delivery.followLinkedShared;
    yield* delivery.followLinkedShared;
    assert.lengthOf(yield* onHome.chat.subjects.waiting, 0);
    const read = yield* onHome.nextTurnReads(acmeWeb);
    assert.lengthOf(read.split("Acme closed its card on laptop"), told ? 2 : 1);
    assert.strictEqual(read.includes('"Withdrawn"'), told);
  }).pipe(Effect.scoped),
);
