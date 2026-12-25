import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, EnvironmentId, MessageId, ProjectId, RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { MilestoneId } from "@t3tools/contracts/milestones";
import { nukoSeenApproval } from "@t3tools/contracts/nuko";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, type Steps, Thread } from "../../testkit/story/Story.ts";
import * as BotService from "../bots/BotService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { makeNukoAskSourcePort } from "./askSourcePort.ts";
import { NukoPeerWorkerApproval } from "./botApprovalTool.ts";
import { type NukoAskSourceFailure, NukoAskSourceHolder } from "./botChat/askSource.ts";
import { ensureBotChatTables } from "./botChat/store.ts";
import { nukoForwardBotTurn, nukoPeerTurnHeader, nukoReadPeerTurnHeader } from "./botTurnNote.ts";
import { BotWakeBatchWindowMs } from "./botWakeBatch.ts";
import { linkedWorkerScope } from "./linkedWorkerLaunches.ts";
import { createsBots, layerBots } from "./regression/bot-messaging/ownerChat.testkit.ts";
import { ensureRoutineTables } from "./routines/routineStore.ts";
import { nukoWithTypedApproval } from "./typedApproval.ts";

const bot = Thread.ref("bot-guide");
const otherBot = Thread.ref("bot-other");
const worker = Thread.ref("worker");
const otherWorker = Thread.ref("other-worker");
const release = RuntimeRequestId.make("release-approval");
const deploy = RuntimeRequestId.make("deploy-approval");
const mac = EnvironmentId.make("env:linked-mac");
const storyStart = "1970-01-01T00:00:00.000Z";

type OwnerMessage = Extract<
  Parameters<typeof nukoWithTypedApproval>[0],
  { readonly type: "message.dispatch" }
>;

const updates = (
  label: string,
  threadId: ThreadId,
  change: Pick<
    Extract<OrchestrationV2ServerCommand, { readonly type: "thread.metadata.update" }>,
    "groupedUnderThreadId" | "nukoApprovalQuestions"
  >,
) =>
  Story.perform(
    label,
    Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
      dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(label),
        threadId,
        ...change,
      }),
    ),
  );

const asks = (
  label: string,
  ...questions: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly environmentId?: EnvironmentId;
  }>
) =>
  Story.perform(
    label,
    Effect.gen(function* () {
      const { dispatch } = yield* Orchestrator.OrchestratorV2;
      const askedAt = DateTime.formatIso(yield* DateTime.now);
      yield* dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(label),
        threadId: bot,
        nukoApprovalQuestions: questions.map((asked) => ({
          ...asked,
          question: "Allow it? Yes / No",
          askedAt,
        })),
      });
    }),
  );

const tables = Story.perform(
  "the server's own tables",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotChatTables(sql);
    yield* ensureRoutineTables(sql);
  }),
);

const workerWaits: ReadonlyArray<Steps> = [
  tables,
  ...createsBots(bot, otherBot),
  Story.runningTurn(worker, "Release the build"),
  Story.emit(Provider.approvalRequest(worker, { id: release })),
  updates("the worker is the Bot's", worker, { groupedUnderThreadId: bot }),
];
const ownerWasAsked: ReadonlyArray<Steps> = [
  ...workerWaits,
  asks("the Bot asks the owner", { threadId: worker, requestId: release }),
];

const types = (text: string, message: Partial<OwnerMessage> = {}, answerThere?: AnswerThere) =>
  Story.perform(
    `the owner types "${text}"`,
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const id = message.commandId ?? `typed:${text}`;
      const { botConfig } = (yield* threads.getThreadShell(bot))!;
      const shown = nukoSeenApproval({ botConfig });
      yield* nukoWithTypedApproval(
        {
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId: bot,
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          ...(shown === undefined ? {} : { nukoSeenApproval: shown }),
          ...message,
        },
        (command) => threads.dispatch(command),
      );
    }).pipe(
      Effect.provideService(NukoAskSourceHolder, {
        port: {
          read: () => Effect.fail("unreachable"),
          respond: () => Effect.fail("unreachable"),
          ...(answerThere === undefined ? {} : { answerApproval: answerThere }),
        },
      }),
      Effect.provide(NodeCrypto.layer),
    ),
  );
type AnswerThere = NonNullable<
  NonNullable<(typeof NukoAskSourceHolder)["Service"]["port"]>["answerApproval"]
>;

const workerReceives = (decision: "accept" | "decline", requestId = release) =>
  Story.call(Provider.respondToRuntimeRequest, { threadId: worker, requestId, decision });
const stillWaits = (threadId = worker, requestId = release) =>
  Story.projection(threadId, ({ runtimeRequests }) =>
    assert.strictEqual(runtimeRequests.find(({ id }) => id === requestId)?.status, "pending"),
  );
const botReads = (...texts: ReadonlyArray<string | RegExp>) =>
  Story.projection(bot, ({ messages }) => {
    assert.lengthOf(messages, texts.length);
    texts.forEach((text, index) =>
      typeof text === "string"
        ? assert.strictEqual(messages[index]!.text, text)
        : assert.match(messages[index]!.text, text),
    );
  });
const openQuestions = (count: number) =>
  Story.projection(bot, ({ thread }) =>
    assert.lengthOf(thread.botConfig?.approvalQuestions ?? [], count),
  );
const approvalEnds = (resolution: "resolved" | "expired") =>
  Story.perform(
    `the server tells of the ${resolution} approval`,
    Effect.gen(function* () {
      yield* (yield* BotService.BotService).handleMilestone({
        id: MilestoneId.make(`thread.input_resolved:${release}`),
        type: "thread.input_resolved",
        projectId: ProjectId.make("project"),
        threadId: worker,
        parentThreadId: null,
        isSubagentChild: false,
        actor: { type: "user" },
        occurredAt: "2026-12-24T10:01:00.000Z",
        requestId: release,
        kind: "approval",
        resolution,
      });
    }).pipe(
      Effect.provide(layerBots),
      Effect.provideService(BotWakeBatchWindowMs, 0),
      Effect.scoped,
    ),
  );

const story = (name: string) => Story.make({ name, openEnded: true });

describe("the owner types the answer to the one open approval", () => {
  it.effect.each([
    { text: "Yes", decision: "accept" },
    { text: "  yes ", decision: "accept" },
    { text: "YES", decision: "accept" },
    { text: "No", decision: "decline" },
    { text: " nO", decision: "decline" },
  ] as const)('"$text" presses the button, and the Bot still reads it', ({ text, decision }) =>
    story("typed-counts")(
      ...ownerWasAsked,
      types(text),
      workerReceives(decision),
      Story.succeed(Provider.respondToRuntimeRequest),
      botReads(text),
      approvalEnds("resolved"),
      openQuestions(0),
    ),
  );

  it.effect.each([
    "yes, go ahead",
    "ok",
    "yes but",
    "Yes.",
    "Yes!",
    "No.",
    "Yes?",
    '"Yes"',
    "yes yes",
  ])('"%s" still needs the button', (text) =>
    story("typed-other-words")(...ownerWasAsked, types(text), stillWaits(), botReads(text)),
  );

  it.effect.each<{ readonly why: string; readonly message: Partial<OwnerMessage> }>([
    { why: "sent before any question was shown", message: { nukoSeenApproval: undefined } },
    {
      why: "sent while an earlier question was shown",
      message: { nukoSeenApproval: { requestId: deploy, askedAt: storyStart } },
    },
    {
      why: "sent before the Bot asked again in other words",
      message: { nukoSeenApproval: { requestId: release, askedAt: "2026-12-24T10:00:00Z" } },
    },
    { why: "from a Bot", message: { senderThreadId: otherBot, createdBy: "agent" } },
    {
      why: "from a Bot on a linked machine",
      message: {
        linkedSender: { environmentId: mac, threadId: otherBot, title: "Other", nukoBot: {} },
      },
    },
    {
      why: "that quotes something",
      message: { context: { version: 1, records: [{ contextId: "quote" } as never] } },
    },
    {
      why: "with a file",
      message: {
        attachments: [
          { type: "file", id: "note", name: "note.txt", mimeType: "text/plain", sizeBytes: 1 },
        ] as never,
      },
    },
  ])("a Yes $why does not count", ({ message }) =>
    story("typed-not-the-owners-new-words")(...ownerWasAsked, types("Yes", message), stillWaits()),
  );

  it.effect("does not count while two approvals are open", () =>
    story("typed-two-approvals")(
      ...workerWaits,
      Story.emit(Provider.approvalRequest(worker, { id: deploy })),
      asks(
        "the Bot asks about both",
        { threadId: worker, requestId: release },
        { threadId: worker, requestId: deploy },
      ),
      types("Yes", { nukoSeenApproval: { requestId: release, askedAt: storyStart } }),
      stillWaits(),
      stillWaits(worker, deploy),
    ),
  );

  it.effect("does not count while another worker waits for something too", () =>
    story("typed-another-worker")(
      ...ownerWasAsked,
      Story.runningTurn(otherWorker, "Deploy the site"),
      Story.emit(Provider.userInputRequest(otherWorker, { id: "which-site" })),
      updates("the other worker is the Bot's", otherWorker, { groupedUnderThreadId: bot }),
      types("Yes"),
      stillWaits(),
    ),
  );

  it.effect("does not count while a question card is open in the chat", () =>
    story("typed-open-card")(
      ...ownerWasAsked,
      Story.perform(
        "the Bot has a card open",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            INSERT INTO nuko_bot_questions
              (question_id, bot_thread_id, created_at, question, options_json, status)
            VALUES ('card', ${bot}, '2026-12-24T10:00:00Z', 'Which color?', '[]', 'open')
          `,
        ),
      ),
      types("Yes"),
      stillWaits(),
      botReads("Yes"),
    ),
  );

  it.effect("does not count when the Bot asked nothing", () =>
    story("typed-nothing-asked")(...workerWaits, types("Yes"), stillWaits()),
  );

  it.effect("sent again after its connection dropped, it does not answer the next question", () =>
    story("typed-sent-again")(
      ...ownerWasAsked,
      types("Yes"),
      workerReceives("accept"),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.emit(Provider.approvalRequest(worker, { id: deploy })),
      asks("the Bot asks about the next one", { threadId: worker, requestId: deploy }),
      types("Yes"),
      stillWaits(worker, deploy),
      botReads("Yes"),
    ),
  );

  it.effect("the button and the message give one answer, whichever is first", () =>
    story("typed-and-pressed")(
      ...ownerWasAsked,
      Story.when(Thread.respond(worker, release, { decision: "decline" })),
      workerReceives("decline"),
      types("Yes"),
      Story.succeed(Provider.respondToRuntimeRequest),
      botReads("Yes"),
      Story.emit(Provider.approvalRequest(worker, { id: deploy })),
      asks("the Bot asks again", { threadId: worker, requestId: deploy }),
      types("Yes", { commandId: CommandId.make("second") }),
      workerReceives("accept", deploy),
      Story.when(Thread.respond(worker, deploy, { decision: "decline" })),
      Story.rejected("OrchestratorDispatchError", /is resolved/),
    ),
  );

  it.effect("the owner sees that the approval lapsed before the Yes, and nothing is allowed", () =>
    story("typed-after-lapse")(
      ...ownerWasAsked,
      Story.reconcile("startup"),
      types("Yes"),
      approvalEnds("expired"),
      Story.projection(worker, ({ runtimeRequests }) =>
        assert.deepEqual(
          runtimeRequests.map(({ status, decision }) => [status, decision]),
          [["expired", undefined]],
        ),
      ),
      Story.projection(bot, ({ thread }) =>
        assert.deepEqual(
          thread.botConfig?.approvalLapses?.map(({ requestId }) => requestId),
          [release],
        ),
      ),
    ),
  );

  it.effect("the chat says so when the worker's agent never took the Yes", () => {
    const refused = Story.fail(
      Provider.respondToRuntimeRequest,
      (call) =>
        new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
          driver: call.driver,
          requestId: call.requestId,
          cause: "socket closed",
        }),
    );
    const triedAgain = [refused, Story.advance("1 second"), workerReceives("accept")];
    return story("typed-undelivered")(
      ...ownerWasAsked,
      types("Yes"),
      workerReceives("accept"),
      ...triedAgain,
      ...triedAgain,
      ...triedAgain,
      ...triedAgain,
      refused,
      botReads("Yes", /may not have reached that worker/),
    );
  });
});

describe("the worker is on a linked machine", () => {
  it.effect("only this server's header says that the owner answered, never a tool's input", () =>
    Effect.gen(function* () {
      const home = EnvironmentId.make("env:home");
      const calls: Array<{ readonly scope: McpInvocationScope; readonly params: unknown }> = [];
      const port = makeNukoAskSourcePort({
        environmentId: home,
        threads: {} as never,
        forwarding: {
          call: (scope: McpInvocationScope, _tool: unknown, _to: unknown, params: unknown) =>
            Effect.sync(() => {
              calls.push({ scope, params });
              return { answered: true };
            }),
        } as never,
        scopeFor: (from) =>
          Effect.succeed(linkedWorkerScope(home, from, ProviderInstanceId.make("codex"))),
      });
      yield* port.answerApproval!(
        bot,
        { environmentId: mac, threadId: worker, requestId: release },
        "accept",
      );
      const [{ scope, params }] = calls as [(typeof calls)[number]];
      const received = (from: Pick<McpInvocationScope, "requestNamespace">) =>
        nukoForwardBotTurn(
          {} as never,
          {
            id: bot,
            title: "Guide",
            lineage: { parentThreadId: null },
            botConfig: { enabled: true, muteChildren: false },
          } as never,
          NukoPeerWorkerApproval.name,
          {},
          from,
        ).pipe(
          Effect.map((turn) =>
            nukoReadPeerTurnHeader(
              nukoPeerTurnHeader(turn, "full-access"),
              "full-access",
              home,
              "Guide",
            ),
          ),
        );
      assert.deepInclude((yield* received(scope)) as object, {
        nukoBotTurn: {
          bot: "Guide",
          unattested: true,
          ownerApprovalAnswer: { requestId: release, decision: "accept" },
        },
      });
      assert.notProperty(
        yield* received(linkedWorkerScope(home, bot, ProviderInstanceId.make("codex"))),
        "nukoBotTurn",
      );
      assert.deepEqual(params, {
        action: "respond",
        threadId: worker,
        requestId: release,
        decision: "accept",
      });
    }),
  );

  const askedAboutLinked: ReadonlyArray<Steps> = [
    tables,
    ...createsBots(bot),
    asks("the Bot asks about a linked worker", {
      threadId: worker,
      requestId: release,
      environmentId: mac,
    }),
  ];

  it.effect("passes the owner's answer on, and closes the question", () => {
    const passedOn: Array<unknown> = [];
    return story("typed-linked")(
      ...askedAboutLinked,
      types("No", {}, (from, approval, decision) =>
        Effect.sync(() => {
          passedOn.push({ from, approval, decision });
        }),
      ),
      botReads("No"),
      openQuestions(0),
      Story.perform(
        "one answer went over the link",
        Effect.sync(() =>
          assert.deepEqual(passedOn, [
            {
              from: bot,
              approval: { environmentId: mac, threadId: worker, requestId: release },
              decision: "decline",
            },
          ]),
        ),
      ),
    );
  });

  it.effect(
    "answers one question once: never one of two, nor the next when it is sent again",
    () => {
      const passedOn: Array<RuntimeRequestId> = [];
      const passes: AnswerThere = (_, { requestId }) =>
        Effect.sync(() => {
          passedOn.push(requestId);
        });
      const linked = (requestId: RuntimeRequestId) => ({
        threadId: worker,
        requestId,
        environmentId: mac,
      });
      const wentOver = (...requests: ReadonlyArray<RuntimeRequestId>) =>
        Story.perform(
          `${requests.length} answers went over the link`,
          Effect.sync(() => assert.deepEqual(passedOn, requests)),
        );
      return story("typed-linked-once")(
        ...askedAboutLinked,
        asks("the Bot asks about two", linked(release), linked(deploy)),
        types(
          "Yes",
          {
            commandId: CommandId.make("while-two-are-open"),
            nukoSeenApproval: { requestId: release, askedAt: storyStart },
          },
          passes,
        ),
        wentOver(),
        asks("one is left", linked(release)),
        types("Yes", {}, passes),
        wentOver(release),
        asks("the Bot asks about the next one", linked(deploy)),
        types("Yes", {}, passes),
        wentOver(release),
        openQuestions(1),
      );
    },
  );

  it.effect.each<{
    readonly why: NukoAskSourceFailure;
    readonly open: number;
    readonly line: RegExp;
  }>([
    { why: "unreachable", open: 1, line: /may not have reached that worker/ },
    { why: "refused", open: 1, line: /may not have reached that worker/ },
    { why: "settled", open: 0, line: /had already ended, so it changed nothing/ },
  ])("the chat says so when the answer is $why, with $open question open", ({ why, open, line }) =>
    story("typed-linked-lost")(
      ...askedAboutLinked,
      types("Yes", {}, () => Effect.fail(why)),
      openQuestions(open),
      Story.projection(bot, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ text }) => line.test(text)),
          1,
        ),
      ),
    ),
  );
});
