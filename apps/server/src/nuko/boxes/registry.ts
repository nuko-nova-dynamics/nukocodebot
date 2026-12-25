import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

/**
 * The linked environments that are Nuko-managed instabox boxes, with their public URLs. Peer code
 * asks this synchronously before a call or a probe, so it lives in memory; the box controller loads
 * it from the ledger at start and keeps it current.
 */
export interface ManagedBoxEntry {
  readonly url: string;
  readonly generation: number;
}

const boxes = new Map<string, ManagedBoxEntry>();
let nextBoxGeneration = 0;

type ManagedBoxChangeListener = (environmentId?: string) => void;
let managedBoxChangeListener: ManagedBoxChangeListener | undefined;

export const setManagedBoxChangeListener = (listener: ManagedBoxChangeListener | undefined) => {
  managedBoxChangeListener = listener;
};

export const managedBoxes = {
  set: (environmentId: string, url: string) => {
    if (boxes.get(environmentId)?.url === url) return;
    boxes.set(environmentId, { url, generation: ++nextBoxGeneration });
    managedBoxChangeListener?.(environmentId);
  },
  delete: (environmentId: string) => {
    boxes.delete(environmentId);
    managedBoxChangeListener?.(environmentId);
  },
  clear: () => {
    boxes.clear();
    managedBoxChangeListener?.();
  },
};

const lastUse = new Map<string, number>();

/** A call from here reached the box: its owner's reader looks at it again soon. */
export const noteBoxUse = (environmentId: string, atMs: number) => {
  if (boxes.has(environmentId)) lastUse.set(environmentId, atMs);
};

/** Whether something here called the box after `sinceMs`. */
export const boxUsedSince = (environmentId: string, sinceMs: number) =>
  (lastUse.get(environmentId) ?? 0) > sinceMs;

let awakeBoxReadListener: ((environmentId: EnvironmentId) => Effect.Effect<void>) | undefined;

export const setAwakeBoxReadListener = (listener: typeof awakeBoxReadListener) => {
  awakeBoxReadListener = listener;
};
export const awakeBoxWasRead = (environmentId: EnvironmentId): Effect.Effect<void> =>
  awakeBoxReadListener?.(environmentId) ?? Effect.void;

/** Whether `environmentId` is a box this server made and still owns. */
export const isManagedBox = (environmentId: string) => boxes.has(environmentId);

/** The box's public URL, for waking it before a call. */
export const managedBoxEntry = (environmentId: string) => boxes.get(environmentId);

/**
 * instabox's port proxy answers 502 to a request that gets no response for about 21 seconds, so a
 * wait on a box thread returns well before that.
 */
export const BOX_WAIT_CAP_MS = 15_000;

/** A forwarded `t3_thread_wait`'s longest piece: shorter for a box. */
export const nukoBoxWaitCapMs = (environmentId: string, cap: number) =>
  isManagedBox(environmentId) ? Math.min(cap, BOX_WAIT_CAP_MS) : cap;

type ForwardedListener = (
  environmentId: string,
  tool: string,
  params: unknown,
  result: unknown,
) => Effect.Effect<void>;

let forwardedListener: ForwardedListener | undefined;

/** The box lifetime listens here while its layer runs. */
export const setBoxForwardedListener = (listener: ForwardedListener | undefined) => {
  forwardedListener = listener;
};

type SavedThreadLookup = (environmentId: string, threadId: string) => Effect.Effect<string | null>;

let savedThreadLookup: SavedThreadLookup | undefined;

export const setSavedThreadLookup = (lookup: SavedThreadLookup | undefined) => {
  savedThreadLookup = lookup;
};

const nameSavedThread = Effect.fn("Nuko.boxNameSavedThread")(function* (
  environmentId: string,
  params: unknown,
  failure: OrchestratorMcpFailure,
) {
  const { threadId } = (params ?? {}) as { readonly threadId?: unknown };
  if (
    savedThreadLookup === undefined ||
    typeof threadId !== "string" ||
    !failure.message.startsWith("This environment is not linked to ")
  )
    return yield* failure;
  const folder = yield* savedThreadLookup(environmentId, threadId);
  if (folder === null) return yield* failure;
  return yield* new OrchestratorMcpFailure({
    code: failure.code,
    message: `${failure.message} It was a cloud box that Nuko closed once its thread was done. The thread, with its final answer in the last items, is saved on this machine in ${folder}/thread.json.`,
  });
});

/** Tools that only read: they may reach a box while it is being deleted. */
const READ_ONLY_TOOLS = new Set([
  "t3_thread_read",
  "t3_thread_wait",
  "t3_thread_list",
  "list_thread_pull_requests",
]);
const closing = new Set<string>();
const inFlight = new Map<string, number>();

/**
 * A box entering its last steps (the final read, unlink, rm) takes no new work: a message sent
 * then would start a turn that the delete kills.
 */
export const boxClosing = {
  start: (environmentId: string) => void closing.add(environmentId),
  end: (environmentId: string) => void closing.delete(environmentId),
  /** Calls that can start work there and have not answered yet. */
  inFlight: (environmentId: string) => inFlight.get(environmentId) ?? 0,
};

const count = (environmentId: string, by: number) => {
  const next = (inFlight.get(environmentId) ?? 0) + by;
  if (next <= 0) inFlight.delete(environmentId);
  else inFlight.set(environmentId, next);
};

/**
 * Wraps a T3 tool this server forwards to a linked environment. For a managed box: refuses a
 * call that could start work while the box is being deleted, counts such calls while they run,
 * and tells the lifetime about the ones that succeed. Anything else passes through.
 */
export const nukoBoxForward = <A, R>(
  environmentId: string,
  tool: string,
  params: unknown,
  call: Effect.Effect<A, OrchestratorMcpFailure, R>,
): Effect.Effect<A, OrchestratorMcpFailure, R> => {
  const told = call.pipe(
    Effect.tap((result) => nukoBoxForwarded(environmentId, tool, params, result)),
  );
  if (tool === "t3_thread_read" || tool === "t3_thread_wait")
    return told.pipe(Effect.catch((failure) => nameSavedThread(environmentId, params, failure)));
  if (READ_ONLY_TOOLS.has(tool)) return told;
  // Checked when the call runs, with the count taken in the same step, and before the box is
  // known to be managed: a delete forgets that before it unlinks and removes the box.
  return Effect.acquireUseRelease(
    Effect.suspend(() => {
      if (closing.has(environmentId))
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "This box is being deleted (its thread finished), so it takes no new work. Launch a new thread instead.",
          }),
        );
      count(environmentId, 1);
      return Effect.void;
    }),
    () => told,
    () => Effect.sync(() => count(environmentId, -1)),
  );
};

/**
 * A T3 tool forwarded to a linked environment succeeded. For a managed box, the lifetime hears it
 * (a send starts a turn there, a settle is checked at once); for anything else, nothing happens.
 */
const nukoBoxForwarded = (
  environmentId: string,
  tool: string,
  params: unknown,
  result: unknown,
): Effect.Effect<void> =>
  forwardedListener === undefined || !isManagedBox(environmentId)
    ? Effect.void
    : forwardedListener(environmentId, tool, params, result);
