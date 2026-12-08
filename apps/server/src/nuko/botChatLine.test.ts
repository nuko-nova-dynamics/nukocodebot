import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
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
    readonly replies?: ReadonlyArray<{ readonly at: number; readonly text: string }>;
    readonly activeRunId?: RunId | null;
  } = {},
) => {
  const lines: Array<unknown> = [];
  let config: Record<string, unknown> = { enabled: true, muteChildren: false };
  const reactor = makeNukoBotChatLine(
    {
      dispatch: (command: { nukoBotChain: NukoBotChainUpdate }) =>
        Effect.sync(() => {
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
        filter: { readonly runIds?: ReadonlyArray<RunId> },
      ) =>
        Effect.succeed(
          fields[0] === "runs"
            ? {
                runs: [{ id: firstRunId, ordinal: 1 }].filter((run) =>
                  filter.runIds?.includes(run.id),
                ),
              }
            : fields[0] === "turnItems"
              ? { turnItems: input.turnItems ?? [] }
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
