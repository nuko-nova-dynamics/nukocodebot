import { assert, it } from "@effect/vitest";
import {
  type MilestoneEvent,
  MilestoneId,
  ProjectId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoReplyToSenders } from "./replyToSender.ts";

const chief = ThreadId.make("bot-nico");
const report = ThreadId.make("bot-ahf");
const worker = ThreadId.make("thread-worker");
const runId = RunId.make("run-ahf-1");

const shell = (id: ThreadId, title: string, bot = true) => ({
  id,
  title,
  projectId: ProjectId.make(`project:${id}`),
  lineage: { parentThreadId: null },
  botConfig: bot ? ({ enabled: true, muteChildren: false } as ThreadBotConfig) : null,
  archivedAt: null,
  deletedAt: null,
});

const settled = (outcome: "completed" | "failed" = "completed"): MilestoneEvent =>
  ({
    id: MilestoneId.make(`thread.run_settled:${runId}`),
    type: "thread.run_settled",
    threadId: report,
    runId,
    outcome,
    occurredAt: "2026-12-03T19:00:00.000Z",
  }) as MilestoneEvent;

/** A world where `report`'s run held these messages and tool calls; records what was sent. */
const world = (input: {
  readonly messages: ReadonlyArray<Record<string, unknown>>;
  readonly toolCalls?: ReadonlyArray<{ readonly toolName: string; readonly input: unknown }>;
}) => {
  const shells = new Map([
    [chief, shell(chief, "Nico")],
    [report, shell(report, "SH AHF")],
    [worker, shell(worker, "A worker", false)],
  ]);
  const sent: Array<
    Parameters<ThreadManagementService.ThreadManagementServiceShape["sendToThread"]>[0]
  > = [];
  const threads = {
    getThreadShell: (threadId: ThreadId) => Effect.succeed((shells.get(threadId) ?? null) as never),
    getThreadRecords: () =>
      Effect.succeed({
        messages: input.messages,
        turnItems: (input.toolCalls ?? []).map((call) => ({ type: "dynamic_tool", ...call })),
      } as never),
    sendToThread: (send: (typeof sent)[number]) =>
      Effect.sync(() => {
        sent.push(send);
        return {} as never;
      }),
  } as unknown as Parameters<typeof nukoReplyToSenders>[0];
  return { threads, sent };
};

const fromBot = (sender: ThreadId, creationSource = "mcp") => ({
  role: "user",
  text: "Take over the AHF mail watch.",
  createdBy: "agent",
  creationSource,
  senderThreadId: sender,
});
const answer = (text: string) => ({ role: "assistant", text, createdBy: "agent" });

describe("nukoReplyToSenders", () => {
  it.effect("sends a Bot's answer back to the Bot whose message started its turn", () => {
    const { threads, sent } = world({
      messages: [
        fromBot(chief),
        answer("Looking."),
        answer("The watch was refused: remove yours."),
      ],
    });
    return Effect.gen(function* () {
      yield* nukoReplyToSenders(threads, settled());
      assert.strictEqual(sent.length, 1);
      const [send] = sent;
      assert.strictEqual(send?.threadId, chief);
      assert.strictEqual(send?.senderThreadId, report);
      assert.strictEqual(send?.createdBy, "agent");
      assert.strictEqual(send?.creationSource, "server");
      assert.strictEqual(
        send?.text,
        "SH AHF's answer to your message:\n\nThe watch was refused: remove yours.",
      );
      // A repeated settle sends under the same id, which the orchestrator replays.
      yield* nukoReplyToSenders(threads, settled());
      assert.strictEqual(sent[1]?.commandId, send?.commandId);
    });
  });

  it.effect("sends nothing back for an answer to a delivered reply, so two Bots never loop", () => {
    const { threads, sent } = world({
      messages: [fromBot(chief, "server"), answer("Thanks, removing mine now.")],
    });
    return nukoReplyToSenders(threads, settled()).pipe(
      Effect.tap(() => Effect.sync(() => assert.deepStrictEqual(sent, []))),
    );
  });

  it.effect("skips a Bot it already wrote to, a worker sender, and a turn that failed", () => {
    const wrote = world({
      messages: [fromBot(chief), answer("Done.")],
      toolCalls: [{ toolName: "t3_thread_send", input: { threadId: chief, message: "Done." } }],
    });
    const fromWorker = world({ messages: [fromBot(worker), answer("Done.")] });
    const failed = world({ messages: [fromBot(chief), answer("Partway.")] });
    return Effect.gen(function* () {
      yield* nukoReplyToSenders(wrote.threads, settled());
      yield* nukoReplyToSenders(fromWorker.threads, settled());
      yield* nukoReplyToSenders(failed.threads, settled("failed"));
      assert.deepStrictEqual([...wrote.sent, ...fromWorker.sent, ...failed.sent], []);
    });
  });
});
