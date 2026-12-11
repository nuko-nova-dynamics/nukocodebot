import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
  EnvironmentId,
  MessageId,
  type NukoBotChainUpdate,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeNukoBotChatLine } from "./botChatLine.ts";

const botId = ThreadId.make("bot-ada");
const workerId = ThreadId.make("worker-1");
const runId = RunId.make("run-2");
const firstRunId = RunId.make("run-1");

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const userItem = (
  id: string,
  at: number,
  text: string,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item-${id}`),
    type: "user_message",
    messageId: MessageId.make(id),
    threadId: botId,
    runId,
    nodeId: null,
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    inputIntent: "steer",
    status: "completed",
    startedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

const assistantItem = (
  id: string,
  at: number,
  text: string,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item-${id}`),
    type: "assistant_message",
    messageId: MessageId.make(id),
    threadId: botId,
    runId,
    nodeId: null,
    text,
    streaming: false,
    status: "completed",
    startedAt: DateTime.makeUnsafe(at),
    completedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

const notificationItem = (
  id: string,
  at: number,
  summary: string,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item-${id}`),
    type: "notification",
    threadId: botId,
    runId,
    nodeId: null,
    status: "completed",
    source: { kind: "system" },
    outcome: "updated",
    summary,
    startedAt: DateTime.makeUnsafe(at),
    completedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

const sendItem = (id: string, at: number, message: string): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(id),
    type: "dynamic_tool",
    status: "completed",
    threadId: botId,
    runId,
    toolName: "mcp__t3-code__send_to_user",
    output: { sentMessage: message },
    startedAt: DateTime.makeUnsafe(at),
    completedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
  }) as unknown as OrchestrationV2TurnItem;

const updated = (item: OrchestrationV2TurnItem): OrchestrationV2DomainEvent =>
  ({ type: "turn-item.updated", threadId: item.threadId, payload: item }) as never;

const settled = { type: "thread.run_settled", threadId: botId, runId };

/** One Bot and one worker; `turnItems` and `replies` are what the store holds for `runId`. */
const world = (
  input: {
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly turnItemsByRun?: Readonly<Record<string, ReadonlyArray<OrchestrationV2TurnItem>>>;
    readonly runs?: ReadonlyArray<{
      readonly id: RunId;
      readonly ordinal: number;
      readonly userMessageId?: MessageId;
      readonly restartContinuationOfRunId?: RunId;
      readonly backgroundContinuationOfRunId?: RunId;
      readonly requestedAt?: DateTime.Utc;
      readonly startedAt?: DateTime.Utc | null;
      readonly completedAt?: DateTime.Utc | null;
    }>;
    readonly replies?: ReadonlyArray<{ readonly at: number; readonly text: string }>;
    readonly activeRunId?: RunId | null;
    readonly initialChatLine?: {
      readonly at: string;
      readonly text?: string;
      readonly byUser?: true;
    };
    readonly initialMessagedAt?: string;
    readonly initialMessagePreview?: string;
    readonly seenCommandIds?: ReadonlySet<string>;
  } = {},
) => {
  const lines: Array<unknown> = [];
  const seen = new Set<string>(input.seenCommandIds);
  let config: Record<string, unknown> = {
    enabled: true,
    muteChildren: false,
    ...(input.initialChatLine === undefined ? {} : { chatLine: input.initialChatLine }),
    ...(input.initialMessagedAt === undefined ? {} : { messagedAt: input.initialMessagedAt }),
    ...(input.initialMessagePreview === undefined
      ? {}
      : { messagePreview: input.initialMessagePreview }),
  };
  const reactor = makeNukoBotChatLine(
    {
      dispatch: (command: {
        commandId: string;
        botMessagedAt?: string;
        nukoBotChain: NukoBotChainUpdate;
      }) =>
        Effect.sync(() => {
          // Simulate orchestrator receipt deduplication: repeated commandIds are no-ops.
          if (seen.has(command.commandId)) return;
          seen.add(command.commandId);
          if (command.nukoBotChain.chatLine !== undefined)
            lines.push(command.nukoBotChain.chatLine);
          config = applyNukoBotChainUpdate(config, command.nukoBotChain);
        }),
    } as never,
    {
      findThread: (threadId: ThreadId) =>
        Effect.sync(() => ({
          botConfig: threadId === botId ? config : null,
          lineage: { parentThreadId: null },
        })),
      listBots: () => Effect.succeed([{ threadId: botId, title: "Ada" }]),
      getThreadShell: () =>
        Effect.succeed({ latestRunId: runId, activeRunId: input.activeRunId ?? null }),
      getThreadRecords: (
        _threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter: {
          readonly runIds?: ReadonlyArray<RunId>;
          readonly latestRunLimit?: number;
          readonly turnItemRunId?: RunId;
        } = {},
      ) =>
        Effect.succeed(
          fields[0] === "runs"
            ? {
                runs: (() => {
                  const filtered = (input.runs ?? [{ id: firstRunId, ordinal: 1 }]).filter(
                    (run) => filter.runIds === undefined || filter.runIds.includes(run.id),
                  );
                  return filter.latestRunLimit === undefined
                    ? filtered
                    : [...filtered]
                        .sort((left, right) => right.ordinal - left.ordinal)
                        .slice(0, filter.latestRunLimit);
                })(),
              }
            : fields[0] === "turnItems"
              ? {
                  turnItems:
                    filter.turnItemRunId !== undefined &&
                    input.turnItemsByRun?.[filter.turnItemRunId] !== undefined
                      ? input.turnItemsByRun[filter.turnItemRunId]!
                      : (input.turnItems ?? []),
                }
              : {
                  messages: (input.replies ?? []).map((reply, index) => ({
                    id: MessageId.make(`reply-${index}`),
                    role: "assistant",
                    text: reply.text,
                    createdAt: DateTime.makeUnsafe(reply.at),
                  })),
                },
        ),
    } as never,
  );
  return { lines, reactor, config: () => config };
};

it.effect("puts what the Bot sends with send_to_user on its config as it is sent", () =>
  Effect.gen(function* () {
    const { lines, reactor } = world();
    yield* reactor.onEvent(updated(sendItem("sent-1", 1_000, "The **build** is green.")));
    assert.deepStrictEqual(lines, [{ at: iso(1_000), text: "The build is green." }]);
  }),
);

it.effect("shows a queued message only once its turn starts, and a cancelled one never", () =>
  Effect.gen(function* () {
    const { lines, reactor } = world();
    const queued = { inputIntent: "queued_turn", status: "pending" };
    yield* reactor.onEvent(updated(userItem("q-1", 1_000, "draft", queued)));
    yield* reactor.onEvent(updated(userItem("q-1", 1_000, "draft, edited", queued)));
    yield* reactor.onEvent(
      updated(userItem("q-2", 1_500, "never mind", { ...queued, status: "cancelled" })),
    );
    assert.deepStrictEqual(lines, []);
    yield* reactor.onEvent(
      updated(userItem("q-1", 2_000, "draft, edited", { inputIntent: "queued_turn" })),
    );
    assert.deepStrictEqual(lines, [{ at: iso(2_000), text: "draft, edited", byUser: true }]);
  }),
);

it.effect("keeps a steer newer than an earlier send when the run ends without a reply", () =>
  Effect.gen(function* () {
    const send = sendItem("sent-1", 1_000, "Here is the cost model.");
    const steer = userItem("steer", 2_000, "so it's not profitable?");
    const { reactor, config } = world({ turnItems: [send, steer] });
    yield* reactor.onEvent(updated(send));
    yield* reactor.onEvent(updated(steer));
    yield* reactor.onRunSettled(settled);
    // A late copy of the older send changes nothing either.
    yield* reactor.onEvent(updated(sendItem("sent-1", 1_000, "Here is the cost model.")));
    assert.deepStrictEqual(config().chatLine, {
      at: iso(2_000),
      text: "so it's not profitable?",
      byUser: true,
    });
  }),
);

it.effect("shows the final reply of a routine turn Julio steered, once it ends", () =>
  Effect.gen(function* () {
    const routine = userItem("routine", 1_000, "Check the deploys.", {
      inputIntent: "turn_start",
      creationSource: "server",
      scheduledTaskId: "scheduled-task:deploys",
    });
    const steer = userItem("steer", 2_000, "skip staging");
    const { lines, reactor } = world({
      turnItems: [routine, steer],
      replies: [{ at: 3_000, text: "Done, staging skipped." }],
    });
    yield* reactor.onEvent(updated(routine));
    yield* reactor.onEvent(updated(steer));
    yield* reactor.onRunSettled(settled);
    assert.deepStrictEqual(lines, [
      { at: iso(2_000), text: "skip staging", byUser: true },
      { at: iso(3_000), text: "Done, staging skipped." },
    ]);
  }),
);

it.effect("keeps a line that looks like a secret off the config, even past the first scan", () =>
  Effect.gen(function* () {
    const { lines, reactor } = world();
    yield* reactor.onEvent(
      updated(userItem("m-1", 1_000, "use ghp_abcdefghijklmnopqrstuvwxyz0123")),
    );
    // Markdown cleanup drops the code block, which brings the token into the preview.
    const code = `\`\`\`\n${"x = 1\n".repeat(120)}\`\`\``;
    yield* reactor.onEvent(
      updated(userItem("m-2", 2_000, `${code}\nThe key is ghp_abcdefghijklmnopqrstuvwxyz0123`)),
    );
    assert.deepStrictEqual(lines, [
      { at: iso(1_000), byUser: true },
      { at: iso(2_000), byUser: true },
    ]);
  }),
);

it.effect("skips workers, the setup prompt, and peer Bot messages, and shows guest messages", () =>
  Effect.gen(function* () {
    const { lines, reactor } = world();
    yield* reactor.onEvent(updated(userItem("w", 1_000, "Run the tests.", { threadId: workerId })));
    yield* reactor.onEvent(
      updated(
        userItem("setup", 1_000, "You are a new Bot named Ada…", {
          runId: firstRunId,
          inputIntent: "turn_start",
          creationSource: "server",
        }),
      ),
    );
    // Another Bot's message or automatic reply belongs in the Bot-to-Bot lane, not Julio's preview.
    yield* reactor.onEvent(
      updated(
        userItem("peer", 2_000, "Review is done.", {
          createdBy: "agent",
          creationSource: "server",
          inputIntent: "turn_start",
          senderThreadId: workerId,
        }),
      ),
    );
    assert.deepStrictEqual(lines, []);
    yield* reactor.onEvent(
      updated(
        userItem("guest", 3_000, "Message from guest Sam, sent by the owner: hi there", {
          context: { guest: { name: "Sam", text: "hi there" } },
        }),
      ),
    );
    assert.deepStrictEqual(lines, [{ at: iso(3_000), text: "hi there" }]);
  }),
);

it.effect("gives a Bot without a line the newest one from its latest run at startup", () =>
  Effect.gen(function* () {
    const { lines, reactor } = world({
      turnItems: [sendItem("sent-1", 1_000, "v7 is up."), userItem("steer", 2_000, "and v8?")],
      replies: [{ at: 1_500, text: "It's profitable." }],
      activeRunId: runId,
    });
    yield* reactor.backfill();
    assert.deepStrictEqual(lines, [{ at: iso(2_000), text: "and v8?", byUser: true }]);
  }),
);

it.effect(
  "does not overwrite Julio's sidebar line with a late peer-steered reply in the same run",
  () =>
    Effect.gen(function* () {
      const { lines, reactor } = world({
        turnItems: [
          userItem("julio-1", 1_000, "How is staging?"),
          userItem("peer-steer", 3_000, "Send me the deploy logs.", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: workerId,
          }),
        ],
        replies: [
          { at: 2_000, text: "Staging is green." },
          { at: 4_000, text: "Sent deploy logs to peer." },
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(lines, [{ at: iso(2_000), text: "Staging is green." }]);
    }),
);

it.effect(
  "keeps JWC's sidebar line on Julio's human lane when Miami Web AI steers and finishes the run",
  () =>
    Effect.gen(function* () {
      const miamiId = ThreadId.make("bot-miami");
      const { reactor, config } = world({
        turnItems: [
          notificationItem("wake", 1_000, "Command finished", { ordinal: 1 }),
          userItem("julio", 2_000, "did you get it?", { ordinal: 2 }),
          sendItem("sent-1", 3_000, "Both items are moving."),
          userItem("miami-1", 4_000, "For you, from my mail watch.", {
            ordinal: 4,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: miamiId,
          }),
          assistantItem("a-1", 5_000, "So far Q6-Q7...", { ordinal: 5 }),
          userItem("miami-2", 6_000, "Miami Web AI's answer to your message:\n\nAll good.", {
            ordinal: 6,
            createdBy: "agent",
            creationSource: "server",
            senderThreadId: miamiId,
          }),
          assistantItem(
            "a-2",
            7_000,
            "Nothing needs doing on my side either. Miami Web AI confirmed both items stay with me.",
            { ordinal: 7 },
          ),
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(config().chatLine, {
        at: iso(3_000),
        text: "Both items are moving.",
      });
    }),
);

it.effect(
  "uses turn-item ordinal order over skewed timestamps and skips commentary, cancelled, and group replies",
  () =>
    Effect.gen(function* () {
      const { reactor, config } = world({
        turnItems: [
          notificationItem("wake", 1_000, "Background wake", { ordinal: 1 }),
          assistantItem("private-pre-steer", 1_500, "Checking private wake logs.", { ordinal: 2 }),
          userItem("julio", 2_000, "how is prod?", { ordinal: 3 }),
          assistantItem("commentary", 2_200, "Checking pods now.", {
            ordinal: 4,
            phase: "commentary",
          }),
          assistantItem("human-reply", 2_500, "Prod is healthy.", {
            ordinal: 5,
            phase: "final_answer",
          }),
          assistantItem("cancelled", 2_600, "Aborted draft.", {
            ordinal: 6,
            status: "cancelled",
          }),
          // Skewed timestamp earlier than human-reply, but higher ordinal -> must still be peer-owned.
          userItem("group-steer", 2_400, "Group ping", {
            ordinal: 7,
            createdBy: "agent",
            creationSource: "mcp",
            nukoBotGroup: { groupId: "life-chat", groupName: "Life chat", hop: 0 },
          }),
          assistantItem("group-reply", 2_450, "Group reply that must stay out of sidebar.", {
            ordinal: 8,
            phase: "final_answer",
          }),
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(config().chatLine, {
        at: iso(2_500),
        text: "Prod is healthy.",
      });
    }),
);

it.effect(
  "shows Julio's citation comment in chatLine instead of 'Assistant quote' and still redacts secrets",
  () =>
    Effect.gen(function* () {
      const { lines, reactor } = world();
      const citation1 =
        "[Assistant quote](t3-citation://v1/env/thread/msg?text=Stripe+setup&start=0&end=12&prefix=&suffix=&comment=they+need+bank+account+odnt+them%3F)";
      const citation2 =
        "[Assistant quote](t3-citation://v1/env/thread/msg?text=Domain+registered+in+JJ%27s+name&start=0&end=30&prefix=&suffix=)";
      yield* reactor.onEvent(updated(userItem("cite-1", 1_000, `${citation1} ${citation2}`)));
      const secretCitation =
        "[Assistant quote](t3-citation://v1/env/thread/msg?text=ok&start=0&end=2&prefix=&suffix=&comment=use+ghp_abcdefghijklmnopqrstuvwxyz0123)";
      yield* reactor.onEvent(updated(userItem("cite-2", 2_000, secretCitation)));
      // An opaque password value quoted without its key label still holds its label in `prefix`.
      const opaqueCredentialCitation =
        "[Assistant quote](t3-citation://v1/env/thread/msg?text=mySuperSecretPass99&start=9&end=28&prefix=password%3D&suffix=)";
      yield* reactor.onEvent(updated(userItem("cite-3", 3_000, opaqueCredentialCitation)));
      assert.deepStrictEqual(lines, [
        {
          at: iso(1_000),
          text: "they need bank account odnt them? Domain registered in JJ's name",
          byUser: true,
        },
        {
          at: iso(2_000),
          byUser: true,
        },
        {
          at: iso(3_000),
          byUser: true,
        },
      ]);
    }),
);

it.effect(
  "does not let an answered async question card retroactively publish an earlier peer reply",
  () =>
    Effect.gen(function* () {
      const miamiId = ThreadId.make("bot-miami");
      const { lines, reactor } = world({
        turnItems: [
          userItem("peer-start", 1_000, "Check my mail watch.", {
            ordinal: 1,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: miamiId,
          }),
          {
            id: TurnItemId.make("item-card"),
            type: "user_input_request",
            requestId: "req-1",
            threadId: botId,
            runId,
            ordinal: 2,
            status: "completed",
            responseMode: "message",
            questions: [],
            questionAnswer: {
              requestId: "req-1",
              answers: { q1: "Yes" },
              attachmentsByQuestionId: {},
              questionTextById: { q1: "Approve?" },
            },
            startedAt: DateTime.makeUnsafe(1_500),
            completedAt: DateTime.makeUnsafe(4_000),
            updatedAt: DateTime.makeUnsafe(4_000),
          } as unknown as OrchestrationV2TurnItem,
          assistantItem("peer-reply", 2_000, "Peer-only answer before card was answered.", {
            ordinal: 3,
          }),
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(lines, []);
    }),
);

it.effect(
  "repairs an existing pre-fix peer reply or raw 'Assistant quote' chatLine during startup backfill",
  () =>
    Effect.gen(function* () {
      const miamiId = ThreadId.make("bot-miami");
      const run978 = RunId.make("run-978");
      const run979 = RunId.make("run-979");
      const { config, reactor } = world({
        runs: [
          { id: run978, ordinal: 978 },
          { id: run979, ordinal: 979 },
        ],
        initialChatLine: {
          at: iso(7_000),
          text: "Nothing needs doing on my side either. Miami Web AI confirmed both items stay with me.",
        },
        turnItemsByRun: {
          [run978]: [
            userItem("julio", 2_000, "did you get it?", { runId: run978, ordinal: 1 }),
            sendItem("sent-1", 3_000, "Both items are moving."),
            userItem("miami-2", 6_000, "Miami Web AI's answer", {
              runId: run978,
              ordinal: 3,
              createdBy: "agent",
              creationSource: "server",
              senderThreadId: miamiId,
            }),
            assistantItem(
              "a-2",
              7_000,
              "Nothing needs doing on my side either. Miami Web AI confirmed both items stay with me.",
              { runId: run978, ordinal: 4 },
            ),
          ],
          [run979]: [
            notificationItem("wake-979", 8_000, "Open work update", { runId: run979, ordinal: 1 }),
          ],
        },
      });
      yield* reactor.backfill();
      assert.deepStrictEqual(config().chatLine, {
        at: iso(3_000),
        text: "Both items are moving.",
      });

      const rawCitation =
        "[Assistant quote](t3-citation://v1/env/thread/msg?text=Stripe+setup&start=0&end=12&prefix=&suffix=&comment=they+need+bank+account+odnt+them%3F)";
      // Even when the original commandId already exists in orchestrator receipts, repair uses a
      // distinct repair commandId so it never clears chatLine and leaves it empty.
      const citationWorld = world({
        runs: [{ id: runId, ordinal: 2 }],
        initialChatLine: {
          at: iso(5_000),
          text: "Assistant quote Assistant quote",
          byUser: true,
        },
        seenCommandIds: new Set([`nuko-bot-chat-line:${botId}:user:item-cite-old`]),
        turnItemsByRun: {
          [runId]: [userItem("cite-old", 5_000, `${rawCitation} ${rawCitation}`, { ordinal: 1 })],
        },
      });
      yield* citationWorld.reactor.backfill();
      assert.deepStrictEqual(citationWorld.config().chatLine, {
        at: iso(5_000),
        text: "they need bank account odnt them? they need bank account odnt them?",
        byUser: true,
      });

      // Legacy Codex peer preview stamped at startedAt (7s before completedAt) AND mobile
      // messagePreview both repair cleanly.
      const codexPeerWorld = world({
        runs: [{ id: runId, ordinal: 2 }],
        initialChatLine: {
          at: iso(10_000),
          text: "Peer reply from a long turn.",
        },
        initialMessagedAt: iso(17_000),
        initialMessagePreview: "Peer reply from a long turn.",
        turnItemsByRun: {
          [runId]: [
            userItem("julio", 1_000, "status?", { ordinal: 1 }),
            assistantItem("human-1", 2_000, "All good on staging.", { ordinal: 2 }),
            userItem("peer-1", 9_000, "Ping from Miami", {
              ordinal: 3,
              createdBy: "agent",
              senderThreadId: miamiId,
            }),
            assistantItem("peer-reply", 17_000, "Peer reply from a long turn.", {
              ordinal: 4,
              startedAt: DateTime.makeUnsafe(10_000),
              completedAt: DateTime.makeUnsafe(17_000),
            }),
          ],
        },
      });
      yield* codexPeerWorld.reactor.backfill();
      assert.deepStrictEqual(codexPeerWorld.config().chatLine, {
        at: iso(2_000),
        text: "All good on staging.",
      });
      assert.strictEqual(codexPeerWorld.config().messagePreview, "All good on staging.");

      // An older peer reply with the same text as a later urgent alert must not touch the alert.
      const urgentWorld = world({
        runs: [
          { id: run978, ordinal: 978 },
          { id: run979, ordinal: 979 },
        ],
        initialMessagedAt: iso(90_000),
        initialMessagePreview: "Action needed.",
        turnItemsByRun: {
          [run978]: [
            userItem("peer-old", 1_000, "Ping", {
              runId: run978,
              ordinal: 1,
              createdBy: "agent",
              senderThreadId: miamiId,
            }),
            assistantItem("peer-old-reply", 2_000, "Action needed.", {
              runId: run978,
              ordinal: 2,
            }),
          ],
          [run979]: [
            userItem("julio-late", 80_000, "Update?", { runId: run979, ordinal: 1 }),
            assistantItem("human-late", 90_000, "Later chat reply.", {
              runId: run979,
              ordinal: 2,
            }),
          ],
        },
      });
      yield* urgentWorld.reactor.backfill();
      assert.strictEqual(urgentWorld.config().messagePreview, "Action needed.");
    }),
);

it.effect(
  "keeps the Bot's sidebar line on its reply to Julio when a worker steers into an unanswered human run",
  () =>
    Effect.gen(function* () {
      const { reactor, config } = world({
        turnItems: [
          userItem("julio-1441", 1_000, "Figure it out - who is it", { ordinal: 1 }),
          userItem("worker-1441", 2_000, "No. No reader signed in.", {
            ordinal: 2,
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: {
              environmentId: EnvironmentId.make("env:buypower"),
              threadId: ThreadId.make("mcp:launch:audit-lead"),
              title: "JWC facts audit",
            },
          }),
          assistantItem("reply-1441", 3_000, "It's Google Play reviewing the new Android build.", {
            ordinal: 3,
          }),
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(config().chatLine, {
        at: iso(3_000),
        text: "It's Google Play reviewing the new Android build.",
      });

      // Restarting after the worker steer before the Bot replied must still inherit human ownership.
      const resumedRunId = RunId.make("run-1441-resumed");
      const resumedWorld = world({
        runs: [
          { id: runId, ordinal: 2, userMessageId: MessageId.make("julio-1441") },
          {
            id: resumedRunId,
            ordinal: 3,
            restartContinuationOfRunId: runId,
            userMessageId: MessageId.make("message:restart-continuation:run-2"),
          },
        ],
        turnItemsByRun: {
          [runId]: [
            userItem("julio-1441", 1_000, "Figure it out - who is it", { ordinal: 1 }),
            userItem("worker-1441", 2_000, "No. No reader signed in.", {
              ordinal: 2,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: EnvironmentId.make("env:buypower"),
                threadId: ThreadId.make("mcp:launch:audit-lead"),
                title: "JWC facts audit",
              },
            }),
          ],
          [resumedRunId]: [
            userItem("message:restart-continuation:run-2", 3_000, "Continue where you left off.", {
              runId: resumedRunId,
              ordinal: 1,
              createdBy: "agent",
              creationSource: "server",
            }),
            assistantItem(
              "reply-1441-resumed",
              4_000,
              "It's Google Play reviewing the new Android build.",
              { runId: resumedRunId, ordinal: 2 },
            ),
          ],
        },
      });
      yield* resumedWorld.reactor.onRunSettled({
        type: "thread.run_settled",
        threadId: botId,
        runId: resumedRunId,
      });
      assert.deepStrictEqual(resumedWorld.config().chatLine, {
        at: iso(4_000),
        text: "It's Google Play reviewing the new Android build.",
      });

      // When Julio was already answered via send_to_user before a restart, a linked worker steer in
      // the resumed run must NOT overwrite Julio's sidebar line with a private worker wrap-up.
      const answeredCutRun = RunId.make("run-answered-cut");
      const answeredResumedRun = RunId.make("run-answered-resumed");
      const answeredWorld = world({
        runs: [
          { id: answeredCutRun, ordinal: 4, userMessageId: MessageId.make("julio-answered") },
          {
            id: answeredResumedRun,
            ordinal: 5,
            restartContinuationOfRunId: answeredCutRun,
            userMessageId: MessageId.make("message:restart-continuation:run-answered-cut"),
          },
        ],
        initialChatLine: { at: iso(2_000), text: "Both items are moving." },
        turnItemsByRun: {
          [answeredCutRun]: [
            userItem("julio-answered", 1_000, "Did you get it?", {
              runId: answeredCutRun,
              ordinal: 1,
            }),
            {
              ...sendItem("sent-before-restart", 2_000, "Both items are moving."),
              runId: answeredCutRun,
              ordinal: 2,
            } as unknown as OrchestrationV2TurnItem,
          ],
          [answeredResumedRun]: [
            userItem(
              "message:restart-continuation:run-answered-cut",
              3_000,
              "Continue where you left off.",
              {
                runId: answeredResumedRun,
                ordinal: 1,
                createdBy: "agent",
                creationSource: "server",
              },
            ),
            userItem("worker-after-restart", 4_000, "Reader 13 finished.", {
              runId: answeredResumedRun,
              ordinal: 2,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: EnvironmentId.make("env:buypower"),
                threadId: ThreadId.make("mcp:launch:audit-lead"),
                title: "JWC facts audit",
              },
            }),
            assistantItem("private-worker-wrap", 5_000, "Logged reader 13 internally.", {
              runId: answeredResumedRun,
              ordinal: 3,
            }),
          ],
        },
      });
      yield* answeredWorld.reactor.onRunSettled({
        type: "thread.run_settled",
        threadId: botId,
        runId: answeredResumedRun,
      });
      assert.deepStrictEqual(answeredWorld.config().chatLine, {
        at: iso(2_000),
        text: "Both items are moving.",
      });

      // A human-origin background wake that restarts and is steered by a linked worker must not
      // treat the wake as an unanswered human turn, so the worker wrap-up stays private.
      const bgHumanRun = RunId.make("run-bg-human");
      const bgWakeRun = RunId.make("run-bg-wake");
      const bgResumedRun = RunId.make("run-bg-resumed");
      const bgWorld = world({
        runs: [
          { id: bgHumanRun, ordinal: 6, userMessageId: MessageId.make("julio-bg") },
          {
            id: bgWakeRun,
            ordinal: 7,
            backgroundContinuationOfRunId: bgHumanRun,
          },
          {
            id: bgResumedRun,
            ordinal: 8,
            restartContinuationOfRunId: bgWakeRun,
            userMessageId: MessageId.make("message:restart-continuation:run-bg-wake"),
          },
        ],
        initialChatLine: { at: iso(2_000), text: "Watching the deploy." },
        turnItemsByRun: {
          [bgHumanRun]: [
            userItem("julio-bg", 1_000, "Watch the deploy.", {
              runId: bgHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-bg-human", 2_000, "Watching the deploy.", {
              runId: bgHumanRun,
              ordinal: 2,
            }),
          ],
          [bgWakeRun]: [
            notificationItem("bg-wake-note", 3_000, "Background command finished", {
              runId: bgWakeRun,
              ordinal: 1,
            }),
          ],
          [bgResumedRun]: [
            userItem(
              "message:restart-continuation:run-bg-wake",
              4_000,
              "Continue where you left off.",
              {
                runId: bgResumedRun,
                ordinal: 1,
                createdBy: "agent",
                creationSource: "server",
              },
            ),
            userItem("worker-after-bg-restart", 5_000, "Audit chunk 2 finished.", {
              runId: bgResumedRun,
              ordinal: 2,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: EnvironmentId.make("env:buypower"),
                threadId: ThreadId.make("mcp:launch:audit-lead"),
                title: "JWC facts audit",
              },
            }),
            assistantItem("private-bg-worker-wrap", 6_000, "Logged audit chunk 2 internally.", {
              runId: bgResumedRun,
              ordinal: 3,
            }),
          ],
        },
      });
      yield* bgWorld.reactor.onRunSettled({
        type: "thread.run_settled",
        threadId: botId,
        runId: bgResumedRun,
      });
      assert.deepStrictEqual(bgWorld.config().chatLine, {
        at: iso(2_000),
        text: "Watching the deploy.",
      });

      // Backfill repairs a pre-fix chatLine polluted by a background wake or settled-turn restart notice.
      const repairHumanRun = RunId.make("run-repair-human");
      const repairBgRun = RunId.make("run-repair-bg");
      const repairSettledRestartRun = RunId.make("run-repair-settled-restart");
      const repairWorld = world({
        runs: [
          { id: repairHumanRun, ordinal: 1, userMessageId: MessageId.make("julio-install") },
          {
            id: repairBgRun,
            ordinal: 2,
            backgroundContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make("bg-wake-install"),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 3,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
          },
        ],
        initialChatLine: {
          at: iso(5_000),
          text: "I'd already told Julio it was installing, so I'm not sending a separate message.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("julio-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairBgRun]: [
            notificationItem("bg-install-done", 3_000, "Background command finished", {
              runId: repairBgRun,
              ordinal: 1,
            }),
            assistantItem("bg-private-note", 3_500, "Private check note about Julio.", {
              runId: repairBgRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              4_000,
              "T3 Code restarted and stopped background work",
              {
                runId: repairSettledRestartRun,
                ordinal: 1,
              },
            ),
            assistantItem(
              "restart-private-note",
              5_000,
              "I'd already told Julio it was installing, so I'm not sending a separate message.",
              {
                runId: repairSettledRestartRun,
                ordinal: 2,
              },
            ),
          ],
        },
      });
      yield* repairWorld.reactor.backfill();
      assert.deepStrictEqual(repairWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });

      // Backfill still repairs a polluted chatLine even after >10 silent routine runs push it past the latest-10 cap.
      const silentRoutineRuns = Array.from({ length: 12 }, (_, idx) => {
        const ordinal = idx + 4;
        const t = (ordinal + 10) * 10_000;
        return {
          id: RunId.make(`run-silent-routine-${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`routine-wake:silent:${ordinal}`),
          requestedAt: DateTime.makeUnsafe(t),
          startedAt: DateTime.makeUnsafe(t),
          completedAt: DateTime.makeUnsafe(t + 1_000),
        };
      });
      const deepRepairWorld = world({
        runs: [
          {
            id: repairHumanRun,
            ordinal: 1,
            userMessageId: MessageId.make("julio-install"),
            requestedAt: DateTime.makeUnsafe(1_000),
            startedAt: DateTime.makeUnsafe(1_000),
            completedAt: DateTime.makeUnsafe(2_000),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 2,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
            requestedAt: DateTime.makeUnsafe(4_000),
            startedAt: DateTime.makeUnsafe(4_000),
            completedAt: DateTime.makeUnsafe(5_000),
          },
          ...silentRoutineRuns,
        ],
        initialChatLine: {
          at: iso(5_000),
          text: "I'd already told Julio it was installing, so I'm not sending a separate message.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("julio-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              4_000,
              "T3 Code restarted and stopped background work",
              {
                runId: repairSettledRestartRun,
                ordinal: 1,
              },
            ),
            assistantItem(
              "restart-private-note",
              5_000,
              "I'd already told Julio it was installing, so I'm not sending a separate message.",
              {
                runId: repairSettledRestartRun,
                ordinal: 2,
              },
            ),
          ],
          ...Object.fromEntries(silentRoutineRuns.map((r) => [r.id, []])),
        },
      });
      yield* deepRepairWorld.reactor.backfill();
      assert.deepStrictEqual(deepRepairWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });

      // 10th-newest run took >5s to finish and leaked, while the 11th run holds the valid replacement.
      const nineSilentRuns = Array.from({ length: 9 }, (_, idx) => {
        const ordinal = idx + 3;
        const t = (ordinal + 10) * 10_000;
        return {
          id: RunId.make(`run-nine-silent-${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`routine-wake:nine:${ordinal}`),
          requestedAt: DateTime.makeUnsafe(t),
          startedAt: DateTime.makeUnsafe(t),
          completedAt: DateTime.makeUnsafe(t + 1_000),
        };
      });
      const boundaryLeakWorld = world({
        runs: [
          {
            id: repairHumanRun,
            ordinal: 1,
            userMessageId: MessageId.make("julio-install"),
            requestedAt: DateTime.makeUnsafe(1_000),
            startedAt: DateTime.makeUnsafe(1_000),
            completedAt: DateTime.makeUnsafe(2_000),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 2,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
            requestedAt: DateTime.makeUnsafe(3_000),
            startedAt: DateTime.makeUnsafe(3_000),
            completedAt: DateTime.makeUnsafe(20_000),
          },
          ...nineSilentRuns,
        ],
        initialChatLine: {
          at: iso(20_000),
          text: "Slow settled-restart private note.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("julio-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              3_000,
              "T3 Code restarted and stopped background work",
              { runId: repairSettledRestartRun, ordinal: 1 },
            ),
            assistantItem("slow-private-note", 20_000, "Slow settled-restart private note.", {
              runId: repairSettledRestartRun,
              ordinal: 2,
            }),
          ],
          ...Object.fromEntries(nineSilentRuns.map((r) => [r.id, []])),
        },
      });
      yield* boundaryLeakWorld.reactor.backfill();
      assert.deepStrictEqual(boundaryLeakWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });

      // A mid-turn restart of a settled-restart wake inherits no human ownership and is also repaired.
      const chainedRestartRun = RunId.make("run-repair-chained-restart");
      const chainedRestartWorld = world({
        runs: [
          {
            id: repairHumanRun,
            ordinal: 1,
            userMessageId: MessageId.make("julio-install"),
            requestedAt: DateTime.makeUnsafe(1_000),
            startedAt: DateTime.makeUnsafe(1_000),
            completedAt: DateTime.makeUnsafe(2_000),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 2,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
            requestedAt: DateTime.makeUnsafe(4_000),
            startedAt: DateTime.makeUnsafe(4_000),
            completedAt: DateTime.makeUnsafe(5_000),
          },
          {
            id: chainedRestartRun,
            ordinal: 3,
            restartContinuationOfRunId: repairSettledRestartRun,
            userMessageId: MessageId.make(
              `message:restart-continuation:${repairSettledRestartRun}`,
            ),
            requestedAt: DateTime.makeUnsafe(6_000),
            startedAt: DateTime.makeUnsafe(6_000),
            completedAt: DateTime.makeUnsafe(7_000),
          },
        ],
        initialChatLine: {
          at: iso(7_000),
          text: "Finished the restarted private wake.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("julio-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              4_000,
              "T3 Code restarted and stopped background work",
              { runId: repairSettledRestartRun, ordinal: 1 },
            ),
          ],
          [chainedRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairSettledRestartRun)}`,
              6_000,
              "T3 Code restarted mid-turn and resumed",
              { runId: chainedRestartRun, ordinal: 1 },
            ),
            assistantItem("chained-private-note", 7_000, "Finished the restarted private wake.", {
              runId: chainedRestartRun,
              ordinal: 2,
            }),
          ],
        },
      });
      yield* chainedRestartWorld.reactor.backfill();
      assert.deepStrictEqual(chainedRestartWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });
    }),
);
