import * as SlowClock from "../../../testkit/slowClock.ts";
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
const deliveryOn = (
  chat: Chat,
  port?: NukoAskSourcePort,
  refuse?: ThreadId,
  sql?: SqlClient.SqlClient,
) => {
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
      ...(sql === undefined ? {} : { sql }),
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
    yield* SlowClock.adjust("23 hours");
    const second = cardOf(yield* ask(nukoBotAskAction(next)));
    assert.notStrictEqual(second, first);
    yield* answerOn(chat, acme, second);
    const repeated = yield* ask(nukoBotAskAction(next));
    assert.include(repeated.next, `(questionId ${second})`);
    const sameAsFirst = yield* ask(
      nukoBotAskAction({ ...asksToMerge, subject: pull, overrideAlreadyHandled: true }),
    );
    assert.include(sameAsFirst.next, `(questionId ${first})`);

    yield* SlowClock.adjust("2 hours");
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
    yield* SlowClock.adjust("1 second");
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
    yield* SlowClock.adjust("3 minutes");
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
      yield* SlowClock.adjust(LATER_NOTICE_WAIT_MS);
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
    yield* SlowClock.adjust("1 second");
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

interface InstrumentedPeer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly chat: Chat;
  online: boolean;
  access?: "full-access" | "read-only";
}

const instrumentedMultiPeerPort = (
  from: { readonly environmentId: EnvironmentId; readonly label: string },
  peers: ReadonlyArray<InstrumentedPeer>,
) => {
  const byId = new Map(peers.map((peer) => [peer.environmentId, peer]));
  const counts = {
    linksCalls: 0,
    peerStatusChecks: 0,
    offerCalls: 0,
    offerCallsByPeer: new Map<EnvironmentId, number>(),
  };
  const resetCounts = () => {
    counts.linksCalls = 0;
    counts.peerStatusChecks = 0;
    counts.offerCalls = 0;
    counts.offerCallsByPeer.clear();
  };
  const listLinks = () =>
    Effect.sync(() => {
      counts.linksCalls += 1;
      counts.peerStatusChecks += peers.length;
      return {
        environmentId: from.environmentId,
        notListed: "",
        links: peers.map((peer) => ({
          environmentId: peer.environmentId,
          label: peer.label,
          status: peer.online ? ("reachable" as const) : ("unreachable" as const),
          access: peer.access ?? ("full-access" as const),
          expiresAt: "2027-01-01T00:00:00.000Z",
          lastError: peer.online ? null : "offline",
        })),
      };
    });
  type PeerCallParams = {
    readonly action: "find" | "read" | "offer";
    readonly subject?: string;
    readonly card?: unknown;
  };
  const callPeer = (
    botThreadId: ThreadId,
    environmentId: EnvironmentId,
    params: PeerCallParams,
  ) => {
    const target = byId.get(environmentId);
    if (target === undefined) return Effect.die("no such link");
    if (params.action === "offer") {
      counts.offerCalls += 1;
      counts.offerCallsByPeer.set(
        environmentId,
        (counts.offerCallsByPeer.get(environmentId) ?? 0) + 1,
      );
    }
    if (!target.online) return Effect.fail({ code: "unreachable", message: "offline" } as never);
    return nukoPeerSharedAskAction(params as never).pipe(
      Effect.provideService(NukoBotChat.NukoBotChat, target.chat),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: target.environmentId,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "link",
        client: {
          sessionId: "link-session",
          label: "link",
          access: target.access ?? "full-access",
          linked: true,
          peerEnvironmentId: from.environmentId,
          senderThread: {
            environmentId: from.environmentId,
            threadId: botThreadId,
            title: titles.get(botThreadId) ?? "Acme",
          },
        },
      } as never),
      Effect.provideService(PeerLinks, {
        get: () => Effect.succeedSome({ label: from.label }),
      } as never),
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (id: ThreadId) => Effect.succeed({ title: titles.get(id) ?? "Acme" }),
      } as never),
    );
  };
  const port = makeNukoAskSourcePort({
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
        params: PeerCallParams,
      ) => callPeer(scope.thread.threadId, environmentId, params)) as never,
      readThread: () => Effect.die("not used"),
      links: () => listLinks() as never,
    },
    scopeFor: (botThreadId) => Effect.succeed({ thread: { threadId: botThreadId } } as never),
  });
  return { port, listLinks, callPeer, counts, resetCounts };
};

it.effect(
  "a peer offline for an hour receives every open, answered, and closed card in the hold when it returns",
  () =>
    Effect.gen(function* () {
      const onHome = yield* chatOnServer;
      const peerOnline: InstrumentedPeer = {
        environmentId: EnvironmentId.make("env-peer-online"),
        label: "peer-online",
        chat: yield* chatOnServer,
        online: true,
      };
      const peerOffline: InstrumentedPeer = {
        environmentId: EnvironmentId.make("env-peer-offline"),
        label: "peer-offline",
        chat: yield* chatOnServer,
        online: false,
      };
      const { port, counts, resetCounts } = instrumentedMultiPeerPort(homeServer, [
        peerOnline,
        peerOffline,
      ]);

      const ask = asBot(home, acme, onHome);
      const openId = cardOf(
        yield* ask(nukoBotAskAction({ question: "Open question?", options, subject: "mail-open" })),
      );
      const answeredId = cardOf(
        yield* ask(
          nukoBotAskAction({ question: "Answered question?", options, subject: "mail-answered" }),
        ),
      );
      yield* onHome.recordAnswer({
        threadId: acme,
        questionId: answeredId,
        answer: { option: 0 },
        source: "web",
      });
      const closedId = cardOf(
        yield* ask(
          nukoBotAskAction({ question: "Closed question?", options, subject: "mail-closed" }),
        ),
      );
      yield* onHome.closeQuestion({
        botThreadId: acme,
        questionId: closedId,
        reason: "Resolved in chat",
      });

      const looks = yield* deliveryOn(onHome, port).make;
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.linksCalls, 1);
      assert.strictEqual(counts.offerCallsByPeer.get(peerOnline.environmentId), 3);
      assert.isUndefined(counts.offerCallsByPeer.get(peerOffline.environmentId));

      resetCounts();
      for (let i = 0; i < 4; i++) {
        yield* SlowClock.adjust("15 minutes");
        yield* looks.followLinkedShared;
      }
      assert.strictEqual(counts.linksCalls, 4);
      assert.strictEqual(counts.offerCalls, 0);
      assert.isNull(yield* peerOffline.chat.subjects.remoteById(home, openId));

      resetCounts();
      peerOffline.online = true;
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.linksCalls, 1);
      assert.strictEqual(counts.offerCallsByPeer.get(peerOffline.environmentId), 3);
      assert.isUndefined(counts.offerCallsByPeer.get(peerOnline.environmentId));

      const mirroredOpen = yield* peerOffline.chat.subjects.remoteById(home, openId);
      const mirroredAnswered = yield* peerOffline.chat.subjects.remoteById(home, answeredId);
      const mirroredClosed = yield* peerOffline.chat.subjects.remoteById(home, closedId);
      assert.strictEqual(mirroredOpen?.status, "open");
      assert.strictEqual(mirroredAnswered?.status, "answered");
      assert.deepStrictEqual(mirroredAnswered?.answer, { option: 0 });
      assert.strictEqual(mirroredClosed?.status, "closed");
      assert.deepStrictEqual(mirroredClosed?.closing, { by: "bot", reason: "Resolved in chat" });

      peerOnline.online = false;
      yield* SlowClock.adjust("1 hour");
      yield* looks.followLinkedShared;
      resetCounts();
      peerOnline.online = true;
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.offerCallsByPeer.get(peerOnline.environmentId), 3);
      assert.isUndefined(counts.offerCallsByPeer.get(peerOffline.environmentId));
    }).pipe(Effect.scoped),
);

it.effect(
  "a card whose state or answer changes after acknowledgement is re-offered to every reachable peer",
  () =>
    Effect.gen(function* () {
      const onHome = yield* chatOnServer;
      const peerA: InstrumentedPeer = {
        environmentId: EnvironmentId.make("env-peer-a"),
        label: "peer-a",
        chat: yield* chatOnServer,
        online: true,
      };
      const peerB: InstrumentedPeer = {
        environmentId: EnvironmentId.make("env-peer-b"),
        label: "peer-b",
        chat: yield* chatOnServer,
        online: true,
      };
      const { port, counts, resetCounts } = instrumentedMultiPeerPort(homeServer, [peerA, peerB]);
      const ask = asBot(home, acme, onHome);
      const answerCardId = cardOf(
        yield* ask(nukoBotAskAction({ question: "Ship today?", options, subject: "mail-ship" })),
      );
      const closeCardId = cardOf(
        yield* ask(nukoBotAskAction({ question: "Book room?", options, subject: "mail-room" })),
      );

      const looks = yield* deliveryOn(onHome, port).make;
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.linksCalls, 1);
      assert.strictEqual(counts.offerCalls, 4);

      yield* asBot(
        peerA.environmentId,
        acmeWeb,
        peerA.chat,
      )(nukoBotAskAction({ question: "Ship today?", options, subject: "mail-ship" }));

      resetCounts();
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.linksCalls, 0);
      assert.strictEqual(counts.offerCalls, 0);

      yield* looks.answer({
        threadId: acme,
        questionId: answerCardId,
        answer: { text: "Ship at noon" },
        client: "web",
      });
      yield* onHome.closeQuestion({
        botThreadId: acme,
        questionId: closeCardId,
        reason: "Booked directly",
      });

      resetCounts();
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.linksCalls, 1);
      assert.strictEqual(counts.offerCalls, 4);
      assert.strictEqual(counts.offerCallsByPeer.get(peerA.environmentId), 2);
      assert.strictEqual(counts.offerCallsByPeer.get(peerB.environmentId), 2);

      for (const peer of [peerA, peerB]) {
        const answered = yield* peer.chat.subjects.remoteById(home, answerCardId);
        const closed = yield* peer.chat.subjects.remoteById(home, closeCardId);
        assert.strictEqual(answered?.status, "answered");
        assert.deepStrictEqual(answered?.answer, { text: "Ship at noon" });
        assert.strictEqual(closed?.status, "closed");
        assert.deepStrictEqual(closed?.closing, { by: "bot", reason: "Booked directly" });
      }

      const peerADelivery = deliveryOn(peerA.chat);
      const peerALooks = yield* peerADelivery.make;
      yield* peerALooks.followLinkedShared;
      yield* peerALooks.reconcile;
      assert.deepStrictEqual(
        peerADelivery.sent.map((message) => message.threadId),
        [acmeWeb],
      );
      assert.include(peerADelivery.sent[0]!.text, "Ship at noon");

      resetCounts();
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.linksCalls, 0);
      assert.strictEqual(counts.offerCalls, 0);
    }).pipe(Effect.scoped),
);

it.effect(
  "10 sweeps over 5 minutes with 12 subject cards and 10 peers (1 offline) cuts link probes and offer RPCs by over 95% with zero lost cards or answers",
  () =>
    Effect.gen(function* () {
      const makePeers = () =>
        Effect.forEach(
          Array.from({ length: 10 }, (_, index) => index),
          (index) =>
            Effect.map(chatOnServer, (chat): InstrumentedPeer => ({
              environmentId: EnvironmentId.make(`env-peer-${index + 1}`),
              label: `peer-${index + 1}`,
              chat,
              online: index < 9,
            })),
        );

      const seedCards = (chat: Chat) =>
        Effect.gen(function* () {
          const ask = asBot(home, acme, chat);
          const ids: Array<string> = [];
          for (let i = 0; i < 12; i++) {
            const id = cardOf(
              yield* ask(
                nukoBotAskAction({
                  question: `Subject card ${i + 1}?`,
                  options,
                  subject: `mail-batch-${i + 1}`,
                }),
              ),
            );
            ids.push(id);
            if (i >= 4 && i < 9) {
              yield* chat.recordAnswer({
                threadId: acme,
                questionId: id,
                answer: { option: i % 2 },
                source: "web",
              });
            } else if (i >= 9) {
              yield* chat.closeQuestion({
                botThreadId: acme,
                questionId: id,
                reason: `Closed ${i + 1}`,
              });
            }
          }
          return ids;
        });

      const beforeChat = yield* chatOnServer;
      const beforePeers = yield* makePeers();
      const beforeIds = yield* seedCards(beforeChat);
      const beforeHarness = instrumentedMultiPeerPort(homeServer, beforePeers);
      const { offerSubjects: _unusedOfferSubjects, ...beforeBasePort } = beforeHarness.port;
      const uncachedPort: NukoAskSourcePort = {
        ...beforeBasePort,
        offerSubject: (botThreadId, subjectKey, card) =>
          Effect.gen(function* () {
            const listed = yield* beforeHarness.listLinks();
            const reachable = listed.links.filter((link) => link.status === "reachable");
            yield* Effect.forEach(
              reachable,
              (link) =>
                beforeHarness
                  .callPeer(botThreadId, link.environmentId, {
                    action: "offer",
                    subject: subjectKey,
                    card,
                  })
                  .pipe(Effect.orElseSucceed(() => ({}))),
              { concurrency: 4, discard: true },
            );
            return [];
          }),
      };
      const beforeLooks = yield* deliveryOn(beforeChat, uncachedPort).make;
      yield* beforeLooks.followLinkedShared;
      beforeHarness.resetCounts();
      for (let sweep = 0; sweep < 10; sweep++) {
        yield* SlowClock.adjust("30 seconds");
        yield* beforeLooks.followLinkedShared;
      }
      const before = {
        linksCalls: beforeHarness.counts.linksCalls,
        peerStatusChecks: beforeHarness.counts.peerStatusChecks,
        offerCalls: beforeHarness.counts.offerCalls,
      };

      const afterChat = yield* chatOnServer;
      const afterPeers = yield* makePeers();
      const afterIds = yield* seedCards(afterChat);
      const afterHarness = instrumentedMultiPeerPort(homeServer, afterPeers);
      const afterLooks = yield* deliveryOn(afterChat, afterHarness.port).make;
      yield* afterLooks.followLinkedShared;
      assert.strictEqual(afterHarness.counts.linksCalls, 1);
      assert.strictEqual(afterHarness.counts.offerCalls, 12 * 9);
      afterHarness.resetCounts();
      for (let sweep = 0; sweep < 10; sweep++) {
        yield* SlowClock.adjust("30 seconds");
        yield* afterLooks.followLinkedShared;
      }
      const after = {
        linksCalls: afterHarness.counts.linksCalls,
        peerStatusChecks: afterHarness.counts.peerStatusChecks,
        offerCalls: afterHarness.counts.offerCalls,
      };

      assert.strictEqual(before.linksCalls, 120);
      assert.strictEqual(before.peerStatusChecks, 1200);
      assert.strictEqual(before.offerCalls, 1080);
      assert.strictEqual(after.linksCalls, 10);
      assert.strictEqual(after.peerStatusChecks, 100);
      assert.strictEqual(after.offerCalls, 0);

      const beforeTotalCalls = before.linksCalls + before.offerCalls;
      const afterTotalCalls = after.linksCalls + after.offerCalls;
      const beforeTotalOps = before.peerStatusChecks + before.offerCalls;
      const afterTotalOps = after.peerStatusChecks + after.offerCalls;
      assert.isAbove(1 - afterTotalCalls / beforeTotalCalls, 0.95);
      assert.isAbove(1 - afterTotalOps / beforeTotalOps, 0.95);

      for (let p = 0; p < 9; p++) {
        for (let i = 0; i < 12; i++) {
          const expected = yield* beforePeers[p]!.chat.subjects.remoteById(home, beforeIds[i]!);
          const actual = yield* afterPeers[p]!.chat.subjects.remoteById(home, afterIds[i]!);
          assert.isNotNull(expected);
          assert.isNotNull(actual);
          assert.strictEqual(actual!.status, expected!.status);
          assert.deepStrictEqual(actual!.answer, expected!.answer);
          assert.deepStrictEqual(actual!.closing, expected!.closing);
        }
      }

      afterHarness.resetCounts();
      afterPeers[9]!.online = true;
      yield* afterLooks.followLinkedShared;
      assert.strictEqual(afterHarness.counts.linksCalls, 1);
      assert.strictEqual(afterHarness.counts.offerCalls, 12);
      assert.strictEqual(
        afterHarness.counts.offerCallsByPeer.get(afterPeers[9]!.environmentId),
        12,
      );
      for (let i = 0; i < 12; i++) {
        const expected = yield* beforePeers[0]!.chat.subjects.remoteById(home, beforeIds[i]!);
        const recovered = yield* afterPeers[9]!.chat.subjects.remoteById(home, afterIds[i]!);
        assert.isNotNull(recovered);
        assert.strictEqual(recovered!.status, expected!.status);
        assert.deepStrictEqual(recovered!.answer, expected!.answer);
        assert.deepStrictEqual(recovered!.closing, expected!.closing);
      }
    }).pipe(Effect.scoped),
);

it.effect(
  "upgrading a reachable read-only peer to full access offers open, answered, and closed cards without an offline sweep",
  () =>
    Effect.gen(function* () {
      const onHome = yield* chatOnServer;
      const peer: InstrumentedPeer = {
        environmentId: EnvironmentId.make("env-peer-ro"),
        label: "peer-ro",
        chat: yield* chatOnServer,
        online: true,
        access: "read-only",
      };
      const { port, counts, resetCounts } = instrumentedMultiPeerPort(homeServer, [peer]);
      const ask = asBot(home, acme, onHome);
      const openId = cardOf(
        yield* ask(nukoBotAskAction({ question: "RO open?", options, subject: "mail-ro-open" })),
      );
      const answeredId = cardOf(
        yield* ask(
          nukoBotAskAction({ question: "RO answered?", options, subject: "mail-ro-answered" }),
        ),
      );
      yield* onHome.recordAnswer({
        threadId: acme,
        questionId: answeredId,
        answer: { option: 0 },
        source: "web",
      });
      const closedId = cardOf(
        yield* ask(
          nukoBotAskAction({ question: "RO closed?", options, subject: "mail-ro-closed" }),
        ),
      );
      yield* onHome.closeQuestion({
        botThreadId: acme,
        questionId: closedId,
        reason: "Done",
      });

      const looks = yield* deliveryOn(onHome, port).make;
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.offerCalls, 1);
      assert.isNull(yield* peer.chat.subjects.remoteById(home, openId));
      assert.isNull(yield* peer.chat.subjects.remoteById(home, answeredId));
      assert.isNull(yield* peer.chat.subjects.remoteById(home, closedId));

      resetCounts();
      peer.access = "full-access";
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.offerCalls, 3);
      assert.strictEqual((yield* peer.chat.subjects.remoteById(home, openId))?.status, "open");
      assert.strictEqual(
        (yield* peer.chat.subjects.remoteById(home, answeredId))?.status,
        "answered",
      );
      assert.strictEqual((yield* peer.chat.subjects.remoteById(home, closedId))?.status, "closed");

      resetCounts();
      yield* looks.followLinkedShared;
      assert.strictEqual(counts.offerCalls, 0);
    }).pipe(Effect.scoped),
);

it.effect(
  "a stale open standing response does not overwrite a concurrent or mirrored answer and preserves the mirror on read failure",
  () =>
    Effect.gen(function* () {
      const homeStore = yield* serverWithStore;
      const onHome = homeStore.chat;
      const onLaptop = yield* chatOnServer;
      const standingId = cardOf(
        yield* asBot(
          laptop,
          acme,
          onLaptop,
        )(nukoBotAskAction({ question, options, subject: mailThread })),
      );
      yield* SlowClock.adjust("1 second");
      const losingId = cardOf(
        yield* asBot(
          home,
          acmeWeb,
          onHome,
        )(nukoBotAskAction({ question, options, subject: mailThread })),
      );
      const staleOpen = (yield* onLaptop.delivery.find(standingId))!;
      yield* onLaptop.recordAnswer({
        threadId: acme,
        questionId: standingId,
        answer: { text: "Keep this answer" },
        source: "web",
      });
      const answered = (yield* onLaptop.delivery.find(standingId))!;
      const answeredThere = {
        environmentId: laptop,
        machine: "laptop",
        card: {
          questionId: answered.questionId,
          owner: "Acme",
          createdAt: answered.createdAt,
          status: "answered" as const,
          question: answered.question,
          options: answered.options,
          multiSelect: answered.multiSelect,
          answer: answered.answer!,
          answerSource: answered.answerSource,
          answeredAt: answered.answeredAt!,
        },
      };
      const staleStanding = [
        {
          environmentId: laptop,
          machine: "laptop",
          card: {
            questionId: staleOpen.questionId,
            owner: "Acme",
            createdAt: staleOpen.createdAt,
            status: "open" as const,
            question: staleOpen.question,
            options: staleOpen.options,
            multiSelect: staleOpen.multiSelect,
          },
        },
      ];

      const stalePort: NukoAskSourcePort = {
        environmentId: home,
        read: () => Effect.fail("unreachable" as const),
        respond: () => Effect.fail("unreachable" as const),
        offerSubjects: (_offers, onStanding) =>
          Effect.gen(function* () {
            if (onStanding !== undefined) yield* onStanding(losingId, staleStanding);
            return new Map([[losingId, staleStanding]]);
          }),
      };

      const looks = yield* deliveryOn(onHome, stalePort, undefined, homeStore.sql).make;
      yield* Effect.all(
        [onHome.subjects.mirror(answeredThere, `subject:${mailThread}`), looks.followLinkedShared],
        { concurrency: "unbounded", discard: true },
      );
      const mirrored = yield* onHome.subjects.remoteById(laptop, standingId);
      assert.strictEqual(mirrored?.status, "answered");
      assert.deepStrictEqual(mirrored?.answer, { text: "Keep this answer" });
      assert.strictEqual((yield* onHome.delivery.find(losingId))?.movedTo?.questionId, standingId);

      const fallbackHome = yield* chatOnServer;
      const fallbackLosingId = cardOf(
        yield* asBot(
          home,
          acmeWeb,
          fallbackHome,
        )(nukoBotAskAction({ question, options, subject: mailThread })),
      );
      let mirroredCalls = 0;
      const failingReadChat: Chat = {
        ...fallbackHome,
        subjects: {
          ...fallbackHome.subjects,
          remoteById: () => Effect.fail({ message: "db read failed" } as never),
          mirror: (there, key) =>
            Effect.sync(() => {
              mirroredCalls += 1;
            }).pipe(Effect.andThen(fallbackHome.subjects.mirror(there, key))),
        },
      };
      const fallbackPort: NukoAskSourcePort = {
        environmentId: home,
        read: () => Effect.fail("unreachable" as const),
        respond: () => Effect.fail("unreachable" as const),
        offerSubjects: (_offers, onStanding) =>
          Effect.gen(function* () {
            if (onStanding !== undefined) yield* onStanding(fallbackLosingId, staleStanding);
            return new Map([[fallbackLosingId, staleStanding]]);
          }),
      };
      const fallbackLooks = yield* deliveryOn(failingReadChat, fallbackPort).make;
      yield* fallbackLooks.followLinkedShared;
      assert.strictEqual(mirroredCalls, 0);
    }).pipe(Effect.scoped),
);
