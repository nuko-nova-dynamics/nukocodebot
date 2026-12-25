import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBotToolsNeedYou } from "@t3tools/contracts/nuko/botTools";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { NukoBotToolsService } from "./tag.ts";

/** What a Bot's count is worked out from: its saved names, provider and home project. */
const savedInputs = (event: OrchestrationV2DomainEvent) =>
  (event.type === "thread.created" ||
    event.type === "thread.metadata-updated" ||
    event.type === "thread.model-selection-updated" ||
    event.type === "thread.provider-switched") &&
  nukoIsBot(event.payload, true)
    ? JSON.stringify([
        event.payload.botConfig.tools ?? null,
        event.payload.modelSelection.instanceId,
        event.payload.botConfig.homeProject ?? null,
      ])
    : undefined;

/**
 * Keeps each Bot's `toolsNeedYou` in step with its tool statuses. One write per Bot at a time; a
 * change while it runs runs it once more, so the last write reads the latest statuses. Bots run
 * apart, so one slow lookup holds up no other Bot. A failed write tries once more from a fresh
 * read, and following events again recounts every Bot, since saves in the gap were missed.
 */
export const nukoFollowBotToolsNeedYou = Effect.fn("Nuko.followBotToolsNeedYou")(function* <
  EventError,
  DispatchError,
  BotsError,
>(input: {
  readonly service: Pick<
    NukoBotToolsService["Service"],
    "toolsNeedYouChanges" | "toolsNeedYouUpdate"
  >;
  readonly events: Stream.Stream<OrchestrationV2DomainEvent, EventError>;
  readonly bots: Effect.Effect<ReadonlyArray<ThreadId>, BotsError>;
  readonly dispatch: (command: {
    readonly type: "thread.metadata.update";
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly nukoBotChain: { readonly toolsNeedYou: NukoBotToolsNeedYou | null };
  }) => Effect.Effect<unknown, DispatchError>;
}): Effect.fn.Return<void, never, Scope.Scope> {
  const scope = yield* Effect.scope;
  // A Bot's entry: whether a change arrived while its write ran.
  const pending = new Map<ThreadId, boolean>();
  let writes = 0;
  const write = Effect.fn("Nuko.writeBotToolsNeedYou")(
    function* (threadId: ThreadId) {
      const update = yield* input.service.toolsNeedYouUpdate(threadId);
      if (Option.isNone(update)) return;
      const now = yield* DateTime.now;
      yield* input.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(
          `nuko-bot-tools-need-you:${threadId}:${DateTime.toEpochMillis(now)}:${(writes += 1)}`,
        ),
        threadId,
        nukoBotChain: { toolsNeedYou: update.value },
      });
    },
    (effect) =>
      effect.pipe(
        Effect.sandbox,
        Effect.retry({ times: 1, schedule: Schedule.spaced("2 seconds") }),
        Effect.ignoreCause({ log: true }),
      ),
  );
  const run = (threadId: ThreadId): Effect.Effect<void> =>
    write(threadId).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (pending.get(threadId) !== true) {
            pending.delete(threadId);
            return Effect.void;
          }
          pending.set(threadId, false);
          return run(threadId);
        }),
      ),
    );
  const schedule = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (pending.has(threadId)) {
        pending.set(threadId, true);
        return Effect.void;
      }
      pending.set(threadId, false);
      return Effect.forkIn(run(threadId), scope).pipe(Effect.asVoid);
    });
  const follow = <E>(stream: Stream.Stream<ThreadId, E>) =>
    Stream.runForEach(stream, schedule).pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("A Bot's tool statuses stopped updating; following again.", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- background follower: the event subscription must come back; the spaced retry runs until the service's scope closes
      Effect.retry(Schedule.spaced("1 second")),
      Effect.ignore,
    );
  // Each Bot's inputs as last seen, so progress lines and this follower's own writes recount nothing.
  const seen = new Map<ThreadId, string>();
  // Every (re)subscription recounts every Bot: the stream starts after the latest event, so an
  // idle Bot's saved names would otherwise wait for its next change, at start and after a gap.
  const botEvents = Stream.suspend(() => {
    seen.clear();
    const changes = input.events.pipe(
      Stream.filterMap((event) => {
        const inputs = savedInputs(event);
        if (inputs === undefined || seen.get(event.threadId) === inputs) return Result.failVoid;
        seen.set(event.threadId, inputs);
        return Result.succeed(event.threadId);
      }),
    );
    return Stream.merge(changes, Stream.fromIterableEffect(input.bots));
  });
  yield* Effect.forkIn(follow(botEvents), scope);
  yield* follow(input.service.toolsNeedYouChanges);
});
