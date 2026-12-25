import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  botId,
  workerId,
  runId,
  firstRunId,
  iso,
  userItem,
  assistantItem,
  notificationItem,
  sendItem,
  updated,
  settled,
  world,
} from "./botChatLine.testkit.ts";
import { nukoQuestionAnswerMessageId } from "./botChat/answerMessage.ts";
import { nukoQuestionAnswerText } from "./botChat/questions.ts";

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

it.effect("shows the final reply of a routine turn Alex steered, once it ends", () =>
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

const typedOnCard = "sunflower42";

const askedOnCard = [
  "What is the wifi password?",
  "Which password should I use for the router?",
  "Paste the API token here",
  "Which herbs should I plant?",
];

const typedAnswer = (question: string, at = 1_000) =>
  userItem(
    nukoQuestionAnswerMessageId("q", 0),
    at,
    nukoQuestionAnswerText(question, [], { text: typedOnCard }),
  );

it.effect("never shows what Alex typed on a card, whatever the card asked", () =>
  Effect.gen(function* () {
    for (const question of askedOnCard) {
      const { lines, reactor } = world();
      yield* reactor.onEvent(updated(typedAnswer(question)));
      assert.deepStrictEqual(lines, [{ at: iso(1_000), text: "Answered", byUser: true }]);
    }
    const { lines, reactor } = world();
    const reply = `> Send this?\n\n${typedOnCard}\n\n> Nuko: The card is still open.`;
    yield* reactor.onEvent(updated(userItem("nuko-draft-reply:q:1", 1_000, reply)));
    assert.deepStrictEqual(lines, [{ at: iso(1_000), text: "Answered", byUser: true }]);
  }),
);

it.effect("shows the options Alex picked on a card, never the words typed beside them", () =>
  Effect.gen(function* () {
    const options = [{ label: "Yes" }, { label: "No" }, { label: "Ask me" }];
    const base = { questionId: "q", question: "A. Red?", options, status: "answered" };
    for (const { answer, picked, text } of [
      { answer: { option: 0 }, picked: [0], text: "Yes" },
      { answer: { options: [0, 2], text: typedOnCard }, picked: [0, 2], text: "Yes, Ask me" },
      { answer: { text: "A" }, picked: undefined, text: "Answered" },
    ]) {
      const item = userItem(
        nukoQuestionAnswerMessageId("q", 0),
        1_000,
        nukoQuestionAnswerText(base.question, options, answer),
      );
      const card = { ...base, answer, ...(picked === undefined ? {} : { picked }) };
      const { config, reactor } = world({ cards: [card as never], turnItems: [item] });
      yield* reactor.onEvent(updated(item));
      const shown = { at: iso(1_000), text, byUser: true };
      assert.deepStrictEqual(config().chatLine, shown);
      yield* reactor.backfill();
      assert.deepStrictEqual(config().chatLine, shown);
    }
  }),
);

it.effect("clears a typed answer an older version stored, and keeps other stored lines", () =>
  Effect.gen(function* () {
    for (const question of askedOnCard) {
      const answer = typedAnswer(question);
      const { config, reactor } = world({
        turnItems: [answer],
        initialChatLine: { at: iso(1_000), text: `${question} ${typedOnCard}`, byUser: true },
      });
      yield* reactor.backfill();
      assert.deepStrictEqual(config().chatLine, { at: iso(1_000), text: "Answered", byUser: true });
    }
    const unreadable = { ...typedAnswer(askedOnCard[0]!), textOmitted: true } as never;
    const cleared = world({
      turnItems: [unreadable],
      initialChatLine: { at: iso(1_000), text: `${askedOnCard[0]} ${typedOnCard}`, byUser: true },
    });
    yield* cleared.reactor.backfill();
    assert.deepStrictEqual(cleared.config().chatLine, {
      at: iso(1_000),
      text: "Answered",
      byUser: true,
    });
    const quoted = `${askedOnCard[3]} ${typedOnCard}`;
    for (const kept of [
      { at: iso(2_000), text: "Water the ferns.", byUser: true as const },
      { at: iso(2_000), text: quoted, byUser: true as const },
      { at: iso(1_000), text: quoted },
    ]) {
      const { config, reactor } = world({
        turnItems: [typedAnswer(askedOnCard[3]!), userItem("m", 2_000, kept.text)],
        initialChatLine: kept,
      });
      yield* reactor.backfill();
      assert.deepStrictEqual(config().chatLine, kept);
    }
  }),
);

it.effect("keeps a typed answer off the line that startup puts in place of a polluted one", () =>
  Effect.gen(function* () {
    const cited =
      "[Assistant quote](t3-citation://v1/env/thread/msg?text=ok&start=0&end=2&prefix=&suffix=)";
    const { config, reactor } = world({
      turnItems: [userItem("cite", 1_000, cited), typedAnswer(askedOnCard[0]!, 2_000)],
      runs: [{ id: runId, ordinal: 1, startedAt: DateTime.makeUnsafe(1_000) }],
      initialChatLine: { at: iso(1_000), text: "Assistant quote", byUser: true },
    });
    yield* reactor.backfill();
    assert.deepStrictEqual(config().chatLine, { at: iso(2_000), text: "Answered", byUser: true });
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
    // Another Bot's message or automatic reply belongs in the Bot-to-Bot lane, not Alex's preview.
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

it.effect("shows a late reply in Alex's run after another Bot wrote in it", () =>
  Effect.gen(function* () {
    const { lines, reactor } = world({
      turnItems: [
        userItem("owner-1", 1_000, "How is staging?"),
        userItem("peer-steer", 3_000, "Send me the deploy logs.", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: workerId,
        }),
      ],
      replies: [
        { at: 2_000, text: "Staging is green." },
        { at: 4_000, text: "The deploy logs are out." },
      ],
    });
    yield* reactor.onRunSettled(settled);
    assert.deepStrictEqual(lines, [{ at: iso(4_000), text: "The deploy logs are out." }]);
  }),
);

it.effect("shows the last answer of Alex's run when Acme Web steers and finishes it", () =>
  Effect.gen(function* () {
    const acmeWebId = ThreadId.make("bot-acme-web");
    const { reactor, config } = world({
      turnItems: [
        notificationItem("wake", 1_000, "Command finished", { ordinal: 1 }),
        userItem("owner", 2_000, "did you get it?", { ordinal: 2 }),
        sendItem("sent-1", 3_000, "Both items are moving."),
        userItem("acme-web-1", 4_000, "For you, from my mail watch.", {
          ordinal: 4,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: acmeWebId,
        }),
        assistantItem("a-1", 5_000, "So far Q6-Q7...", { ordinal: 5 }),
        userItem("acme-web-2", 6_000, "Acme Web's answer to your message:\n\nAll good.", {
          ordinal: 6,
          createdBy: "agent",
          creationSource: "server",
          senderThreadId: acmeWebId,
        }),
        assistantItem(
          "a-2",
          7_000,
          "Nothing needs doing on my side either. Acme Web confirmed both items stay with me.",
          { ordinal: 7 },
        ),
      ],
    });
    yield* reactor.onRunSettled(settled);
    assert.deepStrictEqual(config().chatLine, {
      at: iso(7_000),
      text: "Nothing needs doing on my side either. Acme Web confirmed both items stay with me.",
    });
  }),
);

it.effect(
  "uses turn-item ordinal order over skewed timestamps and skips commentary and cancelled replies",
  () =>
    Effect.gen(function* () {
      const { reactor, config } = world({
        turnItems: [
          notificationItem("wake", 1_000, "Background wake", { ordinal: 1 }),
          assistantItem("private-pre-steer", 1_500, "Checking private wake logs.", { ordinal: 2 }),
          userItem("owner", 2_000, "how is prod?", { ordinal: 3 }),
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
          userItem("group-steer", 2_400, "Group ping", {
            ordinal: 7,
            createdBy: "agent",
            creationSource: "mcp",
            nukoBotGroup: { groupId: "life-chat", groupName: "Life chat", hop: 0 },
          }),
          assistantItem("group-reply", 2_450, "Prod stayed healthy all day.", {
            ordinal: 8,
            phase: "final_answer",
          }),
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(config().chatLine, {
        at: iso(2_450),
        text: "Prod stayed healthy all day.",
      });
    }),
);

it.effect(
  "shows Alex's citation comment in chatLine instead of 'Assistant quote' and still redacts secrets",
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
      const acmeWebId = ThreadId.make("bot-acme-web");
      const { lines, reactor } = world({
        turnItems: [
          userItem("peer-start", 1_000, "Check my mail watch.", {
            ordinal: 1,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: acmeWebId,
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
      const acmeWebId = ThreadId.make("bot-acme-web");
      const run978 = RunId.make("run-978");
      const run979 = RunId.make("run-979");
      const { config, reactor } = world({
        runs: [
          { id: run978, ordinal: 978 },
          { id: run979, ordinal: 979 },
        ],
        initialChatLine: {
          at: iso(7_000),
          text: "Nothing needs doing on my side either. Acme Web confirmed both items stay with me.",
        },
        turnItemsByRun: {
          [run978]: [
            sendItem("sent-1", 3_000, "Both items are moving."),
            userItem("acme-web-2", 6_000, "Acme Web's answer", {
              runId: run978,
              ordinal: 3,
              createdBy: "agent",
              creationSource: "server",
              senderThreadId: acmeWebId,
            }),
            assistantItem(
              "a-2",
              7_000,
              "Nothing needs doing on my side either. Acme Web confirmed both items stay with me.",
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
        runs: [
          { id: run978, ordinal: 1 },
          { id: runId, ordinal: 2 },
        ],
        initialChatLine: {
          at: iso(10_000),
          text: "Peer reply from a long turn.",
        },
        initialMessagedAt: iso(17_000),
        initialMessagePreview: "Peer reply from a long turn.",
        turnItemsByRun: {
          [run978]: [
            userItem("owner", 1_000, "status?", { runId: run978, ordinal: 1 }),
            assistantItem("human-1", 2_000, "All good on staging.", { runId: run978, ordinal: 2 }),
          ],
          [runId]: [
            userItem("peer-1", 9_000, "Ping from Acme Web", {
              ordinal: 3,
              createdBy: "agent",
              senderThreadId: acmeWebId,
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
              senderThreadId: acmeWebId,
            }),
            assistantItem("peer-old-reply", 2_000, "Action needed.", {
              runId: run978,
              ordinal: 2,
            }),
          ],
          [run979]: [
            userItem("owner-late", 80_000, "Update?", { runId: run979, ordinal: 1 }),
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
