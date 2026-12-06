import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** Three-way lookup result keeping read failures distinct from confirmed absence. */
export type ReadOutcome<A, E = unknown> =
  | { readonly _tag: "present"; readonly value: A }
  | { readonly _tag: "absent" }
  | { readonly _tag: "unreadable"; readonly error?: E | undefined };

export const present = <A>(value: A): ReadOutcome<A, never> => ({ _tag: "present", value });
export const absent: ReadOutcome<never, never> = { _tag: "absent" };
export const unreadable = <E = never>(error?: E): ReadOutcome<never, E> =>
  error === undefined ? { _tag: "unreadable" } : { _tag: "unreadable", error };

export interface ReadOutcomeOptions<E, R2 = never> {
  readonly retries?: number;
  readonly onUnreadable?: (error: E) => Effect.Effect<void, never, R2>;
}

const finalize = <A, E, R, R2>(
  effect: Effect.Effect<ReadOutcome<A, E>, E, R>,
  options?: ReadOutcomeOptions<E, R2>,
): Effect.Effect<ReadOutcome<A, E>, never, R | R2> => {
  const retried =
    options?.retries !== undefined && options.retries > 0
      ? Effect.retry(effect, { times: options.retries })
      : effect;
  return retried.pipe(
    Effect.catch((error) =>
      options?.onUnreadable !== undefined
        ? options.onUnreadable(error).pipe(Effect.as(unreadable(error)))
        : Effect.succeed(unreadable(error)),
    ),
  );
};

export const fromNullable = <A, E, R, R2 = never>(
  effect: Effect.Effect<A | null | undefined, E, R>,
  options?: ReadOutcomeOptions<E, R2>,
): Effect.Effect<ReadOutcome<A, E>, never, R | R2> =>
  finalize(
    Effect.map(effect, (value) => (value == null ? absent : present(value))),
    options,
  );

export const fromOption = <A, E, R, R2 = never>(
  effect: Effect.Effect<Option.Option<A>, E, R>,
  options?: ReadOutcomeOptions<E, R2>,
): Effect.Effect<ReadOutcome<A, E>, never, R | R2> =>
  finalize(Effect.map(effect, Option.match({ onNone: () => absent, onSome: present })), options);

export const fromNotFound = <A, E, R, R2 = never>(
  effect: Effect.Effect<A, E, R>,
  isAbsent: (error: E) => boolean,
  options?: ReadOutcomeOptions<E, R2>,
): Effect.Effect<ReadOutcome<A, E>, never, R | R2> =>
  finalize(
    effect.pipe(
      Effect.map(present),
      Effect.catchIf(isAbsent, () => Effect.succeed(absent)),
    ),
    options,
  );

/** Matches Effect PlatformError (NotFound / ENOTDIR) and Node ErrnoException (ENOENT / ENOTDIR). */
export const isFsAbsent = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return true;
  if ("reason" in error && typeof error.reason === "object" && error.reason !== null) {
    const reason = error.reason as { readonly _tag?: unknown; readonly cause?: unknown };
    if (reason._tag === "NotFound") return true;
    return isFsAbsent(reason.cause);
  }
  return false;
};
