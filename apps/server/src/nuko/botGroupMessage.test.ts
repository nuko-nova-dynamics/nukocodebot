import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type NukoBotGroupMeta, nukoBotGroupMemberKey } from "@t3tools/contracts/nuko/botGroupChat";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { nukoSendGroupMessage } from "./botGroupMessage.ts";

const home = EnvironmentId.make("env-home");
const mac = EnvironmentId.make("env-mac");
const nicoId = ThreadId.make("bot-nico");
const churchId = ThreadId.make("bot-acme");
const acmeWebId = ThreadId.make("bot-acme-web");
const projectId = ProjectId.make("project-1");

const makeBotShell = (id: ThreadId, title: string, activeRunId: RunId | null = null) => ({
  id,
  projectId,
  title,
  deletedAt: null,
  activeRunId,
  createdBy: "user" as const,
  creationSource: "web" as const,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  linkOrigin: undefined,
  botConfig: { enabled: true as const, muteChildren: false, greets: true },
  groupedUnderThreadId: undefined,
  lineage: { parentThreadId: null },
});

interface HarnessOptions {
  readonly callerId: ThreadId;
  readonly callerRunId?: RunId | null;
  readonly callerRuns?: ReadonlyArray<unknown>;
  readonly callerTurnItems?: ReadonlyArray<unknown>;
  readonly remoteBots?: ReadonlyArray<{
    readonly name: string;
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly machine: string;
  }>;
  readonly deletedLocalIds?: ReadonlySet<ThreadId>;
}

function makeHarness(options: HarnessOptions) {
  const localSends: Array<{
    readonly threadId: ThreadId;
    readonly message: string;
    readonly clientRequestId?: string;
    readonly nukoBotGroup?: NukoBotGroupMeta;
  }> = [];
  const dispatched: Array<unknown> = [];
  const remoteCalls: Array<{
    readonly tool: string;
    readonly environmentId: EnvironmentId;
    readonly params: unknown;
  }> = [];

  const shells = new Map<ThreadId, ReturnType<typeof makeBotShell>>([
    [
      nicoId,
      makeBotShell(
        nicoId,
        "Nico",
        options.callerId === nicoId ? (options.callerRunId ?? null) : null,
      ),
    ],
    [
      churchId,
      makeBotShell(
        churchId,
        "Acme",
        options.callerId === churchId ? (options.callerRunId ?? null) : null,
      ),
    ],
  ]);

  const scope = {
    environmentId: home,
    thread: {
      threadId: options.callerId,
      bot: true,
      subagent: false,
    },
    ...(options.callerRunId ? { nukoCallerRun: { id: options.callerRunId, ordinal: 1 } } : {}),
  } as unknown as McpInvocationContext.McpInvocationScope;

  const threadsLayer = Layer.succeed(Threads.ThreadManagementService, {
    getThreadShell: (id: ThreadId) =>
      Effect.succeed(options.deletedLocalIds?.has(id) ? null : (shells.get(id) ?? null)),
    getThreadRecords: (id: ThreadId) =>
      Effect.succeed({
        turnItems: id === options.callerId ? (options.callerTurnItems ?? []) : [],
        runs: id === options.callerId ? (options.callerRuns ?? []) : [],
        messages: [],
      }),
    dispatch: (command: unknown) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: 1 });
    },
  } as unknown as Threads.ThreadManagementService["Service"]);

  const botsLayer = Layer.succeed(BotService.BotService, {
    otherBots: (excludeId: ThreadId) =>
      Effect.succeed(
        [
          { threadId: nicoId, name: "Nico" },
          { threadId: churchId, name: "Acme" },
        ].filter((b) => b.threadId !== excludeId),
      ),
  } as unknown as BotService.BotService["Service"]);

  const mcpLayer = Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
    sendToThread: (
      _scope: unknown,
      input: {
        readonly threadId: ThreadId;
        readonly message: string;
        readonly clientRequestId?: string;
      },
      sendOpts?: { readonly nukoBotGroup?: NukoBotGroupMeta },
    ) => {
      localSends.push({
        threadId: input.threadId,
        message: input.message,
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        ...(sendOpts?.nukoBotGroup === undefined ? {} : { nukoBotGroup: sendOpts.nukoBotGroup }),
      });
      return Effect.succeed({
        threadId: input.threadId,
        link: `[Bot](t3-thread://${input.threadId})`,
        messageId: MessageId.make("m-1"),
        runId: RunId.make("r-1"),
        status: "running",
        delivery: "started",
      });
    },
  } as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"]);

  const forwardingLayer = Layer.succeed(PeerForwarding.PeerForwarding, {
    links: () =>
      Effect.succeed({
        links: options.remoteBots?.length ? [{ environmentId: mac, label: "Mac" }] : [],
      }),
    call: (
      _scope: unknown,
      tool: { readonly name: string },
      environmentId: EnvironmentId,
      params: unknown,
    ) => {
      if (tool.name === "t3_bot_list") {
        return Effect.succeed({ bots: options.remoteBots ?? [] });
      }
      remoteCalls.push({ tool: tool.name, environmentId, params });
      return Effect.succeed({ delivered: true });
    },
  } as unknown as PeerForwarding.PeerForwarding["Service"]);

  const layer = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    threadsLayer,
    botsLayer,
    mcpLayer,
    forwardingLayer,
  );

  return { layer, localSends, dispatched, remoteCalls };
}

describe("nukoSendGroupMessage", () => {
  it.effect(
    "wakes every local and linked member with server-authored nukoBotGroup metadata on a fresh post",
    () =>
      Effect.gen(function* () {
        const { layer, localSends, dispatched, remoteCalls } = makeHarness({
          callerId: nicoId,
          remoteBots: [
            { name: "Acme Web", threadId: acmeWebId, environmentId: mac, machine: "Mac" },
          ],
        });
        const result = yield* nukoSendGroupMessage({
          group: "Life chat",
          mode: "steer",
          members: [{ bot: "Acme" }, { bot: "Acme Web" }],
          message: "Sunday lunch at 1pm?",
          clientRequestId: "x".repeat(256),
        }).pipe(Effect.provide(layer));

        assert.strictEqual(result.groupId, "life-chat");
        assert.strictEqual(result.hop, 0);
        assert.strictEqual(result.capReached, false);
        assert.deepStrictEqual(
          result.delivered.map((d) => [d.bot, d.delivery]),
          [
            ["Acme", "woken"],
            ["Acme Web", "woken"],
          ],
        );
        assert.isTrue(result.delivered.every(({ happened }) => happened));
        assert.strictEqual(localSends.length, 1);
        assert.strictEqual(localSends[0]?.threadId, churchId);
        assert.strictEqual(localSends[0]?.message, "Sunday lunch at 1pm?");
        assert.strictEqual(localSends[0]?.nukoBotGroup?.groupId, "life-chat");
        assert.strictEqual(localSends[0]?.nukoBotGroup?.hop, 0);
        // Long 256-char clientRequestId hashes cleanly to a fixed-length key without truncating recipient.
        assert.isTrue((localSends[0]?.clientRequestId?.length ?? 0) < 48);

        const remoteDeliver = remoteCalls.find((c) => c.tool === "t3_peer_group_deliver");
        assert.strictEqual(remoteDeliver?.environmentId, mac);
        assert.strictEqual(
          (remoteDeliver?.params as { delivery?: string } | undefined)?.delivery,
          "wake",
        );
        assert.strictEqual(
          (remoteDeliver?.params as { threadId?: ThreadId } | undefined)?.threadId,
          acmeWebId,
        );
        assert.deepStrictEqual(dispatched, []);
      }),
  );

  it.effect(
    "prevents reply loops across steers by merging hop and recent speakers across the active run",
    () =>
      Effect.gen(function* () {
        const runId = RunId.make("run-group-reply");
        const nicoMember = { threadId: nicoId, environmentId: home, name: "Nico" };
        const churchMember = { threadId: churchId, environmentId: home, name: "Acme" };
        const acmeWebMember = { threadId: acmeWebId, environmentId: mac, name: "Acme Web" };
        const members = [nicoMember, churchMember, acmeWebMember];
        const now = DateTime.makeUnsafe(Date.parse("2026-12-08T18:00:00.000Z"));

        // First group post (Nico, hop 1) + a steered second group post (Acme Web, hop 0) in the same run.
        const callerTurnItems = [
          {
            id: TurnItemId.make("ti-1"),
            threadId: churchId,
            runId,
            type: "user_message",
            messageId: MessageId.make("m-in-1"),
            text: "Sunday lunch at 1pm?",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: nicoId,
            nukoBotGroup: {
              groupId: "life-chat",
              groupName: "Life chat",
              hop: 1,
              recentSpeakers: [nukoBotGroupMemberKey(nicoId, home)],
              sender: nicoMember,
              members,
            } satisfies NukoBotGroupMeta,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
          {
            id: TurnItemId.make("ti-2"),
            threadId: churchId,
            runId,
            type: "user_message",
            messageId: MessageId.make("m-in-2"),
            text: "Patio looks open!",
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: { environmentId: mac, threadId: acmeWebId, title: "Acme Web" },
            nukoBotGroup: {
              groupId: "life-chat",
              groupName: "Life chat",
              hop: 0,
              recentSpeakers: [nukoBotGroupMemberKey(acmeWebId, mac)],
              sender: acmeWebMember,
              members,
            } satisfies NukoBotGroupMeta,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        ];

        const { layer, localSends, dispatched, remoteCalls } = makeHarness({
          callerId: churchId,
          callerRunId: runId,
          callerTurnItems,
        });

        const result = yield* nukoSendGroupMessage({
          group: "Life chat",
          mode: "steer",
          message: "1pm works great!",
        }).pipe(Effect.provide(layer));

        // Max hop preserved (1 + 1 = 2) and BOTH Nico and Acme Web are record-only (neither re-woken!).
        assert.strictEqual(result.hop, 2);
        assert.deepStrictEqual(
          result.delivered.map((d) => [d.bot, d.delivery]),
          [
            ["Nico", "recorded"],
            ["Acme Web", "recorded"],
          ],
        );
        assert.strictEqual(localSends.length, 0);
        assert.strictEqual(dispatched.length, 1);
        assert.strictEqual((dispatched[0] as { type?: string }).type, "nuko.bot-group.record");
        assert.strictEqual(
          (
            remoteCalls.find((c) => c.tool === "t3_peer_group_deliver")?.params as
              | { delivery?: string }
              | undefined
          )?.delivery,
          "record",
        );
      }),
  );

  it.effect("reports a delivery failure when a passive-record target Bot was deleted", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run-deleted-target");
      const nicoMember = { threadId: nicoId, environmentId: home, name: "Nico" };
      const churchMember = { threadId: churchId, environmentId: home, name: "Acme" };
      const now = DateTime.makeUnsafe(Date.parse("2026-12-08T18:00:00.000Z"));
      const { layer, dispatched } = makeHarness({
        callerId: churchId,
        callerRunId: runId,
        deletedLocalIds: new Set([nicoId]),
        callerTurnItems: [
          {
            id: TurnItemId.make("ti-del"),
            threadId: churchId,
            runId,
            type: "user_message",
            messageId: MessageId.make("m-del"),
            text: "Hello!",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: nicoId,
            nukoBotGroup: {
              groupId: "life-chat",
              groupName: "Life chat",
              hop: 0,
              recentSpeakers: [nukoBotGroupMemberKey(nicoId, home)],
              sender: nicoMember,
              members: [nicoMember, churchMember],
            } satisfies NukoBotGroupMeta,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        ],
      });

      const result = yield* nukoSendGroupMessage({
        group: "Life chat",
        mode: "steer",
        message: "Replying back!",
      }).pipe(Effect.provide(layer));

      assert.deepStrictEqual(result.delivered, []);
      assert.strictEqual(result.failed?.length, 1);
      assert.strictEqual(result.failed?.[0]?.bot, "Nico");
      assert.strictEqual(result.nukoChat, undefined);
      assert.deepStrictEqual(dispatched, []);
    }),
  );

  it.effect("re-wakes the last speaker when explicitly addressed with @Name", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run-mention");
      const nicoMember = { threadId: nicoId, environmentId: home, name: "Nico" };
      const churchMember = { threadId: churchId, environmentId: home, name: "Acme" };
      const now = DateTime.makeUnsafe(Date.parse("2026-12-08T18:00:00.000Z"));
      const { layer, localSends, dispatched } = makeHarness({
        callerId: churchId,
        callerRunId: runId,
        callerTurnItems: [
          {
            id: TurnItemId.make("ti-mention"),
            threadId: churchId,
            runId,
            type: "user_message",
            messageId: MessageId.make("m-mention"),
            text: "Sunday lunch at 1pm?",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: nicoId,
            nukoBotGroup: {
              groupId: "life-chat",
              groupName: "Life chat",
              hop: 0,
              recentSpeakers: [nukoBotGroupMemberKey(nicoId, home)],
              sender: nicoMember,
              members: [nicoMember, churchMember],
            } satisfies NukoBotGroupMeta,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        ],
      });

      const result = yield* nukoSendGroupMessage({
        group: "Life chat",
        mode: "steer",
        message: "@Nico can you confirm the restaurant?",
      }).pipe(Effect.provide(layer));

      assert.deepStrictEqual(
        result.delivered.map((d) => [d.bot, d.delivery]),
        [["Nico", "woken"]],
      );
      assert.strictEqual(localSends.length, 1);
      assert.strictEqual(localSends[0]?.threadId, nicoId);
      assert.deepStrictEqual(dispatched, []);
    }),
  );

  it.effect(
    "preserves loop guards across continuation runs and inherits newer passive roster additions",
    () =>
      Effect.gen(function* () {
        const originalRunId = RunId.make("run-orig");
        const resumedRunId = RunId.make("run-resumed");
        const nicoMember = { threadId: nicoId, environmentId: home, name: "Nico" };
        const churchMember = { threadId: churchId, environmentId: home, name: "Acme" };
        const acmeWebMember = { threadId: acmeWebId, environmentId: mac, name: "Acme Web" };
        const now = DateTime.makeUnsafe(Date.parse("2026-12-08T18:00:00.000Z"));

        const { layer, localSends, dispatched, remoteCalls } = makeHarness({
          callerId: churchId,
          callerRunId: resumedRunId,
          callerRuns: [
            { id: originalRunId },
            { id: resumedRunId, restartContinuationOfRunId: originalRunId },
          ],
          callerTurnItems: [
            {
              id: TurnItemId.make("ti-orig"),
              threadId: churchId,
              runId: originalRunId,
              type: "user_message",
              messageId: MessageId.make("m-orig"),
              text: "Sunday lunch at 1pm?",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: nicoId,
              nukoBotGroup: {
                groupId: "life-chat",
                groupName: "Life chat",
                hop: 1,
                recentSpeakers: [nukoBotGroupMemberKey(nicoId, home)],
                sender: nicoMember,
                members: [nicoMember, churchMember],
              } satisfies NukoBotGroupMeta,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            // Later passive record expanded the roster to include Acme Web.
            {
              id: TurnItemId.make("ti-passive-roster"),
              threadId: churchId,
              runId: null,
              type: "notification",
              source: {
                kind: "nuko_bot_group",
                groupId: "life-chat",
                groupName: "Life chat",
                sender: nicoMember,
                members: [nicoMember, churchMember, acmeWebMember],
              },
              outcome: "completed",
              summary: "Added Acme Web.",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          ],
        });

        const result = yield* nukoSendGroupMessage({
          group: "Life chat",
          mode: "steer",
          message: "Sounds good!",
        }).pipe(Effect.provide(layer));

        // Continuation run kept hop=1 -> 2 and kept Nico passive, while waking newly added Acme Web.
        assert.strictEqual(result.hop, 2);
        assert.deepStrictEqual(
          result.delivered.map((d) => [d.bot, d.delivery]),
          [
            ["Acme Web", "woken"],
            ["Nico", "recorded"],
          ],
        );
        assert.strictEqual(localSends.length, 0);
        assert.strictEqual(dispatched.length, 1);
        assert.strictEqual(
          (
            remoteCalls.find((c) => c.tool === "t3_peer_group_deliver")?.params as
              | { delivery?: string }
              | undefined
          )?.delivery,
          "wake",
        );
      }),
  );
});
