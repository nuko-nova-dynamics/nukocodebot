import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeNukoBotProgress } from "./botProgress.ts";

const botId = ThreadId.make("bot-ada");
const workerId = ThreadId.make("worker-1");
const runId = RunId.make("run-1");

let count = 0;
const assistantSays = (
  threadId: ThreadId,
  text: string,
  streaming = false,
  id?: MessageId,
): OrchestrationV2DomainEvent => {
  count += 1;
  return {
    type: "message.updated",
    threadId,
    payload: {
      id: id ?? MessageId.make(`message-${count}`),
      threadId,
      runId,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt: DateTime.makeUnsafe(count),
      updatedAt: DateTime.makeUnsafe(count),
    },
  } as unknown as OrchestrationV2DomainEvent;
};

const world = (
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
  extra?: {
    readonly turnItemsByRun?: Readonly<Record<string, ReadonlyArray<OrchestrationV2TurnItem>>>;
    readonly runs?: ReadonlyArray<{
      readonly id: RunId;
      readonly nukoVisibility?: OrchestrationV2Run["nukoVisibility"] | undefined;
      readonly nukoOwnerJoinedItemId?: string | undefined;
    }>;
  },
) => {
  const dispatched: Array<{ readonly nukoBotChain: unknown }> = [];
  let progress: { runId: RunId; text: string } | undefined;
  let currentTurnItems = turnItems;
  const progressOf = makeNukoBotProgress(
    {
      dispatch: (command: { nukoBotChain: { progress: typeof progress | null } }) =>
        Effect.sync(() => {
          dispatched.push(command);
          progress = command.nukoBotChain.progress ?? undefined;
        }),
    } as never,
    {
      findThread: (threadId: ThreadId) =>
        Effect.sync(() => ({
          botConfig:
            threadId === botId
              ? { enabled: true, muteChildren: false, ...(progress ? { progress } : {}) }
              : null,
          lineage: { parentThreadId: null },
        })),
      getThreadRecords: (
        _threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter?: { readonly runIds?: ReadonlyArray<RunId>; readonly turnItemRunId?: RunId },
      ) =>
        Effect.sync(() => {
          if (fields[0] === "runs") {
            return {
              runs: (extra?.runs ?? [{ id: runId, nukoVisibility: "owner" }]).filter(
                (run) => filter?.runIds === undefined || filter.runIds.includes(run.id),
              ),
            };
          }
          if (
            filter?.turnItemRunId !== undefined &&
            extra?.turnItemsByRun?.[filter.turnItemRunId] !== undefined
          ) {
            return { turnItems: extra.turnItemsByRun[filter.turnItemRunId]! };
          }
          return { turnItems: currentTurnItems };
        }),
    } as never,
  );
  return {
    dispatched,
    progress: progressOf,
    setTurnItems: (next: ReadonlyArray<OrchestrationV2TurnItem>) => {
      currentTurnItems = next;
    },
  };
};

it.effect(
  "puts a Bot's latest finished progress line on its config once, and clears it on settle",
  () =>
    Effect.gen(function* () {
      const { dispatched, progress } = world();
      yield* progress.onEvent(
        assistantSays(botId, "Reading the logs.\n\nChecking the **build**", true),
      );
      yield* progress.onEvent(assistantSays(workerId, "Running the tests."));
      yield* progress.onEvent(assistantSays(botId, "Reading the logs.\n\nChecking the **build**"));
      yield* progress.onEvent(assistantSays(botId, "Checking the build"));
      // A line that looks like a secret never reaches the config every client receives.
      yield* progress.onEvent(assistantSays(botId, "Using token ghp_abcdefghijklmnopqrstuvwx"));
      yield* progress.onEvent(assistantSays(botId, "FLUSHED"));
      yield* progress.onRunSettled({ type: "thread.run_settled", threadId: botId, runId });
      yield* progress.onRunSettled({ type: "thread.run_settled", threadId: botId, runId });
      assert.deepStrictEqual(
        dispatched.map((command) => command.nukoBotChain),
        [{ progress: { runId, text: "Checking the build" } }, { progress: null }],
      );
    }),
);

it.effect("says what a turn does only while Alex's chat shows it", () =>
  Effect.gen(function* () {
    const said = Effect.fnUntraced(function* (
      run: Pick<OrchestrationV2Run, "nukoVisibility" | "nukoOwnerJoinedItemId">,
    ) {
      const { dispatched, progress } = world([], { runs: [{ id: runId, ...run }] });
      yield* progress.onEvent(assistantSays(botId, "Checking staging."));
      return dispatched.length;
    });
    assert.strictEqual(yield* said({ nukoVisibility: "private" }), 0);
    assert.strictEqual(yield* said({}), 0);
    assert.strictEqual(yield* said({ nukoVisibility: "owner_final_only" }), 0);
    assert.strictEqual(yield* said({ nukoVisibility: "owner" }), 1);
    assert.strictEqual(
      yield* said({
        nukoVisibility: "owner_final_only",
        nukoOwnerJoinedItemId: TurnItemId.make("item-alex"),
      }),
      1,
    );
  }),
);

it.effect(
  "records short tool status phrases on running tool turn items without leaking bodies",
  () =>
    Effect.gen(function* () {
      const { dispatched, progress } = world();
      const toolEvent = (
        id: string,
        status: "running" | "completed",
        toolName: string,
        input: unknown,
      ): OrchestrationV2DomainEvent =>
        ({
          type: "turn-item.updated",
          threadId: botId,
          payload: {
            id: TurnItemId.make(id),
            type: "dynamic_tool",
            threadId: botId,
            runId,
            ordinal: 2,
            status,
            title: null,
            toolName,
            input,
            updatedAt: DateTime.makeUnsafe(++count),
          },
        }) as unknown as OrchestrationV2DomainEvent;

      yield* progress.onEvent(
        toolEvent("item-1", "running", "mcp__t3-code__pull_request_read", { number: 512 }),
      );
      yield* progress.onEvent(
        toolEvent("item-1", "completed", "mcp__t3-code__pull_request_read", { number: 512 }),
      );
      yield* progress.onEvent(
        toolEvent("item-2", "running", "mcp__behest__postmaster", {
          args: ["behest", "draft", "create", "--text=Private mail body"],
        }),
      );
      yield* progress.onEvent(
        toolEvent("item-3", "running", "mcp__t3-code__t3_bot_message", {
          bot: "Scout",
          message: "secret",
        }),
      );

      assert.deepStrictEqual(
        dispatched.map((item) => item.nukoBotChain),
        [
          { progress: { runId, text: "Reading PR #512" } },
          { progress: { runId, text: "Drafting a reply" } },
          { progress: { runId, text: "Messaging Scout" } },
        ],
      );
    }),
);
