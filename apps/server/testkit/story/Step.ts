import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause"; // nuko:
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect"; // nuko:
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope"; // nuko:
import type * as SqlClient from "effect/sql/SqlClient"; // nuko:

import type * as EffectOutbox from "../../src/orchestration-v2/EffectOutbox.ts"; // nuko:
import type * as EventSink from "../../src/orchestration-v2/EventSink.ts"; // nuko:
import type * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../../src/orchestration-v2/ProjectionStore.ts"; // nuko:
import type * as ProviderSessionManager from "../../src/orchestration-v2/ProviderSessionManager.ts"; // nuko:
import type * as ThreadManagementService from "../../src/orchestration-v2/ThreadManagementService.ts";
import type { CallMatcher, CallOutcome, Calls, PendingCall } from "./Calls.ts"; // nuko: PendingCall
import { summarize } from "./Match.ts";
import { type ProviderEventBuilder, ProviderEvents } from "./ProviderEvents.ts";
import { StepFailed } from "./Report.ts"; // nuko:
import {
  type CallReply,
  type CallView,
  makeProviderOps,
  type ProviderOp,
  type ProviderOpName,
  type ProviderOps,
} from "./ProviderOps.ts";
import { type CommandBuilder, Thread } from "./ThreadCommands.ts";

export type RunStatusSpec = OrchestrationV2Run["status"] | `${OrchestrationV2Run["status"]}:held`;

export type RejectionTag = Orchestrator.OrchestratorV2Error["_tag"];

/** The story's own server, for a step that calls it the way a tool or a service does. */
export type StoryServices = // nuko:
  | EffectOutbox.EffectOutboxV2 // nuko:
  | EventSink.EventSinkV2
  | Orchestrator.OrchestratorV2
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2 // nuko:
  | SqlClient.SqlClient
  | ThreadManagementService.ThreadManagementService;

/** The running story, for a step that picks each next step from what the server just did. */
export interface LiveStory {
  // nuko:
  /** Plays steps in order; a command the server refuses fails here instead of ending the story. */
  readonly play: (...steps: ReadonlyArray<Steps>) => Effect.Effect<void, StepFailed, Scope.Scope>;
  readonly pending: () => ReadonlyArray<PendingCall>;
  readonly projection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, StepFailed>;
}

export type Step =
  | {
      // nuko:
      readonly _tag: "Drive";
      readonly label: string;
      readonly drive: (story: LiveStory) => Effect.Effect<void, StepFailed, Scope.Scope>;
    }
  | {
      // nuko:
      readonly _tag: "Perform";
      readonly label: string;
      readonly effect: Effect.Effect<void, StepFailed, StoryServices>;
    }
  | {
      readonly _tag: "When";
      readonly commands: ReadonlyArray<CommandBuilder>;
      readonly beforeEffects?: ProviderEventBuilder;
    }
  | { readonly _tag: "Rejected"; readonly errorTag: RejectionTag; readonly message?: RegExp }
  | { readonly _tag: "Call"; readonly op: ProviderOp; readonly args?: unknown }
  | {
      readonly _tag: "Answer";
      readonly op: ProviderOp;
      readonly summary: string;
      readonly answer: (calls: Calls) => Effect.Effect<void, StepFailed>;
    }
  | { readonly _tag: "Emit"; readonly event: ProviderEventBuilder }
  | {
      readonly _tag: "Projection";
      readonly threadId: ThreadId;
      readonly check: (projection: OrchestrationV2ThreadProjection) => void;
    }
  | {
      readonly _tag: "Shell";
      readonly threadId: ThreadId;
      readonly check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void;
    }
  | {
      readonly _tag: "Events";
      readonly threadId: ThreadId;
      readonly check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void;
    }
  | {
      readonly _tag: "Runs";
      readonly threadId: ThreadId;
      readonly expected: ReadonlyArray<RunStatusSpec>;
    }
  | { readonly _tag: "Absent"; readonly threadId: ThreadId }
  | {
      readonly _tag: "BrowserFocus";
      readonly threadId: ThreadId;
      readonly expected: boolean;
    }
  | { readonly _tag: "TurnReached"; readonly threadId: ThreadId; readonly text: RegExp } // nuko:
  | { readonly _tag: "ResumeQueuedRuns" }
  | { readonly _tag: "Advance"; readonly by: Duration.Input }
  | {
      readonly _tag: "Reconcile";
      readonly trigger: "startup" | "shutdown";
      readonly abortInFlightCalls: boolean;
    };

/** Story steps may be grouped; the runner flattens groups so reports point at the inner step. */
export type Steps = Step | ReadonlyArray<Step>;

/** Operation tokens that match a call on any provider instance. */
export const anyProvider = makeProviderOps();

export const when = (...commands: readonly [CommandBuilder, ...Array<CommandBuilder>]): Step => ({
  _tag: "When",
  commands,
});

/** Runs `effect` against the story's server, then everything it set off. */
export const perform = <A, E>(label: string, effect: Effect.Effect<A, E, StoryServices>): Step => ({
  // nuko:
  _tag: "Perform",
  label,
  effect: effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => Effect.fail(new StepFailed({ message: Cause.pretty(cause) }))),
  ),
});

/** Hands the running story to `drive`. */
export const drive = (
  label: string,
  drive: (story: LiveStory) => Effect.Effect<void, StepFailed, Scope.Scope>,
): Step => ({ _tag: "Drive", label, drive }); // nuko:

/** Emits `event` after `command` commits and before any effect it queued, such as a turn start, runs. */
export const whenBeforeEffects = (command: CommandBuilder, event: ProviderEventBuilder): Step => ({
  _tag: "When",
  commands: [command],
  beforeEffects: event,
});

/** Dispatch errors only differ by cause, so they need a message pattern. */
export function rejected(errorTag: "OrchestratorDispatchError", message: RegExp): Step;
export function rejected(
  errorTag: Exclude<RejectionTag, "OrchestratorDispatchError">,
  message?: RegExp,
): Step;
export function rejected(errorTag: RejectionTag, message?: RegExp): Step {
  return { _tag: "Rejected", errorTag, ...(message === undefined ? {} : { message }) };
}

/** Checks that an unchecked pending call matches; only checked calls can be answered. */
export const call = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  args?: CallMatcher<Name>,
): Step => ({ _tag: "Call", op, ...(args === undefined ? {} : { args }) });

/** Names one call of `op`, for answering concurrent calls out of order. */
export const tag = <Name extends ProviderOpName>(
  name: string,
  op: ProviderOp<Name>,
): ProviderOp<Name> => ({ ...op, tag: name });

const answer = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  summary: string,
  outcome: CallOutcome<Name>,
): Step => ({ _tag: "Answer", op, summary, answer: (calls) => calls.answer(op, outcome) });

export const succeed = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  reply?: CallReply<Name>,
): Step => answer(op, reply === undefined ? "ok" : summarize(reply), () => Exit.succeed(reply));

export const fail = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  error:
    | ProviderAdapter.ProviderAdapterError
    | ((call: CallView<Name>) => ProviderAdapter.ProviderAdapterError),
): Step =>
  answer(op, "fail", (view) => Exit.fail(typeof error === "function" ? error(view) : error));

export const emit = (event: ProviderEventBuilder): Step => ({ _tag: "Emit", event });

export const projection = (
  threadId: ThreadId,
  check: (projection: OrchestrationV2ThreadProjection) => void,
): Step => ({ _tag: "Projection", threadId, check });

/** What the active shell index says about a thread, or null when the index omits it. */
export type ShellIndexView = { readonly mayBeLive: boolean };

/** The thread's shell row as thread lists read it from storage, with its active index entry. */
export const shell = (
  threadId: ThreadId,
  check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void,
): Step => ({ _tag: "Shell", threadId, check });

export const events = (
  threadId: ThreadId,
  check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void,
): Step => ({ _tag: "Events", threadId, check });

export const runs = (threadId: ThreadId, expected: ReadonlyArray<RunStatusSpec>): Step => ({
  _tag: "Runs",
  threadId,
  expected,
});

export const absent = (threadId: ThreadId): Step => ({ _tag: "Absent", threadId });

export const browserFocus = (threadId: ThreadId, expected: boolean): Step => ({
  _tag: "BrowserFocus",
  threadId,
  expected,
});

export const resumeQueuedRuns = (): Step => ({ _tag: "ResumeQueuedRuns" });

export const advance = (by: Duration.Input): Step => ({ _tag: "Advance", by });

/** `abortInFlightCalls` models a process death: in-flight provider calls never return. */
export const reconcile = (
  trigger: "startup" | "shutdown" = "startup",
  options: { readonly abortInFlightCalls?: boolean } = {},
): Step => ({
  _tag: "Reconcile",
  trigger,
  abortInFlightCalls: options.abortInFlightCalls === true,
});

/** The provider receives a turn on `threadId`, accepts it, and reports it running. */
export const turnStarts = (
  threadId: ThreadId,
  text?: string | RegExp,
  options: { readonly provider?: ProviderOps; readonly model?: string } = {},
): ReadonlyArray<Step> => {
  const { startTurn } = options.provider ?? anyProvider;
  return [
    call(startTurn, {
      threadId,
      ...(text === undefined ? {} : { text }),
      ...(options.model === undefined ? {} : { model: options.model }),
    }),
    succeed(startTurn),
    emit(ProviderEvents.turnRunning(threadId)),
  ];
};

/** The running turn takes the message sent into it. nuko: */
export const steerTaken = (threadId: ThreadId): ReadonlyArray<Step> => [
  call(anyProvider.steerTurn, { threadId }),
  succeed(anyProvider.steerTurn),
  emit(ProviderEvents.steerUpdated(threadId, { status: "completed" })),
];

/** `turnStarts` for the turn that matches `text`; turns queued before it end without a word. */
export const turnReached = (threadId: ThreadId, text: RegExp): Step => ({
  // nuko:
  _tag: "TurnReached",
  threadId,
  text,
});

/** The provider receives an interrupt for `threadId`'s turn, accepts it, and confirms it. */
export const turnInterrupts = (
  threadId: ThreadId,
  options: { readonly provider?: ProviderOps } = {},
): ReadonlyArray<Step> => {
  const { interruptTurn } = options.provider ?? anyProvider;
  return [
    call(interruptTurn, { threadId }),
    succeed(interruptTurn),
    emit(ProviderEvents.turnInterrupted(threadId)),
  ];
};

/** Creates `threadId` and leaves its first turn running. */
export const runningTurn = (threadId: ThreadId, prompt: string): ReadonlyArray<Step> => [
  when(Thread.create(threadId)),
  when(Thread.send(threadId, prompt)),
  ...turnStarts(threadId, prompt),
];
