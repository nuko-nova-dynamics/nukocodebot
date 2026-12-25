import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_BOT_CHAT_WS_METHODS } from "@t3tools/contracts/nuko/botChat";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import { NukoBotToolsService } from "../botTools/tag.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { nukoBotChatRpcHandlers } from "./rpc.ts";

const tested = [
  NUKO_BOT_CHAT_WS_METHODS.addToolSecret,
  NUKO_BOT_CHAT_WS_METHODS.tryToolAgain,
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

it.effect("lists every Bot's waiting proposals to a reader", () =>
  Effect.gen(function* () {
    const other = ThreadId.make("bot:idle");
    const chat = {
      proposalsWaiting: Stream.make([
        { botThreadId: threadId, proposalId: "p1", createdAt: "2026-11-01T08:00:00.000Z" },
        { botThreadId: other, proposalId: "p2", createdAt: "2026-11-01T09:00:00.000Z" },
        { botThreadId: threadId, proposalId: "p3", createdAt: "2026-11-01T10:00:00.000Z" },
      ]),
    } as unknown as NukoBotChat["Service"];
    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession).pipe(
      Effect.provideService(NukoBotChat, chat),
    );
    const reader = yield* makeRpcClient([AuthOrchestrationReadScope], handlers);
    const waiting = Option.getOrThrow(
      yield* Stream.runHead(reader[NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting]({})),
    );

    // Older apps still read `suggestions`, so it stays on the wire, empty.
    expect(waiting).toEqual([
      {
        threadId: other,
        proposals: [{ proposalId: "p2", createdAt: "2026-11-01T09:00:00.000Z" }],
        suggestions: [],
      },
      {
        threadId,
        proposals: [
          { proposalId: "p1", createdAt: "2026-11-01T08:00:00.000Z" },
          { proposalId: "p3", createdAt: "2026-11-01T10:00:00.000Z" },
        ],
        suggestions: [],
      },
    ]);
  }).pipe(Effect.scoped),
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
