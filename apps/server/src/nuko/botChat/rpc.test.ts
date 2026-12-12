import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  AuthProvidersManageScope,
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoProposalsWaiting,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as BotService from "../../bots/BotService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { NukoBotToolsService } from "../botTools/tag.ts";
import * as ProposalService from "../proposals/ProposalService.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { nukoBotChatRpcHandlers } from "./rpc.ts";

const tested = [
  NUKO_BOT_CHAT_WS_METHODS.addToolSecret,
  NUKO_BOT_CHAT_WS_METHODS.tryToolAgain,
  NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals,
  NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal,
  NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal,
  NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting,
] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
      !(tested as ReadonlyArray<string>).includes(tag),
  ),
);
const threadId = ThreadId.make("bot:nico");
const secret = "sk-live-never-echo-0123456789";

const makeRpcClient = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  handlers: Effect.Success<ReturnType<typeof nukoBotChatRpcHandlers>>,
) =>
  RpcTest.makeClient(group).pipe(
    Effect.provide(
      Layer.mergeAll(
        group.toLayerHandler(
          NUKO_BOT_CHAT_WS_METHODS.addToolSecret,
          handlers[NUKO_BOT_CHAT_WS_METHODS.addToolSecret],
        ),
        group.toLayerHandler(
          NUKO_BOT_CHAT_WS_METHODS.tryToolAgain,
          handlers[NUKO_BOT_CHAT_WS_METHODS.tryToolAgain],
        ),
        group.toLayerHandler(
          NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals,
          handlers[NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals],
        ),
        group.toLayerHandler(
          NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal,
          handlers[NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal],
        ),
        group.toLayerHandler(
          NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal,
          handlers[NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal],
        ),
        group.toLayerHandler(
          NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting,
          handlers[NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting],
        ),
        RpcAuthorization.layer(scopes),
      ),
    ),
  );

/** A client whose session holds `scopes`, and what reached the Bot tools service. */
const clientWith = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Effect.gen(function* () {
    const saved: Array<{ name: string; value: string }> = [];
    const retried: Array<[string, string]> = [];
    const service = {
      addSecret: (_threadId: ThreadId, name: string, value: Redacted.Redacted<string>) =>
        Effect.sync(() => saved.push({ name, value: Redacted.value(value) })),
      tryAgain: (bot: ThreadId, name: string) => Effect.sync(() => retried.push([bot, name])),
    } as unknown as NukoBotToolsService["Service"];
    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession).pipe(
      Effect.provideService(NukoBotToolsService, service),
    );
    const client = yield* makeRpcClient(scopes, handlers);
    return { client, saved, retried };
  });

it.effect("saves a Bot's secret only for a session that may name secrets", () =>
  Effect.gen(function* () {
    const input = { threadId, name: "LINEAR_TOKEN", value: Redacted.make(secret) };
    const operator = yield* clientWith([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    expect(
      yield* operator.client[NUKO_BOT_CHAT_WS_METHODS.addToolSecret](input).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthProvidersManageScope,
    });
    expect(operator.saved).toEqual([]);

    const manager = yield* clientWith([AuthOrchestrationReadScope, AuthProvidersManageScope]);
    yield* manager.client[NUKO_BOT_CHAT_WS_METHODS.addToolSecret](input);
    expect(manager.saved).toEqual([{ name: "LINEAR_TOKEN", value: secret }]);
    expect(String(input.value)).not.toContain(secret);
  }).pipe(Effect.scoped),
);

it.effect("tries a Bot's tool again for a session that operates threads", () =>
  Effect.gen(function* () {
    const reader = yield* clientWith([AuthOrchestrationReadScope]);
    expect(
      yield* reader.client[NUKO_BOT_CHAT_WS_METHODS.tryToolAgain]({
        threadId,
        name: "github",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });

    const operator = yield* clientWith([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    yield* operator.client[NUKO_BOT_CHAT_WS_METHODS.tryToolAgain]({ threadId, name: "github" });
    expect(operator.retried).toEqual([[threadId, "github"]]);
  }).pipe(Effect.scoped),
);

it.effect("lists and decides proactive proposals with read and operate scopes", () =>
  Effect.gen(function* () {
    const proposals = yield* ProposalService.ProposalService;
    const queued = yield* proposals.propose({
      botThreadId: threadId,
      dedupKey: "nightly-pr-digest",
      title: "Nightly PR digest",
      rationale: "You asked about PRs three evenings in a row.",
      proposedAction: "Create a 19:00 routine.",
    });

    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession);
    const reader = yield* makeRpcClient([AuthOrchestrationReadScope], handlers);
    const initial = yield* Stream.runHead(
      reader[NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals]({ threadId }),
    );
    expect(Option.isSome(initial)).toBe(true);
    expect(Option.getOrThrow(initial).proposals).toHaveLength(1);
    expect(Option.getOrThrow(initial).proposals[0]?.dedupKey).toBe("nightly-pr-digest");
    expect(Option.getOrThrow(initial).truncated).toBe(false);

    // Subscribing receives new proposals live while the chat stays open.
    const liveFiber = yield* Stream.take(
      reader[NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals]({
        threadId,
        includeDecided: true,
      }),
      2,
    ).pipe(Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    const second = yield* proposals.propose({
      botThreadId: threadId,
      dedupKey: "weekly-deps-check",
      title: "Weekly dependency check",
      rationale: "Keep deps fresh.",
      proposedAction: "Create weekly routine.",
    });
    const snapshots = yield* Fiber.join(liveFiber);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.proposals.some((row) => row.proposalId === second.proposalId)).toBe(true);

    // Read-only session cannot decide a proposal.
    expect(
      yield* reader[NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal]({
        threadId,
        proposalId: queued.proposalId,
        decision: "dismiss",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });

    // Operator session can dismiss -> permanently suppresses dedupKey.
    const operator = yield* makeRpcClient(
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      handlers,
    );
    const decided = yield* operator[NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal]({
      threadId,
      proposalId: queued.proposalId,
      decision: "dismiss",
    });
    expect(decided.proposals.some((row) => row.proposalId === queued.proposalId)).toBe(false);
    const all = Option.getOrThrow(
      yield* Stream.runHead(
        reader[NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals]({
          threadId,
          includeDecided: true,
        }),
      ),
    );
    expect(all.proposals.find((row) => row.proposalId === queued.proposalId)?.state).toBe(
      "dismissed",
    );
    const lookedUp = yield* reader[NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal]({
      threadId,
      proposalId: queued.proposalId,
    });
    expect(lookedUp.proposal?.state).toBe("dismissed");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ProposalService.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.mock(BotService.BotService)({ isBot: (id) => Effect.succeed(id === threadId) }),
      ),
    ),
  ),
);

it.effect("lists every Bot's waiting proposals and suggestions to a reader, until decided", () =>
  Effect.gen(function* () {
    const proposals = yield* ProposalService.ProposalService;
    const idle = ThreadId.make("bot:idle");
    const queued = yield* proposals.propose({
      botThreadId: idle,
      dedupKey: "nightly-pr-digest",
      title: "Nightly PR digest",
      rationale: "You asked about PRs three evenings in a row.",
      proposedAction: "Create a 19:00 routine.",
    });
    // The other Bot has only a change to its instructions waiting.
    const chat = {
      proposalsWaiting: Stream.make([
        { botThreadId: threadId, proposalId: "p1", createdAt: "2026-11-01T08:00:00.000Z" },
      ]),
    } as unknown as NukoBotChat["Service"];
    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession).pipe(
      Effect.provideService(NukoBotChat, chat),
    );
    const reader = yield* makeRpcClient([AuthOrchestrationReadScope], handlers);
    const updates = yield* Queue.unbounded<ReadonlyArray<NukoProposalsWaiting>>();
    yield* reader[NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting]({}).pipe(
      Stream.runForEach((update) => Queue.offer(updates, update)),
      Effect.forkScoped,
    );
    const first = yield* Queue.take(updates);
    yield* proposals.dismiss(idle, queued.proposalId);
    const second = yield* Queue.take(updates);

    expect(first).toEqual([
      {
        threadId: idle,
        proposals: [],
        suggestions: [{ proposalId: queued.proposalId, createdAt: expect.any(String) }],
      },
      {
        threadId,
        proposals: [{ proposalId: "p1", createdAt: "2026-11-01T08:00:00.000Z" }],
        suggestions: [],
      },
    ]);
    // Dismissed, the suggestion leaves, and its Bot with it.
    expect(second).toEqual([first[1]]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ProposalService.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(true) }),
      ),
    ),
  ),
);

// Codex round 3 on the rework: the live state lists 50 delivered cards, so an older one lost its
// answer; it reads its own state, and only from its own Bot's chat.
it.effect("reads one card's state for its own Bot only", () =>
  Effect.gen(function* () {
    const card = { questionId: "q-old", status: "answered", answer: { option: 1 } };
    const chat = {
      delivery: {
        find: (questionId: string) =>
          Effect.succeed(questionId === "q-old" ? { botThreadId: threadId } : null),
      },
      questionState: () => Effect.succeed(card),
    } as unknown as NukoBotChat["Service"];
    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession).pipe(
      Effect.provideService(NukoBotChat, chat),
    );
    const read = handlers[NUKO_BOT_CHAT_WS_METHODS.questionState];
    expect(yield* read({ threadId, questionId: "q-old" })).toEqual(card);
    expect(yield* read({ threadId: ThreadId.make("bot:other"), questionId: "q-old" })).toBeNull();
  }),
);
