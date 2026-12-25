import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

/** A statement that runs, or work that waits for a connection, this long is logged. */
export const SlowDatabaseMs = Context.Reference<number>(
  "@t3tools/shared/nukoSlowDatabase/SlowDatabaseMs",
  { defaultValue: () => 3_000 },
);

const REPEAT_MS = 10 * 60_000;
const loggedAt = new Map<string, number>();

type AnyFiber = Fiber.Fiber<unknown, unknown>;

const callerPath = (fiber: AnyFiber): string => {
  const names: string[] = [];
  let span: Tracer.AnySpan | undefined = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  while (span?._tag === "Span" && names.length < 8) {
    if (span.name !== "sqlite" && span.name !== "sql.transaction") names.push(span.name);
    span = Option.getOrUndefined(span.parent);
  }
  return names.join(" < ") || "untraced";
};

const warnOnce = (fiber: AnyFiber, key: string, message: string, details: object) => {
  const now = Context.get(fiber.context, Clock.Clock).currentTimeMillisUnsafe();
  for (const [logged, at] of loggedAt) if (now - at >= REPEAT_MS) loggedAt.delete(logged);
  if (loggedAt.has(key)) return;
  loggedAt.set(key, now);
  Effect.runForkWith(fiber.context)(Effect.logWarning(message, details));
};

/** `behind`: who held the writer. Without a holder, a writer wait is a reader that failed to start. */
export const logSlowWait = (
  fiber: AnyFiber,
  wait: { readonly connection: "writer" | "reader"; readonly lockWaitMs: number },
  behind: string | undefined,
) => {
  if (wait.lockWaitMs < Context.get(fiber.context, SlowDatabaseMs)) return;
  if (wait.connection === "writer" && behind === undefined) return;
  const caller = callerPath(fiber);
  warnOnce(fiber, `waited:${caller}`, "Waited for the database", {
    caller,
    ms: Math.round(wait.lockWaitMs),
    connection: wait.connection,
    behind,
  });
};

export const logSlowStatement = <A, E, R>(
  fiber: AnyFiber,
  connection: "writer" | "reader",
  input: { readonly sql: string } | { readonly batch: ReadonlyArray<{ readonly sql: string }> },
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const clock = Context.get(fiber.context, Clock.Clock);
  const start = clock.monotonicTimeNanosUnsafe();
  return Effect.onExit(effect, () =>
    Effect.sync(() => {
      const ms = Number(clock.monotonicTimeNanosUnsafe() - start) / 1e6;
      if (ms < Context.get(fiber.context, SlowDatabaseMs)) return;
      const statements = "sql" in input ? [input.sql] : input.batch.map(({ sql }) => sql);
      const statement = [...new Set(statements)]
        .join("; ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 600);
      warnOnce(fiber, `ran:${statement}`, "Slow database statement", {
        statement,
        ms: Math.round(ms),
        connection,
        caller: callerPath(fiber),
      });
    }),
  );
};
