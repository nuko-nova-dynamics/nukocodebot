import type { ThreadBotConfig, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { BankDenied, banksForBot, invalidBanks, isChiefBot } from "./banks.ts";
import type { MemoryConfig } from "./config.ts";
import { type MemoryUnavailable, recallBanks, type RecallResult, retain } from "./hindsight.ts";

type MemoryError = BankDenied | MemoryUnavailable;

export class BotMemory extends Context.Service<
  BotMemory,
  {
    readonly recall: (
      caller: ThreadId,
      query: string,
      otherBot?: ThreadId,
    ) => Effect.Effect<RecallResult, BankDenied>;
    readonly remember: (caller: ThreadId, text: string) => Effect.Effect<void, MemoryError>;
    readonly share: (caller: ThreadId, text: string) => Effect.Effect<void, MemoryError>;
  }
>()("t3/nuko/memory/BotMemory") {}

export function make(
  config: MemoryConfig,
  findBotConfig: (
    threadId: ThreadId,
    includeArchived?: boolean,
  ) => Effect.Effect<ThreadBotConfig | undefined>,
  isChief = isChiefBot,
): BotMemory["Service"] {
  const authorize = Effect.fn("BotMemory.authorize")(function* (caller: ThreadId) {
    const bot = yield* findBotConfig(caller);
    if (bot === undefined) {
      return yield* new BankDenied({ message: "Only an active bot can use bot memory." });
    }
    const banks = banksForBot(config, caller);
    if (banks === undefined) return yield* invalidBanks;
    return { bot, banks };
  });

  const recall = Effect.fn("BotMemory.recall")(function* (
    caller: ThreadId,
    query: string,
    otherBot?: ThreadId,
  ) {
    const { bot, banks } = yield* authorize(caller);
    let selected = [banks.own, banks.shared, ...banks.archives];
    if (otherBot !== undefined && otherBot !== caller) {
      const denied = new BankDenied({ message: "You cannot search that bot's memory bank." });
      if (!isChief(bot)) return yield* denied;
      if (!config.bots.has(otherBot) && !(yield* findBotConfig(otherBot, true)))
        return yield* denied;
      const target = banksForBot(config, otherBot);
      if (target === undefined) return yield* invalidBanks;
      if (target.own === undefined) return yield* denied;
      selected = [target.own];
    }
    return yield* recallBanks(
      config,
      selected.filter((bank) => bank !== undefined),
      query,
      600,
      15_000,
    );
  });

  const remember = Effect.fn("BotMemory.remember")(function* (caller: ThreadId, text: string) {
    const { banks } = yield* authorize(caller);
    if (banks.own === undefined) {
      return yield* new BankDenied({ message: "This bot has no memory bank assigned." });
    }
    yield* retain(config, banks.own, text);
  });

  const share = Effect.fn("BotMemory.share")(function* (caller: ThreadId, text: string) {
    const { banks } = yield* authorize(caller);
    if (banks.shared === undefined) {
      return yield* new BankDenied({ message: "No shared memory bank is configured." });
    }
    yield* retain(config, banks.shared, text);
  });

  return BotMemory.of({ recall, remember, share });
}

export function layer(config: MemoryConfig) {
  return Layer.effect(
    BotMemory,
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      return make(
        config,
        Effect.fn("BotMemory.findBotConfig")(function* (
          threadId: ThreadId,
          includeArchived = false,
        ) {
          const thread = yield* projection
            .findThread(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          return thread?.deletedAt === null && (includeArchived || thread.archivedAt === null)
            ? (thread.botConfig ?? undefined)
            : undefined;
        }),
      );
    }),
  );
}
