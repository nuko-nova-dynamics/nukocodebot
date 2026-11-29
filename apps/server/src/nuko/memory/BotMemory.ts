import { type ThreadBotConfig, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { BankDenied, banksForBot, invalidBanks, isChiefBot } from "./banks.ts";
import type { MemorySettings } from "./config.ts";
import { type MemoryEngine, mergeRecalls, type RecallResult, type RecallScope } from "./engines.ts";
import { hindsightEngine, type MemoryUnavailable, retain } from "./hindsight.ts";
import { honchoEngine } from "./honcho.ts";

type MemoryError = BankDenied | MemoryUnavailable;

/** The chief's search can span every Bot: one deadline, a few requests at a time. */
const EXPLICIT_BUDGET = { timeoutMs: 10_000, concurrency: 6, maxTokens: 600, limit: 10 };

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

export function memoryEngines(settings: MemorySettings): MemoryEngine[] {
  return [
    ...(settings.hindsight === undefined ? [] : [hindsightEngine(settings.hindsight)]),
    ...(settings.honcho === undefined ? [] : [honchoEngine(settings.honcho)]),
  ];
}

export function make(
  settings: MemorySettings,
  findBotConfig: (
    threadId: ThreadId,
    includeArchived?: boolean,
  ) => Effect.Effect<ThreadBotConfig | undefined>,
  options: {
    /** Live Bots, for the chief's search of every Bot's memory. */
    readonly listBots?: () => Effect.Effect<ReadonlyArray<ThreadId>>;
    readonly isChief?: (config: ThreadBotConfig) => boolean;
  } = {},
): BotMemory["Service"] {
  const { hindsight } = settings;
  const engines = memoryEngines(settings);
  const isChief = options.isChief ?? isChiefBot;
  const listBots = options.listBots ?? (() => Effect.succeed([]));

  const authorize = Effect.fn("BotMemory.authorize")(function* (caller: ThreadId) {
    const bot = yield* findBotConfig(caller);
    if (bot === undefined) {
      return yield* new BankDenied({ message: "Only an active bot can use bot memory." });
    }
    if (hindsight !== undefined && banksForBot(hindsight, caller) === undefined) {
      return yield* invalidBanks;
    }
    return bot;
  });

  const hindsightBanks = Effect.fn("BotMemory.hindsightBanks")(function* (caller: ThreadId) {
    if (hindsight === undefined) {
      return yield* new BankDenied({ message: "Hindsight memory is not configured." });
    }
    const banks = banksForBot(hindsight, caller);
    if (banks === undefined) return yield* invalidBanks;
    return { config: hindsight, ...banks };
  });

  const scopeFor = Effect.fn("BotMemory.scope")(function* (
    caller: ThreadId,
    bot: ThreadBotConfig,
    otherBot: ThreadId | undefined,
  ) {
    if (otherBot === undefined || otherBot === caller) {
      if (!isChief(bot)) return { caller, own: [caller], shared: true, archives: true };
      // The chief's full memory: every Bot's own memory, the shared memory, and every engine.
      const live = yield* listBots();
      const mapped = [...(hindsight?.bots.keys() ?? [])].map((id) => ThreadId.make(id));
      const own = [...new Set([caller, ...live, ...mapped])];
      return { caller, own, shared: true, archives: true };
    }
    const denied = new BankDenied({ message: "You cannot search that bot's memory bank." });
    if (!isChief(bot)) return yield* denied;
    if (!hindsight?.bots.has(otherBot) && !(yield* findBotConfig(otherBot, true))) {
      return yield* denied;
    }
    // Each engine decides what it holds for that Bot.
    return { caller, own: [otherBot], shared: false, archives: false };
  });

  const recall = Effect.fn("BotMemory.recall")(function* (
    caller: ThreadId,
    query: string,
    otherBot?: ThreadId,
  ) {
    const bot = yield* authorize(caller);
    const scope: RecallScope = yield* scopeFor(caller, bot, otherBot);
    const recalls = yield* Effect.forEach(
      engines,
      (engine) => engine.recall(scope, query, EXPLICIT_BUDGET),
      { concurrency: "unbounded" },
    );
    return mergeRecalls(recalls);
  });

  const remember = Effect.fn("BotMemory.remember")(function* (caller: ThreadId, text: string) {
    yield* authorize(caller);
    const { config, own } = yield* hindsightBanks(caller);
    if (own === undefined) {
      return yield* new BankDenied({ message: "This bot has no memory bank assigned." });
    }
    yield* retain(config, own, text);
  });

  const share = Effect.fn("BotMemory.share")(function* (caller: ThreadId, text: string) {
    yield* authorize(caller);
    const { config, shared } = yield* hindsightBanks(caller);
    if (shared === undefined) {
      return yield* new BankDenied({ message: "No shared memory bank is configured." });
    }
    yield* retain(config, shared, text);
  });

  return BotMemory.of({ recall, remember, share });
}

export function layer(settings: MemorySettings) {
  return Layer.effect(
    BotMemory,
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      return make(
        settings,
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
        {
          listBots: () =>
            projection.listBots().pipe(
              Effect.map((bots) => bots.map(({ threadId }) => threadId)),
              Effect.orElseSucceed(() => []),
            ),
        },
      );
    }),
  );
}
