import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type NukoBotGroupMeta, nukoBotGroupMemberKey } from "@t3tools/contracts/nuko/botGroupChat";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as BotService from "../bots/BotService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { transportFailure } from "../peer/PeerMcpClient.ts";
import * as BotChatCas from "./botChatCas.ts";
import { commitGroupCasFromLinkedPeer, nukoSendGroupMessage } from "./botGroupMessage.ts";
import { nukoSendToBot } from "./botMessage.ts";

const home = EnvironmentId.make("env-home");
const mac = EnvironmentId.make("env-mac");
const projectId = ProjectId.make("proj-cas");
const nicoId = ThreadId.make("bot-nico");
const churchId = ThreadId.make("bot-acme");
const acmeWebId = ThreadId.make("bot-acme-web");
const helperId = ThreadId.make("bot-helper");

const makeBotShell = (id: ThreadId, title: string, activeRunId: RunId | null = null) => ({
  ...liveThreadShell(id),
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

const localScopeFor = (
  environmentId: EnvironmentId,
  callerId: ThreadId,
  callerRunId?: RunId | null,
): McpInvocationContext.McpInvocationScope =>
  ({
    environmentId,
    requestNamespace: "test",
    thread: {
      threadId: callerId,
      bot: true,
      subagent: false,
      providerSessionId: `session-${callerId}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    ...(callerRunId === undefined
      ? {}
      : { nukoCallerRun: callerRunId === null ? null : { id: callerRunId, enteredAt: 1 } }),
  }) as unknown as McpInvocationContext.McpInvocationScope;

const linkedBotScope = (
  targetEnv: EnvironmentId,
  senderEnv: EnvironmentId,
  senderId: ThreadId,
  senderName: string,
): McpInvocationContext.McpInvocationScope =>
  ({
    environmentId: targetEnv,
    requestNamespace: "peer",
    thread: undefined,
    client: {
      sessionId: "peer-session",
      label: "linked-peer",
      access: "full-access",
      linked: true,
      senderThread: {
        environmentId: senderEnv,
        threadId: senderId,
        title: senderName,
        nukoBot: {},
      },
    },
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  }) as unknown as McpInvocationContext.McpInvocationScope;

describe("Bot chat compare-and-swap (B2)", () => {
  it.effect(
    "serializes a cross-machine group chat race on the single authority without deadlock and redacts secrets in conflicts",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe(Date.parse("2026-12-09T19:00:00.000Z"));
        const churchRunId = RunId.make("run-acme-wake");
        const acmeWebRunId = RunId.make("run-acme-web-wake");
        const turnItemsByThread = new Map<ThreadId, Array<unknown>>();
        const localDeliveries: Array<{
          readonly env: EnvironmentId;
          readonly threadId: ThreadId;
          readonly message: string;
          readonly nukoBotGroup?: NukoBotGroupMeta;
        }> = [];
        const peerDeliveries: Array<{
          readonly toEnv: EnvironmentId;
          readonly params: unknown;
        }> = [];
        let sendCounter = 0;

        const homeCas = yield* BotChatCas.BotChatCasService;

        const shells = new Map<ThreadId, ReturnType<typeof makeBotShell>>([
          [nicoId, makeBotShell(nicoId, "Nico", null)],
          [churchId, makeBotShell(churchId, "Acme", churchRunId)],
          [acmeWebId, makeBotShell(acmeWebId, "Acme Web", acmeWebRunId)],
        ]);

        const makeEnvLayer = (env: EnvironmentId) =>
          Layer.mergeAll(
            Layer.succeed(
              BotChatCas.BotChatCasService,
              env === home ? homeCas : BotChatCas.makeMemory(),
            ),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getDescriptor: Effect.succeed({
                environmentId: env,
                label: env === home ? "laptop" : "mac",
              }),
            } as never),
            Layer.succeed(BotService.BotService, {
              otherBots: (excludeId: ThreadId) =>
                Effect.succeed(
                  (env === home
                    ? [
                        { threadId: nicoId, name: "Nico" },
                        { threadId: churchId, name: "Acme" },
                      ]
                    : [{ threadId: acmeWebId, name: "Acme Web" }]
                  ).filter((b) => b.threadId !== excludeId),
                ),
            } as never),
            Layer.succeed(Threads.ThreadManagementService, {
              getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
              getThreadRecords: (id: ThreadId) =>
                Effect.succeed({
                  turnItems: turnItemsByThread.get(id) ?? [],
                  runs:
                    id === churchId
                      ? [{ id: churchRunId }]
                      : id === acmeWebId
                        ? [{ id: acmeWebRunId }]
                        : [],
                  messages: [],
                }),
              dispatch: () => Effect.succeed({ sequence: 1 }),
            } as never),
            Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
              sendToThread: (
                _scope: unknown,
                input: { readonly threadId: ThreadId; readonly message: string },
                sendOpts?: { readonly nukoBotGroup?: NukoBotGroupMeta },
              ) =>
                Effect.sync(() => {
                  sendCounter += 1;
                  localDeliveries.push({
                    env,
                    threadId: input.threadId,
                    message: input.message,
                    ...(sendOpts?.nukoBotGroup === undefined
                      ? {}
                      : { nukoBotGroup: sendOpts.nukoBotGroup }),
                  });
                  return {
                    threadId: input.threadId,
                    link: `[Bot](t3-thread://${input.threadId})`,
                    messageId: MessageId.make(`msg-${sendCounter}`),
                    runId: RunId.make(`run-${sendCounter}`),
                    status: "running",
                    delivery: "started",
                  };
                }),
            } as never),
            Layer.succeed(PeerForwarding.PeerForwarding, {
              links: () =>
                Effect.succeed({
                  links: [
                    env === home
                      ? { environmentId: mac, label: "Mac" }
                      : { environmentId: home, label: "Home-Server" },
                  ],
                }),
              call: (
                callerScope: McpInvocationContext.McpInvocationScope,
                tool: { readonly name: string },
                targetEnv: EnvironmentId,
                params: unknown,
              ) => {
                if (tool.name === "t3_bot_list") {
                  return Effect.succeed({
                    bots:
                      targetEnv === mac
                        ? [
                            {
                              name: "Acme Web",
                              threadId: acmeWebId,
                              environmentId: mac,
                              machine: "Mac",
                            },
                          ]
                        : [
                            {
                              name: "Nico",
                              threadId: nicoId,
                              environmentId: home,
                              machine: "Home-Server",
                            },
                            {
                              name: "Acme",
                              threadId: churchId,
                              environmentId: home,
                              machine: "Home-Server",
                            },
                          ],
                  });
                }
                if (tool.name === "t3_peer_group_cas_commit") {
                  const senderId = callerScope.thread!.threadId;
                  const senderName = shells.get(senderId)?.title ?? "Bot";
                  return commitGroupCasFromLinkedPeer(params as never).pipe(
                    Effect.provideService(
                      McpInvocationContext.McpInvocationContext,
                      linkedBotScope(targetEnv, env, senderId, senderName),
                    ),
                    Effect.provideService(BotChatCas.BotChatCasService, homeCas),
                  );
                }
                peerDeliveries.push({ toEnv: targetEnv, params });
                return Effect.succeed({ delivered: true });
              },
            } as never),
          );

        const homeLayer = makeEnvLayer(home);
        const macLayer = makeEnvLayer(mac);

        // 1. Nico on env-home starts "Ops chat" with local Acme and remote Acme on env-mac.
        const opener = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops chat",
          members: [{ bot: "Acme" }, { bot: "Acme Web" }],
          message: "Who can check the webhook deploy?",
        }).pipe(
          Effect.provide(homeLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, nicoId),
          ),
        );

        const openerMeta = localDeliveries[0]!.nukoBotGroup!;
        assert.strictEqual(openerMeta.messageId, opener.messageId);
        assert.isString(openerMeta.conversationId);
        assert.strictEqual(openerMeta.authorityEnvironmentId, home);

        for (const [botId, runId] of [
          [churchId, churchRunId],
          [acmeWebId, acmeWebRunId],
        ] as const) {
          turnItemsByThread.set(botId, [
            {
              id: TurnItemId.make(`ti-open-${botId}`),
              threadId: botId,
              runId,
              type: "user_message",
              messageId: MessageId.make(`m-open-${botId}`),
              text: "Who can check the webhook deploy?",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: nicoId,
              nukoBotGroup: openerMeta,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          ]);
        }
        localDeliveries.length = 0;
        peerDeliveries.length = 0;

        // 2. Local Acme (env-home) and remote Acme (env-mac) race to claim the same opener.
        // Include a webhook URL token + API key in Acme's reply to prove conflict redaction (S5).
        const churchText =
          "Checking hook https://example.com/v1/hooks/0123456789abcdef/task-1/secretTok123 with sk-ant-api03-1234567890abcdef1234567890abcdef";
        const acmeWebText = "Acme is checking too.";

        const [churchExit, acmeWebExit] = yield* Effect.all(
          [
            nukoSendGroupMessage({
              mode: "steer",
              group: "Ops chat",
              message: churchText,
              ifLatestMessageId: opener.messageId,
            }).pipe(
              Effect.provide(homeLayer),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                localScopeFor(home, churchId, churchRunId),
              ),
              Effect.exit,
            ),
            nukoSendGroupMessage({
              mode: "steer",
              group: "Ops chat",
              message: acmeWebText,
              ifLatestMessageId: opener.messageId,
            }).pipe(
              Effect.provide(macLayer),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                localScopeFor(mac, acmeWebId, acmeWebRunId),
              ),
              Effect.exit,
            ),
          ],
          { concurrency: "unbounded" },
        );

        // Exactly one succeeds and one fails with newer_message; no deadlock and no double delivery.
        const successes = [churchExit, acmeWebExit].filter(Exit.isSuccess);
        const failures = [churchExit, acmeWebExit].filter(Exit.isFailure);
        assert.strictEqual(successes.length, 1);
        assert.strictEqual(failures.length, 1);

        const winner = successes[0]!.value;
        const conflict = Cause.squash(failures[0]!.cause) as {
          readonly code?: string;
          readonly message?: string;
        };
        assert.strictEqual(conflict.code, "newer_message");
        assert.include(conflict.message ?? "", winner.messageId);
        // Never leak raw webhook URL tokens or API keys in conflict snippets.
        assert.notInclude(conflict.message ?? "", "secretTok123");
        assert.notInclude(conflict.message ?? "", "sk-ant-api03-1234567890abcdef1234567890abcdef");
        if (Exit.isSuccess(churchExit)) {
          assert.include(conflict.message ?? "", "[withheld]");
        }

        // Only the winner's message was delivered.
        const deliveredTexts = [
          ...localDeliveries.map((d) => d.message),
          ...peerDeliveries.map((d) => (d.params as { text?: string }).text),
        ];
        assert.isAbove(deliveredTexts.length, 0);
        const winnerText = Exit.isSuccess(churchExit) ? churchText : acmeWebText;
        for (const text of deliveredTexts) {
          assert.strictEqual(text, winnerText);
        }

        // 3. After seeing the winner's reply, the loser can intentionally reply with the new ifLatestMessageId.
        const loserReply = Exit.isFailure(acmeWebExit)
          ? nukoSendGroupMessage({
              mode: "steer",
              group: "Ops chat",
              message: "Got it, standing by.",
              ifLatestMessageId: winner.messageId,
            }).pipe(
              Effect.provide(macLayer),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                localScopeFor(mac, acmeWebId, acmeWebRunId),
              ),
            )
          : nukoSendGroupMessage({
              mode: "steer",
              group: "Ops chat",
              message: "Got it, standing by.",
              ifLatestMessageId: winner.messageId,
            }).pipe(
              Effect.provide(homeLayer),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                localScopeFor(home, churchId, churchRunId),
              ),
            );
        const followUp = yield* loserReply;
        assert.notStrictEqual(followUp.messageId, winner.messageId);

        // 4. S1: Pre-B2 legacy wakes (no messageId, conversationId, or authorityEnvironmentId)
        // derive one shared authority so two Bots on linked machines both post without deadlock.
        const legacyMeta: NukoBotGroupMeta = {
          groupId: "legacy-ops",
          groupName: "Legacy Ops",
          hop: 0,
          recentSpeakers: [nukoBotGroupMemberKey(nicoId, home)],
          sender: { threadId: nicoId, environmentId: home, name: "Nico" },
          members: [
            { threadId: nicoId, environmentId: home, name: "Nico" },
            { threadId: churchId, environmentId: home, name: "Acme" },
            { threadId: acmeWebId, environmentId: mac, name: "Acme Web" },
          ],
        };
        for (const [botId, runId] of [
          [churchId, churchRunId],
          [acmeWebId, acmeWebRunId],
        ] as const) {
          turnItemsByThread.set(botId, [
            {
              id: TurnItemId.make(`ti-legacy-${botId}`),
              threadId: botId,
              runId,
              type: "user_message",
              messageId: MessageId.make(`m-legacy-${botId}`),
              text: "Pre-B2 opener",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: botId === churchId ? nicoId : undefined,
              ...(botId === acmeWebId
                ? { linkedSender: { environmentId: home, threadId: nicoId, title: "Nico" } }
                : {}),
              nukoBotGroup: legacyMeta,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          ]);
        }
        const [legacyChurch, legacyAcmeWeb] = yield* Effect.all(
          [
            nukoSendGroupMessage({
              mode: "steer",
              group: "Legacy Ops",
              message: "Acme legacy reply",
            }).pipe(
              Effect.provide(homeLayer),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                localScopeFor(home, churchId, churchRunId),
              ),
              Effect.exit,
            ),
            nukoSendGroupMessage({
              mode: "steer",
              group: "Legacy Ops",
              message: "Acme Web legacy reply",
            }).pipe(
              Effect.provide(macLayer),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                localScopeFor(mac, acmeWebId, acmeWebRunId),
              ),
              Effect.exit,
            ),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual([legacyChurch, legacyAcmeWeb].filter(Exit.isSuccess).length, 2);
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect(
    "isolates disjoint Bot rosters sharing a group name and blocks non-members from reading conflict snippets",
    () =>
      Effect.gen(function* () {
        const cas = yield* BotChatCas.BotChatCasService;
        const now = "2026-12-09T19:00:00.000Z";
        const nicoKey = nukoBotGroupMemberKey(nicoId, home);
        const churchKey = nukoBotGroupMemberKey(churchId, home);
        const acmeWebKey = nukoBotGroupMemberKey(acmeWebId, home);
        const helperKey = nukoBotGroupMemberKey(helperId, home);

        // Two independent groups both named "Ops" use distinct conversationIds.
        yield* cas.commitGroupMessage({
          conversationId: "grp_ops_1",
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: nicoKey,
          memberKeys: [nicoKey, churchKey],
          requireMatchOnEmpty: false,
          messageId: "m-ops1-1",
          senderName: "Nico",
          text: "Private group 1 message",
          createdAt: now,
        });
        yield* cas.commitGroupMessage({
          conversationId: "grp_ops_2",
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: acmeWebKey,
          memberKeys: [acmeWebKey, helperKey],
          requireMatchOnEmpty: false,
          messageId: "m-ops2-1",
          senderName: "Acme",
          text: "Private group 2 message",
          createdAt: now,
        });

        // Group 1's reply against m-ops1-1 is unaffected by Group 2's post.
        const g1Reply = yield* cas.commitGroupMessage({
          conversationId: "grp_ops_1",
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: churchKey,
          memberKeys: [nicoKey, churchKey],
          expectedLatestMessageId: "m-ops1-1",
          requireMatchOnEmpty: true,
          messageId: "m-ops1-2",
          senderName: "Acme",
          text: "Group 1 reply",
          createdAt: now,
        });
        assert.isTrue(g1Reply.committed);

        // A non-member attempting to commit to grp_ops_1 gets capability_denied with zero leaked text.
        const denied = yield* Effect.flip(
          cas.commitGroupMessage({
            conversationId: "grp_ops_1",
            groupId: "ops",
            groupName: "Ops",
            authorityEnvironmentId: home,
            callerKey: acmeWebKey,
            memberKeys: [acmeWebKey, helperKey],
            expectedLatestMessageId: "m-wrong",
            requireMatchOnEmpty: true,
            messageId: "m-spoof",
            senderName: "Acme",
            text: "Sneak in",
            createdAt: now,
          }),
        );
        assert.strictEqual(denied.code, "capability_denied");
        assert.notInclude(denied.message, "Private group 1 message");
        assert.notInclude(denied.message, "Group 1 reply");

        // An explicit ifLatestMessageId on an empty conversation fails with newer_message.
        const emptyReject = yield* Effect.flip(
          cas.commitGroupMessage({
            conversationId: "grp_empty",
            groupId: "empty",
            groupName: "Empty",
            authorityEnvironmentId: home,
            callerKey: nicoKey,
            memberKeys: [nicoKey, churchKey],
            expectedLatestMessageId: "m-ghost",
            requireMatchOnEmpty: true,
            messageId: "m-1",
            senderName: "Nico",
            text: "Hello",
            createdAt: now,
          }),
        );
        assert.strictEqual(emptyReject.code, "newer_message");
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect(
    "handles opener guarded follow-ups (S9), unguarded replies that cross a newer post (S8), passive-update isolation (S4), and pre-B2 peer fallback (S6)",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe(Date.parse("2026-12-09T19:00:00.000Z"));
        const churchRunId = RunId.make("run-acme-steer");
        const turnItemsByThread = new Map<ThreadId, Array<unknown>>();
        const localDeliveries: Array<{
          readonly threadId: ThreadId;
          readonly message: string;
          readonly meta?: NukoBotGroupMeta;
        }> = [];
        const peerCalls: Array<{
          readonly tool: string;
          readonly params: Record<string, unknown>;
        }> = [];
        const cas = yield* BotChatCas.BotChatCasService;

        const shells = new Map<ThreadId, ReturnType<typeof makeBotShell>>([
          [nicoId, makeBotShell(nicoId, "Nico")],
          [churchId, makeBotShell(churchId, "Acme", churchRunId)],
          [helperId, makeBotShell(helperId, "Helper")],
        ]);

        const envLayer = Layer.mergeAll(
          Layer.succeed(BotChatCas.BotChatCasService, cas),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
          } as never),
          Layer.succeed(BotService.BotService, {
            otherBots: (excludeId: ThreadId) =>
              Effect.succeed(
                [
                  { threadId: nicoId, name: "Nico" },
                  { threadId: churchId, name: "Acme" },
                  { threadId: helperId, name: "Helper" },
                ].filter((b) => b.threadId !== excludeId),
              ),
          } as never),
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
            getThreadRecords: (id: ThreadId) =>
              Effect.succeed({
                turnItems: turnItemsByThread.get(id) ?? [],
                runs: id === churchId ? [{ id: churchRunId }] : [],
                messages: [],
              }),
            dispatch: () => Effect.succeed({ sequence: 1 }),
          } as never),
          Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
            sendToThread: (
              _scope: unknown,
              input: { readonly threadId: ThreadId; readonly message: string },
              sendOpts?: { readonly nukoBotGroup?: NukoBotGroupMeta },
            ) =>
              Effect.sync(() => {
                localDeliveries.push({
                  threadId: input.threadId,
                  message: input.message,
                  ...(sendOpts?.nukoBotGroup === undefined ? {} : { meta: sendOpts.nukoBotGroup }),
                });
                return {
                  threadId: input.threadId,
                  messageId: MessageId.make("m-x"),
                  runId: RunId.make("r-x"),
                  status: "running",
                  delivery: "started",
                };
              }),
          } as never),
          Layer.succeed(PeerForwarding.PeerForwarding, {
            links: () => Effect.succeed({ links: [{ environmentId: mac, label: "Mac" }] }),
            call: (
              _scope: unknown,
              tool: { readonly name: string },
              _env: unknown,
              params: Record<string, unknown>,
            ) => {
              if (tool.name === "t3_bot_list") {
                return Effect.succeed({
                  bots: [
                    { name: "Acme Web", threadId: acmeWebId, environmentId: mac, machine: "Mac" },
                  ],
                });
              }
              peerCalls.push({ tool: tool.name, params });
              // Simulate a pre-B2 peer rejecting unknown top-level arguments on first attempt (S6).
              if (tool.name === "t3_peer_group_deliver" && "messageId" in params) {
                return Effect.fail({
                  _tag: "OrchestratorMcpFailure",
                  code: "invalid_request",
                  message:
                    'Unknown arguments "messageId", "conversationId", "authorityEnvironmentId".',
                });
              }
              return Effect.succeed({ delivered: true });
            },
          } as never),
        );

        // 1. Nico opens "Ops" with Acme and pre-B2 peer Acme (S6 fallback succeeds).
        const opener = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          members: [{ bot: "Acme" }, { bot: "Acme Web" }],
          message: "Initial opener",
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, nicoId),
          ),
        );
        assert.isTrue(opener.delivered.some((d) => d.bot === "Acme" && d.delivery === "woken"));
        assert.strictEqual(peerCalls.filter((c) => c.tool === "t3_peer_group_deliver").length, 2);

        // 2. S9: Nico can immediately send a guarded follow-up using opener.messageId without re-listing members.
        const openerFollowUp = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "Opener follow-up",
          ifLatestMessageId: opener.messageId,
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, nicoId),
          ),
        );
        assert.notStrictEqual(openerFollowUp.messageId, opener.messageId);

        // 3. S8 + S4: Acme woke on opener, then BOTH a steered follow-up AND a passive update from
        // an unrelated "Ops" conversation landed on Acme's thread. Acme's unguarded reply still binds
        // to the waking opener (so it posts and lists openerFollowUp as newer) and never adopts the
        // unrelated conversation's roster!
        const openerMeta = localDeliveries[0]!.meta!;
        const followUpMeta = localDeliveries[1]!.meta!;
        turnItemsByThread.set(churchId, [
          {
            id: TurnItemId.make("ti-wake"),
            threadId: churchId,
            runId: churchRunId,
            type: "user_message",
            messageId: MessageId.make("m-wake"),
            text: "Initial opener",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: nicoId,
            nukoBotGroup: openerMeta,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
          {
            id: TurnItemId.make("ti-steer"),
            threadId: churchId,
            runId: churchRunId,
            type: "user_message",
            messageId: MessageId.make("m-steer"),
            text: "Opener follow-up",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: nicoId,
            nukoBotGroup: followUpMeta,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
          {
            id: TurnItemId.make("ti-other-ops"),
            threadId: churchId,
            runId: null,
            type: "notification",
            source: {
              kind: "nuko_bot_group",
              groupId: "ops",
              groupName: "Ops",
              conversationId: "grp_unrelated_ops",
              authorityEnvironmentId: home,
              sender: { threadId: helperId, environmentId: home, name: "Helper" },
              members: [
                { threadId: helperId, environmentId: home, name: "Helper" },
                { threadId: churchId, environmentId: home, name: "Acme" },
              ],
            },
            outcome: "completed",
            summary: "Other Ops",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        ]);

        // Five more posts land before Acme replies, as when every Bot answers a broadcast at once.
        const crossed = [openerFollowUp.messageId];
        for (const n of [2, 3, 4, 5, 6]) {
          const post = yield* nukoSendGroupMessage({
            mode: "steer",
            group: "Ops",
            message: `Opener follow-up ${n}`,
            ifLatestMessageId: crossed.at(-1)!,
          }).pipe(
            Effect.provide(envLayer),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              localScopeFor(home, nicoId),
            ),
          );
          crossed.push(post.messageId);
        }

        const churchScope = localScopeFor(home, churchId, churchRunId);
        // An explicit precondition on the opener still refuses to cross the newer follow-up.
        const staleConflict = yield* Effect.flip(
          nukoSendGroupMessage({
            mode: "steer",
            group: "Ops",
            message: "Claiming the opener",
            ifLatestMessageId: opener.messageId,
          }).pipe(
            Effect.provide(envLayer),
            Effect.provideService(McpInvocationContext.McpInvocationContext, churchScope),
          ),
        );
        assert.strictEqual(staleConflict.code, "newer_message");
        assert.include(staleConflict.message, crossed.at(-1)!);

        // Without one, the reply goes to the ORIGINAL conversation's members (Nico + Acme Web), NOT
        // Helper from the unrelated passive update (S4), and lists every follow-up it crossed.
        localDeliveries.length = 0;
        const unguarded = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "Replying to opener",
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, churchScope),
        );
        for (const messageId of crossed) assert.include(unguarded.newer ?? "", messageId);
        assert.isFalse(unguarded.delivered.some((d) => d.bot === "Helper"));
        assert.isTrue(unguarded.delivered.some((d) => d.bot === "Nico"));
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect("forwards ifLatestMessageId on both local and linked t3_bot_message calls", () =>
    Effect.gen(function* () {
      const localInputs: Array<{ readonly ifLatestMessageId?: string | undefined }> = [];
      const remoteInputs: Array<{ readonly ifLatestMessageId?: string | undefined }> = [];

      const runSend = (bot: string, remote: boolean) =>
        nukoSendToBot({
          mode: "steer",
          bot,
          message: "Taking this task.",
          ifLatestMessageId: "m-42",
        }).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId),
          ),
          Effect.provideService(BotService.BotService, {
            otherBots: () => Effect.succeed(remote ? [] : [{ threadId: nicoId, name: "Nico" }]),
          } as never),
          Effect.provideService(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
          } as never),
          Effect.provideService(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) => Effect.succeed(makeBotShell(id, "Nico")),
          } as never),
          Effect.provideService(OrchestratorMcpService.OrchestratorMcpService, {
            sendToThread: (
              _scope: unknown,
              input: { readonly threadId: ThreadId; readonly ifLatestMessageId?: string },
            ) =>
              Effect.sync(() => {
                localInputs.push({ ifLatestMessageId: input.ifLatestMessageId });
                return {
                  threadId: input.threadId,
                  messageId: MessageId.make("m-43"),
                  runId: RunId.make("r-43"),
                  status: "running",
                  delivery: "started",
                };
              }),
          } as never),
          Effect.provideService(PeerForwarding.PeerForwarding, {
            links: () => Effect.succeed({ links: [{ environmentId: mac, label: "Mac" }] }),
            call: (
              _scope: unknown,
              tool: { readonly name: string },
              _env: unknown,
              params: unknown,
            ) =>
              Effect.sync(() => {
                if (tool.name === "t3_bot_list") {
                  return {
                    bots: [
                      { name: "Acme Web", threadId: acmeWebId, environmentId: mac, machine: "Mac" },
                    ],
                  };
                }
                remoteInputs.push(params as { readonly ifLatestMessageId?: string });
                return {
                  threadId: acmeWebId,
                  messageId: MessageId.make("m-43"),
                  runId: RunId.make("r-43"),
                  status: "running",
                  delivery: "started",
                };
              }),
          } as never),
        );

      yield* runSend("Nico", false);
      yield* runSend("Acme Web", true);

      assert.strictEqual(localInputs[0]?.ifLatestMessageId, "m-42");
      assert.strictEqual(remoteInputs[0]?.ifLatestMessageId, "m-42");
    }),
  );

  it("renders the group messageId and reply hint in the verified Bot group turn note", () => {
    const rendered = withMessageSenderNote(
      {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: nicoId,
        nukoBotGroup: {
          groupId: "ops-chat",
          groupName: "Ops chat",
          hop: 0,
          recentSpeakers: [nukoBotGroupMemberKey(nicoId, home)],
          sender: { threadId: nicoId, environmentId: home, name: "Nico" },
          members: [
            { threadId: nicoId, environmentId: home, name: "Nico" },
            { threadId: churchId, environmentId: home, name: "Acme" },
          ],
          messageId: "grpmsg_abc123",
        },
      },
      "Who can check staging?",
    );
    assert.include(rendered, 'messageId: "grpmsg_abc123"; reply with t3_bot_group_message,');
  });

  it.effect(
    "preserves the CAS head on a lost delivery acknowledgment and reuses the same deliveryId on retry",
    () =>
      Effect.gen(function* () {
        const churchRunId = RunId.make("run-acme-ack");
        const acmeWebRunId = RunId.make("run-acme-web-ack");
        const convId = "grp_ack_loss_conv";
        const cas = yield* BotChatCas.BotChatCasService;
        const nicoKey = nukoBotGroupMemberKey(nicoId, home);
        const churchKey = nukoBotGroupMemberKey(churchId, home);
        const acmeWebKey = nukoBotGroupMemberKey(acmeWebId, home);

        const members = [
          { threadId: nicoId, environmentId: home, name: "Nico" },
          { threadId: churchId, environmentId: home, name: "Acme" },
          { threadId: acmeWebId, environmentId: home, name: "Acme Web" },
        ];
        const openerId = "grpmsg_ack_open";
        yield* cas.commitGroupMessage({
          conversationId: convId,
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: nicoKey,
          memberKeys: [nicoKey, churchKey, acmeWebKey],
          members,
          requireMatchOnEmpty: false,
          messageId: openerId,
          senderName: "Nico",
          text: "Who handles the peer?",
          createdAt: "2026-12-09T14:00:00.000Z",
        });

        const wakeItem = (runId: RunId) => ({
          id: TurnItemId.make(`ti-ack-${runId}`),
          type: "user_message" as const,
          runId,
          text: "Who handles the peer?",
          startedAt: DateTime.makeUnsafe("2026-12-09T14:00:00.000Z"),
          nukoBotGroup: {
            groupId: "ops",
            groupName: "Ops",
            hop: 0,
            recentSpeakers: [nicoKey],
            sender: members[0]!,
            members: [
              members[0]!,
              members[1]!,
              { threadId: acmeWebId, environmentId: mac, name: "Acme" },
            ],
            messageId: openerId,
            conversationId: convId,
            authorityEnvironmentId: home,
          } satisfies NukoBotGroupMeta,
        });

        // First delivery to linked peer drops the acknowledgment; second attempt succeeds.
        let dropNextAck = true;
        const seenDeliveryIds: Array<string> = [];
        const envLayer = Layer.mergeAll(
          Layer.succeed(BotService.BotService, {
            otherBots: () => Effect.succeed([]),
          } as never),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
          } as never),
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(
                makeBotShell(
                  id,
                  id === churchId ? "Acme" : id === nicoId ? "Nico" : "Acme",
                  id === churchId ? churchRunId : id === acmeWebId ? acmeWebRunId : null,
                ),
              ),
            getThreadRecords: (id: ThreadId) =>
              Effect.succeed({
                turnItems:
                  id === churchId
                    ? [wakeItem(churchRunId)]
                    : id === acmeWebId
                      ? [wakeItem(acmeWebRunId)]
                      : [],
                runs: [],
                messages: [],
              }),
            dispatch: () =>
              Effect.fail({ _tag: "OrchestrationError", message: "transient local store hiccup" }),
          } as never),
          Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
            sendToThread: () =>
              Effect.fail({ code: "orchestration_error", message: "transient local error" }),
          } as never),
          Layer.succeed(PeerForwarding.PeerForwarding, {
            links: () => Effect.succeed({ links: [{ environmentId: mac, label: "Mac" }] }),
            call: (
              _scope: unknown,
              tool: { readonly name: string },
              _env: unknown,
              params: unknown,
            ) => {
              if (tool.name === "t3_peer_group_deliver") {
                const p = params as { readonly deliveryId: string };
                seenDeliveryIds.push(p.deliveryId);
                if (dropNextAck) {
                  dropNextAck = false;
                  return Effect.fail(transportFailure.replyLost);
                }
                return Effect.succeed({ delivered: true as const });
              }
              return Effect.fail(transportFailure.replyLost);
            },
          } as never),
        );

        const firstAttempt = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "I will handle it.",
          clientRequestId: "acme-ack-req-1",
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId, churchRunId),
          ),
        );
        assert.strictEqual(firstAttempt.delivered.length, 0);
        assert.isTrue((firstAttempt.failed?.length ?? 0) > 0);

        // Another Bot trying to reply against the opener MUST hit newer_message because the lost
        // ack did NOT roll back the CAS head.
        const racerConflict = yield* Effect.flip(
          cas.commitGroupMessage({
            conversationId: convId,
            groupId: "ops",
            groupName: "Ops",
            authorityEnvironmentId: home,
            callerKey: acmeWebKey,
            memberKeys: [nicoKey, churchKey, acmeWebKey],
            expectedLatestMessageId: openerId,
            requireMatchOnEmpty: false,
            messageId: "grpmsg_racer",
            senderName: "Acme",
            text: "Me too!",
            createdAt: "2026-12-09T14:00:01.000Z",
          }),
        );
        assert.strictEqual(racerConflict.code, "newer_message");
        assert.include(racerConflict.message, firstAttempt.messageId);

        // Retrying with the same clientRequestId replays the committed head and reuses the exact
        // same deliveryId so the linked peer deduplicates if it already stored the first delivery.
        const retryAttempt = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "I will handle it.",
          clientRequestId: "acme-ack-req-1",
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId, churchRunId),
          ),
        );
        assert.strictEqual(retryAttempt.messageId, firstAttempt.messageId);
        assert.strictEqual(seenDeliveryIds.length, 2);
        assert.strictEqual(seenDeliveryIds[0], seenDeliveryIds[1]);
        assert.isTrue(retryAttempt.delivered.some((d) => d.bot === "Acme"));
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect(
    "cleans up empty conversation metadata when a failed opener definitively rolls back (SQLite + memory)",
    () =>
      Effect.gen(function* () {
        const nicoKey = nukoBotGroupMemberKey(nicoId, home);
        const churchKey = nukoBotGroupMemberKey(churchId, home);
        const runCheck = (cas: BotChatCas.BotChatCasServiceShape) =>
          Effect.gen(function* () {
            yield* cas.commitGroupMessage({
              conversationId: "conv-empty-opener",
              groupId: "dead-group",
              groupName: "Dead Group",
              authorityEnvironmentId: home,
              callerKey: nicoKey,
              memberKeys: [nicoKey, churchKey],
              members: [
                { threadId: nicoId, environmentId: home, name: "Nico" },
                { threadId: churchId, environmentId: home, name: "Acme" },
              ],
              requireMatchOnEmpty: false,
              messageId: "grpmsg_dead_1",
              senderName: "Nico",
              text: "Hello?",
              createdAt: "2026-12-09T14:00:00.000Z",
            });
            assert.isNotNull(yield* cas.findLatestConversationForMember(nicoKey, "dead-group"));

            yield* cas.rollbackIfLatest("conv-empty-opener", "grpmsg_dead_1", nicoKey);

            assert.isNull(yield* cas.findLatestConversationForMember(nicoKey, "dead-group"));
            assert.isNull(
              yield* cas.findConversationByMessageId(nicoKey, "dead-group", "grpmsg_dead_1"),
            );
          });

        const sqliteCas = yield* BotChatCas.BotChatCasService;
        yield* runCheck(sqliteCas);
        yield* runCheck(BotChatCas.makeMemory());
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect(
    "resolves a guarded reply outside a group-woken turn via transcript metadata and rejects unresolved IDs without suggesting another same-name group",
    () =>
      Effect.gen(function* () {
        const cas = yield* BotChatCas.BotChatCasService;
        const churchKey = nukoBotGroupMemberKey(churchId, home);
        const helperKey = nukoBotGroupMemberKey(helperId, home);
        const nicoMacKey = nukoBotGroupMemberKey(nicoId, mac);

        // Local same-name group "Ops" on `home` (with latest message `grpmsg_local_head`).
        yield* cas.commitGroupMessage({
          conversationId: "conv-local-ops",
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: churchKey,
          memberKeys: [churchKey, helperKey],
          members: [
            { threadId: churchId, environmentId: home, name: "Acme" },
            { threadId: helperId, environmentId: home, name: "Helper" },
          ],
          requireMatchOnEmpty: false,
          messageId: "grpmsg_local_head",
          senderName: "Acme",
          text: "Local ops status",
          createdAt: "2026-12-09T14:10:00.000Z",
        });

        // Remote same-name group "Ops" hosted on `mac`, seen in Acme's passive transcript.
        const remoteCasCalls: Array<{
          readonly conversationId: string;
          readonly expectedLatestMessageId?: string | undefined;
        }> = [];
        let peerCasNotFound = false;

        const envLayer = Layer.mergeAll(
          Layer.succeed(BotService.BotService, {
            otherBots: () => Effect.succeed([]),
          } as never),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
          } as never),
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(makeBotShell(id, id === churchId ? "Acme" : "Helper")),
            getThreadRecords: (id: ThreadId) =>
              Effect.succeed({
                turnItems:
                  id === churchId
                    ? [
                        {
                          id: TurnItemId.make("ti-remote-ops"),
                          type: "notification" as const,
                          runId: null,
                          source: {
                            kind: "nuko_bot_group" as const,
                            groupId: "ops",
                            groupName: "Ops",
                            messageId: "grpmsg_remote_1",
                            conversationId: "conv-remote-ops",
                            authorityEnvironmentId: mac,
                            sender: { threadId: nicoId, environmentId: mac, name: "Nico" },
                            members: [
                              { threadId: nicoId, environmentId: mac, name: "Nico" },
                              { threadId: churchId, environmentId: home, name: "Acme" },
                            ],
                          },
                        },
                        {
                          id: TurnItemId.make("ti-local-ops-newer"),
                          type: "notification" as const,
                          runId: null,
                          source: {
                            kind: "nuko_bot_group" as const,
                            groupId: "ops",
                            groupName: "Ops",
                            messageId: "grpmsg_local_head",
                            conversationId: "conv-local-ops",
                            authorityEnvironmentId: home,
                            sender: { threadId: helperId, environmentId: home, name: "Helper" },
                            members: [
                              { threadId: churchId, environmentId: home, name: "Acme" },
                              { threadId: helperId, environmentId: home, name: "Helper" },
                            ],
                          },
                        },
                      ]
                    : [],
                runs: [],
                messages: [],
              }),
          } as never),
          Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
            sendToThread: () =>
              Effect.succeed({
                threadId: helperId,
                messageId: MessageId.make("m-unused"),
                runId: RunId.make("r-unused"),
                status: "running",
                delivery: "started",
              }),
          } as never),
          Layer.succeed(PeerForwarding.PeerForwarding, {
            links: () => Effect.succeed({ links: [{ environmentId: mac, label: "Mac" }] }),
            call: (
              _scope: unknown,
              tool: { readonly name: string },
              _env: unknown,
              params: unknown,
            ) => {
              if (tool.name === "t3_peer_group_cas_commit") {
                if (peerCasNotFound) {
                  return Effect.fail({
                    code: "invalid_request",
                    message: "Tool 't3_peer_group_cas_commit' not found",
                  });
                }
                const p = params as {
                  readonly conversationId: string;
                  readonly expectedLatestMessageId?: string;
                };
                remoteCasCalls.push({
                  conversationId: p.conversationId,
                  expectedLatestMessageId: p.expectedLatestMessageId,
                });
                return Effect.succeed({ committed: true as const, alreadyCommitted: false });
              }
              return Effect.succeed({ delivered: true as const });
            },
          } as never),
        );

        // 1) Guarded reply with remote messageId routes to `conv-remote-ops` on `mac` (not local).
        const ok = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "Replying to remote Ops",
          ifLatestMessageId: "grpmsg_remote_1",
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId, null),
          ),
        );
        assert.strictEqual(remoteCasCalls.length, 1);
        assert.strictEqual(remoteCasCalls[0]?.conversationId, "conv-remote-ops");
        assert.strictEqual(remoteCasCalls[0]?.expectedLatestMessageId, "grpmsg_remote_1");
        assert.isTrue(ok.delivered.some((d) => d.bot === "Nico" && d.environmentId === mac));
        assert.isFalse(ok.delivered.some((d) => d.bot === "Helper"));

        // 2) Unresolved ifLatestMessageId is rejected WITHOUT suggesting `grpmsg_local_head`.
        const unresolved = yield* Effect.flip(
          nukoSendGroupMessage({
            mode: "steer",
            group: "Ops",
            message: "Replying to unknown ID",
            ifLatestMessageId: "grpmsg_does_not_exist",
          }).pipe(
            Effect.provide(envLayer),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              localScopeFor(home, churchId, null),
            ),
          ),
        );
        assert.strictEqual(unresolved.code, "newer_message");
        assert.notInclude(unresolved.message, "grpmsg_local_head");

        // 3) Pre-B2 remote peer returning `Tool 't3_peer_group_cas_commit' not found` maps to the
        // upgrade hint (S6), while a `newer_message` conflict whose text quotes `Unknown tool` is NOT rewritten.
        peerCasNotFound = true;
        const preB2 = yield* Effect.flip(
          nukoSendGroupMessage({
            mode: "steer",
            group: "Ops",
            message: "Another reply",
            ifLatestMessageId: "grpmsg_remote_1",
          }).pipe(
            Effect.provide(envLayer),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              localScopeFor(home, churchId, null),
            ),
          ),
        );
        assert.strictEqual(preB2.code, "orchestration_error");
        assert.include(preB2.message, "does not support compare-and-swap yet");
        void nicoMacKey;
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect(
    "prevents overlapping clientRequestId replay from being rolled back and restores previous roster on failed member-expanding reply",
    () =>
      Effect.gen(function* () {
        const nicoKey = nukoBotGroupMemberKey(nicoId, home);
        const churchKey = nukoBotGroupMemberKey(churchId, home);
        const helperKey = nukoBotGroupMemberKey(helperId, home);
        const runChecks = (cas: BotChatCas.BotChatCasServiceShape) =>
          Effect.gen(function* () {
            const baseMembers = [
              { threadId: nicoId, environmentId: home, name: "Nico" },
              { threadId: churchId, environmentId: home, name: "Acme" },
            ];
            yield* cas.commitGroupMessage({
              conversationId: "conv-r4",
              groupId: "ops",
              groupName: "Ops",
              authorityEnvironmentId: home,
              callerKey: nicoKey,
              memberKeys: [nicoKey, churchKey],
              members: baseMembers,
              requireMatchOnEmpty: false,
              messageId: "grpmsg_r4_1",
              senderName: "Nico",
              text: "Opener",
              createdAt: "2026-12-09T14:00:00.000Z",
            });

            // 1) A reply adds Helper, then definitively fails -> rollback must remove Helper from
            // both the roster and member ACL table.
            yield* cas.commitGroupMessage({
              conversationId: "conv-r4",
              groupId: "ops",
              groupName: "Ops",
              authorityEnvironmentId: home,
              callerKey: churchKey,
              memberKeys: [nicoKey, churchKey, helperKey],
              members: [
                ...baseMembers,
                { threadId: helperId, environmentId: home, name: "Helper" },
              ],
              expectedLatestMessageId: "grpmsg_r4_1",
              requireMatchOnEmpty: false,
              messageId: "grpmsg_r4_add_helper",
              senderName: "Acme",
              text: "Adding Helper",
              createdAt: "2026-12-09T14:01:00.000Z",
            });
            yield* cas.rollbackIfLatest("conv-r4", "grpmsg_r4_add_helper", churchKey);

            const restored = yield* cas.findLatestConversationForMember(nicoKey, "ops");
            assert.isNotNull(restored);
            assert.isFalse(restored!.members.some((m) => m.threadId === helperId));
            // Helper is no longer a member of conv-r4.
            const helperDenied = yield* Effect.flip(
              cas.commitGroupMessage({
                conversationId: "conv-r4",
                groupId: "ops",
                groupName: "Ops",
                authorityEnvironmentId: home,
                callerKey: helperKey,
                memberKeys: [helperKey],
                expectedLatestMessageId: "grpmsg_r4_1",
                requireMatchOnEmpty: false,
                messageId: "grpmsg_r4_helper_intrude",
                senderName: "Helper",
                text: "Should be denied",
                createdAt: "2026-12-09T14:01:30.000Z",
              }),
            );
            assert.strictEqual(helperDenied.code, "capability_denied");

            // 2) Overlapping retry with same idempotencyKey marks the head as replayed so the
            // original attempt cannot roll it back.
            const first = yield* cas.commitGroupMessage({
              conversationId: "conv-r4",
              groupId: "ops",
              groupName: "Ops",
              authorityEnvironmentId: home,
              callerKey: churchKey,
              memberKeys: [nicoKey, churchKey],
              members: baseMembers,
              expectedLatestMessageId: "grpmsg_r4_1",
              requireMatchOnEmpty: false,
              messageId: "grpmsg_r4_overlap",
              senderName: "Acme",
              text: "Taking it",
              createdAt: "2026-12-09T14:02:00.000Z",
              idempotencyKey: `${churchKey}:overlap-1`,
            });
            assert.isFalse(first.alreadyCommitted);

            const replay = yield* cas.commitGroupMessage({
              conversationId: "conv-r4",
              groupId: "ops",
              groupName: "Ops",
              authorityEnvironmentId: home,
              callerKey: churchKey,
              memberKeys: [nicoKey, churchKey],
              members: baseMembers,
              expectedLatestMessageId: "grpmsg_r4_1",
              requireMatchOnEmpty: false,
              messageId: "grpmsg_r4_overlap",
              senderName: "Acme",
              text: "Taking it",
              createdAt: "2026-12-09T14:02:01.000Z",
              idempotencyKey: `${churchKey}:overlap-1`,
            });
            assert.isTrue(replay.alreadyCommitted);

            // Original attempt tries to roll back while replay is still active: MUST NOT roll back yet!
            yield* cas.rollbackIfLatest("conv-r4", "grpmsg_r4_overlap", churchKey);

            // Another Bot trying to reply against grpmsg_r4_1 MUST still hit newer_message.
            const racer = yield* Effect.flip(
              cas.commitGroupMessage({
                conversationId: "conv-r4",
                groupId: "ops",
                groupName: "Ops",
                authorityEnvironmentId: home,
                callerKey: nicoKey,
                memberKeys: [nicoKey, churchKey],
                expectedLatestMessageId: "grpmsg_r4_1",
                requireMatchOnEmpty: false,
                messageId: "grpmsg_r4_racer",
                senderName: "Nico",
                text: "Racer",
                createdAt: "2026-12-09T14:02:02.000Z",
              }),
            );
            assert.strictEqual(racer.code, "newer_message");
            assert.include(racer.message, "grpmsg_r4_overlap");

            // When the second overlapping attempt ALSO fails definitively (active_attempts -> 0,
            // delivered = 0), the undelivered head rolls back cleanly!
            yield* cas.rollbackIfLatest("conv-r4", "grpmsg_r4_overlap", churchKey);
            const afterBothFailed = yield* cas.commitGroupMessage({
              conversationId: "conv-r4",
              groupId: "ops",
              groupName: "Ops",
              authorityEnvironmentId: home,
              callerKey: nicoKey,
              memberKeys: [nicoKey, churchKey],
              expectedLatestMessageId: "grpmsg_r4_1",
              requireMatchOnEmpty: false,
              messageId: "grpmsg_r4_after_both_failed",
              senderName: "Nico",
              text: "Now succeeds against grpmsg_r4_1",
              createdAt: "2026-12-09T14:02:03.000Z",
              idempotencyKey: `${nicoKey}:confirmed-1`,
            });
            assert.isFalse(afterBothFailed.alreadyCommitted);

            // Confirming delivery prevents a concurrent failing retry from rolling back.
            yield* cas.commitGroupMessage({
              conversationId: "conv-r4",
              groupId: "ops",
              groupName: "Ops",
              authorityEnvironmentId: home,
              callerKey: nicoKey,
              memberKeys: [nicoKey, churchKey],
              expectedLatestMessageId: "grpmsg_r4_1",
              requireMatchOnEmpty: false,
              messageId: "grpmsg_r4_after_both_failed",
              senderName: "Nico",
              text: "Now succeeds against grpmsg_r4_1",
              createdAt: "2026-12-09T14:02:04.000Z",
              idempotencyKey: `${nicoKey}:confirmed-1`,
            });
            yield* cas.confirmAttempt("conv-r4", "grpmsg_r4_after_both_failed", nicoKey);
            yield* cas.rollbackIfLatest("conv-r4", "grpmsg_r4_after_both_failed", nicoKey);
            const stillCommitted = yield* Effect.flip(
              cas.commitGroupMessage({
                conversationId: "conv-r4",
                groupId: "ops",
                groupName: "Ops",
                authorityEnvironmentId: home,
                callerKey: churchKey,
                memberKeys: [nicoKey, churchKey],
                expectedLatestMessageId: "grpmsg_r4_1",
                requireMatchOnEmpty: false,
                messageId: "grpmsg_r4_blocked",
                senderName: "Acme",
                text: "Blocked",
                createdAt: "2026-12-09T14:02:05.000Z",
              }),
            );
            assert.strictEqual(stillCommitted.code, "newer_message");
            assert.include(stillCommitted.message, "grpmsg_r4_after_both_failed");
          });

        const sqliteCas = yield* BotChatCas.BotChatCasService;
        yield* runChecks(sqliteCas);
        yield* runChecks(BotChatCas.makeMemory());
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );

  it.effect(
    "does not treat a same-name group message steered into an ordinary turn as the turn's wake, and preserves newer_message quoting 'Unknown tool'",
    () =>
      Effect.gen(function* () {
        const churchRunId = RunId.make("run-ordinary-steer");
        const cas = yield* BotChatCas.BotChatCasService;
        const nicoKey = nukoBotGroupMemberKey(nicoId, home);
        const churchKey = nukoBotGroupMemberKey(churchId, home);
        const helperKey = nukoBotGroupMemberKey(helperId, home);

        // Intended group "Ops" (conv-intended): Nico + Acme, head = grpmsg_intended_1
        yield* cas.commitGroupMessage({
          conversationId: "conv-intended",
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: nicoKey,
          memberKeys: [nicoKey, churchKey],
          members: [
            { threadId: nicoId, environmentId: home, name: "Nico" },
            { threadId: churchId, environmentId: home, name: "Acme" },
          ],
          requireMatchOnEmpty: false,
          messageId: "grpmsg_intended_1",
          senderName: "Nico",
          text: "Intended ops message",
          createdAt: "2026-12-09T14:00:00.000Z",
        });

        const envLayer = Layer.mergeAll(
          Layer.succeed(BotService.BotService, {
            otherBots: () => Effect.succeed([]),
          } as never),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
          } as never),
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(
                makeBotShell(
                  id,
                  id === churchId ? "Acme" : id === nicoId ? "Nico" : "Helper",
                  id === churchId ? churchRunId : null,
                ),
              ),
            getThreadRecords: (id: ThreadId) =>
              Effect.succeed({
                turnItems:
                  id === churchId
                    ? [
                        // Prior passive transcript entry for conv-intended (messageId: grpmsg_intended_1)
                        {
                          id: TurnItemId.make("ti-intended-passive"),
                          type: "notification" as const,
                          runId: null,
                          source: {
                            kind: "nuko_bot_group" as const,
                            groupId: "ops",
                            groupName: "Ops",
                            messageId: "grpmsg_intended_1",
                            conversationId: "conv-intended",
                            authorityEnvironmentId: home,
                            sender: { threadId: nicoId, environmentId: home, name: "Nico" },
                            members: [
                              { threadId: nicoId, environmentId: home, name: "Nico" },
                              { threadId: churchId, environmentId: home, name: "Acme" },
                            ],
                          },
                        },
                        // Ordinary turn opened by Alex (NOT a group wake!)
                        {
                          id: TurnItemId.make("ti-human-start"),
                          type: "user_message" as const,
                          runId: churchRunId,
                          text: "Reply to Nico in Ops about the deploy",
                          startedAt: DateTime.makeUnsafe("2026-12-09T14:05:00.000Z"),
                        },
                        // Same-name group message from an UNRELATED Ops group steered into the run
                        {
                          id: TurnItemId.make("ti-other-steered"),
                          type: "user_message" as const,
                          runId: churchRunId,
                          text: "Unrelated Ops chatter",
                          startedAt: DateTime.makeUnsafe("2026-12-09T14:05:01.000Z"),
                          nukoBotGroup: {
                            groupId: "ops",
                            groupName: "Ops",
                            hop: 0,
                            recentSpeakers: [helperKey],
                            sender: { threadId: helperId, environmentId: home, name: "Helper" },
                            members: [
                              { threadId: helperId, environmentId: home, name: "Helper" },
                              { threadId: churchId, environmentId: home, name: "Acme" },
                            ],
                            messageId: "grpmsg_other_steered",
                            conversationId: "conv-other-ops",
                            authorityEnvironmentId: home,
                          } satisfies NukoBotGroupMeta,
                        },
                        // Remote Ops entry to test newer_message text containing "Unknown tool"
                        {
                          id: TurnItemId.make("ti-remote-quote"),
                          type: "notification" as const,
                          runId: null,
                          source: {
                            kind: "nuko_bot_group" as const,
                            groupId: "ops",
                            groupName: "Ops",
                            messageId: "grpmsg_remote_quote",
                            conversationId: "conv-remote-quote",
                            authorityEnvironmentId: mac,
                            sender: { threadId: nicoId, environmentId: mac, name: "Nico" },
                            members: [
                              { threadId: nicoId, environmentId: mac, name: "Nico" },
                              { threadId: churchId, environmentId: home, name: "Acme" },
                            ],
                          },
                        },
                      ]
                    : [],
                runs: [],
                messages: [],
              }),
          } as never),
          Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
            sendToThread: (_scope: unknown, input: { readonly threadId: ThreadId }) =>
              Effect.succeed({
                threadId: input.threadId,
                messageId: MessageId.make("m-delivered"),
                runId: RunId.make("r-delivered"),
                status: "running",
                delivery: "started",
              }),
          } as never),
          Layer.succeed(PeerForwarding.PeerForwarding, {
            links: () => Effect.succeed({ links: [{ environmentId: mac, label: "Mac" }] }),
            call: () =>
              Effect.fail({
                code: "newer_message",
                message:
                  'Newer message arrived after grpmsg_remote_quote (latest: grpmsg_remote_2).\n\n- [grpmsg_remote_2] Nico: Saw an "Unknown tool" error in staging logs.',
              }),
          } as never),
        );

        // Guarded reply to conv-intended MUST succeed and deliver to Nico (not get hijacked by conv-other-ops).
        const sent = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "Deploy looks good.",
          ifLatestMessageId: "grpmsg_intended_1",
        }).pipe(
          Effect.provide(envLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId, churchRunId),
          ),
        );
        assert.isTrue(sent.delivered.some((d) => d.bot === "Nico"));
        assert.isFalse(sent.delivered.some((d) => d.bot === "Helper"));

        // Remote newer_message whose quoted chat text contains "Unknown tool" MUST remain newer_message.
        const quotedConflict = yield* Effect.flip(
          nukoSendGroupMessage({
            mode: "steer",
            group: "Ops",
            message: "Checking remote logs",
            ifLatestMessageId: "grpmsg_remote_quote",
          }).pipe(
            Effect.provide(envLayer),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              localScopeFor(home, churchId, churchRunId),
            ),
          ),
        );
        assert.strictEqual(quotedConflict.code, "newer_message");
        assert.include(quotedConflict.message, "grpmsg_remote_2");

        // Explicitly replying to the steered group message (`grpmsg_other_steered`) MUST preserve
        // its loop guards (hop increments from 0 -> 1 and Helper is recorded, NOT re-woken).
        yield* cas.commitGroupMessage({
          conversationId: "conv-other-ops",
          groupId: "ops",
          groupName: "Ops",
          authorityEnvironmentId: home,
          callerKey: helperKey,
          memberKeys: [helperKey, churchKey],
          members: [
            { threadId: helperId, environmentId: home, name: "Helper" },
            { threadId: churchId, environmentId: home, name: "Acme" },
          ],
          requireMatchOnEmpty: false,
          messageId: "grpmsg_other_steered",
          senderName: "Helper",
          text: "Unrelated Ops chatter",
          createdAt: "2026-12-09T14:05:01.000Z",
        });

        const passiveRecordedByThread = new Map<ThreadId, Array<TurnItemId>>();
        const wokenThreads: Array<ThreadId> = [];
        const dedupEnvLayer = Layer.mergeAll(
          Layer.succeed(BotService.BotService, {
            otherBots: () => Effect.succeed([]),
          } as never),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
          } as never),
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(
                makeBotShell(
                  id,
                  id === churchId ? "Acme" : id === nicoId ? "Nico" : "Helper",
                  id === churchId ? churchRunId : null,
                ),
              ),
            getThreadRecords: (id: ThreadId) =>
              Effect.succeed({
                turnItems:
                  id === churchId
                    ? [
                        {
                          id: TurnItemId.make("ti-human-start-2"),
                          type: "user_message" as const,
                          runId: churchRunId,
                          text: "Reply to Helper in Ops",
                          startedAt: DateTime.makeUnsafe("2026-12-09T14:05:00.000Z"),
                        },
                        {
                          id: TurnItemId.make("ti-other-steered-2"),
                          type: "user_message" as const,
                          runId: churchRunId,
                          text: "Unrelated Ops chatter",
                          startedAt: DateTime.makeUnsafe("2026-12-09T14:05:01.000Z"),
                          nukoBotGroup: {
                            groupId: "ops",
                            groupName: "Ops",
                            hop: 1,
                            recentSpeakers: [helperKey],
                            sender: { threadId: helperId, environmentId: home, name: "Helper" },
                            members: [
                              { threadId: helperId, environmentId: home, name: "Helper" },
                              { threadId: churchId, environmentId: home, name: "Acme" },
                            ],
                            messageId: "grpmsg_other_steered",
                            conversationId: "conv-other-ops",
                            authorityEnvironmentId: home,
                          } satisfies NukoBotGroupMeta,
                        },
                      ]
                    : (passiveRecordedByThread.get(id) ?? []).map((turnItemId) => ({
                        id: turnItemId,
                        type: "notification" as const,
                        runId: null,
                      })),
                runs: [],
                messages: [],
              }),
            dispatch: (cmd: {
              readonly type: string;
              readonly threadId: ThreadId;
              readonly turnItemId?: TurnItemId;
            }) =>
              Effect.sync(() => {
                if (cmd.type === "nuko.bot-group.record" && cmd.turnItemId !== undefined) {
                  const list = passiveRecordedByThread.get(cmd.threadId) ?? [];
                  list.push(cmd.turnItemId);
                  passiveRecordedByThread.set(cmd.threadId, list);
                }
              }),
          } as never),
          Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
            sendToThread: (_scope: unknown, input: { readonly threadId: ThreadId }) =>
              Effect.sync(() => {
                wokenThreads.push(input.threadId);
                return {
                  threadId: input.threadId,
                  messageId: MessageId.make("m-woken"),
                  runId: RunId.make("r-woken"),
                  status: "running",
                  delivery: "started",
                };
              }),
          } as never),
        );

        const steerReply = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "Got it, thanks.",
          ifLatestMessageId: "grpmsg_other_steered",
          clientRequestId: "steer-dedup-1",
        }).pipe(
          Effect.provide(dedupEnvLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId, churchRunId),
          ),
        );
        assert.strictEqual(steerReply.hop, 2);
        assert.strictEqual(steerReply.delivered[0]?.delivery, "recorded");
        assert.strictEqual(wokenThreads.length, 0);

        // Retrying the exact same clientRequestId in a later ordinary turn (where Helper would
        // otherwise be selected for wake) MUST deduplicate against Helper's passive record and NOT wake Helper.
        const retryInOrdinaryTurn = yield* nukoSendGroupMessage({
          mode: "steer",
          group: "Ops",
          message: "Got it, thanks.",
          ifLatestMessageId: "grpmsg_other_steered",
          clientRequestId: "steer-dedup-1",
        }).pipe(
          Effect.provide(dedupEnvLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            localScopeFor(home, churchId, null),
          ),
        );
        assert.strictEqual(retryInOrdinaryTurn.messageId, steerReply.messageId);
        assert.strictEqual(wokenThreads.length, 0);
      }).pipe(Effect.provide(BotChatCas.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
  );
});
