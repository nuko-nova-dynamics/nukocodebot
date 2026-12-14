import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { nukoOwnerOr } from "./ownerValue.ts";

/** The list rides on every update of the Bot's thread, so it stays small. */
export const NUKO_BOT_GOALS_OPEN_MAX = 20;
/** Done and dropped goals kept for the owner and the Bot to see; older ones fall off. */
export const NUKO_BOT_GOALS_SETTLED_KEPT = 5;
export const NUKO_BOT_GOAL_TEXT_MAX_CHARS = 200;
export const NUKO_BOT_GOAL_CRITERIA_MAX_CHARS = 400;
const NUKO_BOT_GOAL_VERIFY_COMMAND_MAX_CHARS = 240;
export const NUKO_BOT_GOAL_WAITING_ON_MAX_CHARS = 200;

export const NukoBotGoalId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export const NukoBotGoalText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(NUKO_BOT_GOAL_TEXT_MAX_CHARS),
);
export const NukoBotGoalCriteria = TrimmedNonEmptyString.check(
  Schema.isMaxLength(NUKO_BOT_GOAL_CRITERIA_MAX_CHARS),
);
export const NukoBotGoalVerifyCommand = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0, {
    expected: "a non-blank verification command",
  }),
  Schema.isMaxLength(NUKO_BOT_GOAL_VERIFY_COMMAND_MAX_CHARS),
);
export const NukoBotGoalCadence = Schema.Literals(["manual", "heartbeat", "active"]);
export type NukoBotGoalCadence = typeof NukoBotGoalCadence.Type;
export const NukoBotGoalWaitingOn = TrimmedNonEmptyString.check(
  Schema.isMaxLength(NUKO_BOT_GOAL_WAITING_ON_MAX_CHARS),
);
export const NukoBotGoalPriority = Schema.Literals(["high", "normal", "low"]);
export type NukoBotGoalPriority = typeof NukoBotGoalPriority.Type;
/** `open` is still to do; `done` and `dropped` are settled and can be reopened. */
export const NukoBotGoalState = Schema.Literals(["open", "done", "dropped"]);
export type NukoBotGoalState = typeof NukoBotGoalState.Type;
/** The owner, on the Bot's page or in a turn his own message started, or the Bot on its own. */
export const NukoBotGoalSetter = nukoOwnerOr(["bot"]);
export type NukoBotGoalSetter = typeof NukoBotGoalSetter.Type;
const isCalendarDay = (day: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match === null) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && date >= 1 && date <= days;
};

/** A calendar day in the owner's time zone, such as 2026-12-05. */
export const NukoBotGoalDue = Schema.String.check(
  Schema.makeFilter(isCalendarDay, { expected: "a calendar day as YYYY-MM-DD" }),
);

const NukoBotGoalRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A standing goal: something the Bot works toward until it is done, not work already started. */
export const NukoBotGoal = Schema.Struct({
  id: NukoBotGoalId,
  text: NukoBotGoalText,
  priority: NukoBotGoalPriority,
  due: Schema.optional(NukoBotGoalDue),
  state: NukoBotGoalState,
  setBy: NukoBotGoalSetter,
  criteria: Schema.optional(NukoBotGoalCriteria),
  verifyCommand: Schema.optional(NukoBotGoalVerifyCommand),
  cadence: Schema.optional(NukoBotGoalCadence),
  waitingOn: Schema.optional(NukoBotGoalWaitingOn),
  /** Monotonic revision assigned by the server on each goal edit. */
  revision: Schema.optional(NukoBotGoalRevision),
  createdAt: IsoDateTime,
  changedAt: IsoDateTime,
});
export type NukoBotGoal = typeof NukoBotGoal.Type;

/** A change to one goal. Absent fields stay; null clears an optional field. */
export const NukoBotGoalChange = Schema.Struct({
  id: NukoBotGoalId,
  text: Schema.optional(NukoBotGoalText),
  priority: Schema.optional(NukoBotGoalPriority),
  due: Schema.optional(Schema.NullOr(NukoBotGoalDue)),
  state: Schema.optional(NukoBotGoalState),
  criteria: Schema.optional(Schema.NullOr(NukoBotGoalCriteria)),
  verifyCommand: Schema.optional(Schema.NullOr(NukoBotGoalVerifyCommand)),
  cadence: Schema.optional(Schema.NullOr(NukoBotGoalCadence)),
  waitingOn: Schema.optional(Schema.NullOr(NukoBotGoalWaitingOn)),
  /** Compare-and-swap guards so a stale UI cannot clear or overwrite a newer blocker. */
  expectedWaitingOn: Schema.optional(NukoBotGoalWaitingOn),
  expectedRevision: Schema.optional(NukoBotGoalRevision),
  changedAt: IsoDateTime,
});
export type NukoBotGoalChange = typeof NukoBotGoalChange.Type;

export interface NukoBotGoalsEdit {
  readonly add?: NukoBotGoal | undefined;
  readonly change?: NukoBotGoalChange | undefined;
  readonly remove?: string | undefined;
}

const PRIORITY_RANK: Record<NukoBotGoalPriority, number> = { high: 0, normal: 1, low: 2 };

/**
 * Open goals first, by priority, then the nearest due date (none last), then the oldest. Settled
 * goals follow, the most recently settled first. Every reader shows goals in this order.
 */
export function nukoBotGoalsInOrder(goals: ReadonlyArray<NukoBotGoal> | undefined): NukoBotGoal[] {
  return [...(goals ?? [])].sort((left, right) => {
    const leftOpen = left.state === "open";
    if (leftOpen !== (right.state === "open")) return leftOpen ? -1 : 1;
    if (!leftOpen) return right.changedAt.localeCompare(left.changedAt);
    return (
      PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority] ||
      (left.due ?? "9999-99-99").localeCompare(right.due ?? "9999-99-99") ||
      left.createdAt.localeCompare(right.createdAt)
    );
  });
}

/** The goals still to do, in order. */
export const nukoOpenBotGoals = (goals: ReadonlyArray<NukoBotGoal> | undefined): NukoBotGoal[] =>
  nukoBotGoalsInOrder(goals).filter((goal) => goal.state === "open");

/** Validates an entire goal list (used on Bot creation so initial lists honor update invariants). */
export function nukoBotGoalsListRefusal(
  goals: ReadonlyArray<NukoBotGoal> | undefined,
): string | null {
  if (goals === undefined || goals.length === 0) return null;
  const seen = new Set<string>();
  let openCount = 0;
  let settledCount = 0;
  for (const goal of goals) {
    if (seen.has(goal.id)) return `A goal with id ${goal.id} already exists.`;
    seen.add(goal.id);
    if (goal.revision !== undefined) {
      return "Goal revision is assigned by the server.";
    }
    if (goal.state !== "open" && goal.waitingOn !== undefined) {
      return "Only an open goal can have a blocker (waitingOn).";
    }
    if (goal.state === "open") {
      openCount += 1;
      if (openCount > NUKO_BOT_GOALS_OPEN_MAX) {
        return `A Bot can have at most ${NUKO_BOT_GOALS_OPEN_MAX} open goals.`;
      }
    } else {
      settledCount += 1;
      if (settledCount > NUKO_BOT_GOALS_SETTLED_KEPT) {
        return `A Bot can keep at most ${NUKO_BOT_GOALS_SETTLED_KEPT} settled goals.`;
      }
    }
  }
  return null;
}

/** Why `edit` cannot apply to `goals`, or null when it can. */
export function nukoBotGoalsRefusal(
  goals: ReadonlyArray<NukoBotGoal> | undefined,
  edit: NukoBotGoalsEdit,
): string | null {
  const listed = goals ?? [];
  const find = (id: string) => listed.find((goal) => goal.id === id);
  const changes = [edit.add, edit.change, edit.remove].filter((part) => part !== undefined);
  if (changes.length > 1) return "Change one goal at a time.";
  if (edit.add !== undefined) {
    if (find(edit.add.id) !== undefined) return `A goal with id ${edit.add.id} already exists.`;
    if (edit.add.revision !== undefined) {
      return "Goal revision is assigned by the server.";
    }
    if (edit.add.state !== "open" && edit.add.waitingOn !== undefined) {
      return "Only an open goal can have a blocker (waitingOn).";
    }
    if (
      edit.add.state === "open" &&
      listed.filter((goal) => goal.state === "open").length >= NUKO_BOT_GOALS_OPEN_MAX
    ) {
      return `The Bot already has ${NUKO_BOT_GOALS_OPEN_MAX} open goals. Complete or drop one first.`;
    }
  }
  if (edit.change !== undefined) {
    const goal = find(edit.change.id);
    if (goal === undefined) return `No goal ${edit.change.id}.`;
    if (
      edit.change.expectedWaitingOn !== undefined &&
      goal.waitingOn !== edit.change.expectedWaitingOn
    ) {
      return "The goal's blocker changed before your update applied.";
    }
    if (
      edit.change.expectedRevision !== undefined &&
      (goal.revision ?? 0) !== edit.change.expectedRevision
    ) {
      return "The goal changed before your update applied.";
    }
    const nextState = edit.change.state ?? goal.state;
    if (nextState !== "open" && edit.change.waitingOn != null) {
      return "Only an open goal can have a blocker (waitingOn).";
    }
    if (
      edit.change.state === "open" &&
      goal.state !== "open" &&
      listed.filter((other) => other.state === "open").length >= NUKO_BOT_GOALS_OPEN_MAX
    ) {
      return `The Bot already has ${NUKO_BOT_GOALS_OPEN_MAX} open goals. Complete or drop one first.`;
    }
  }
  if (edit.remove !== undefined && find(edit.remove) === undefined)
    return `No goal ${edit.remove}.`;
  return null;
}

/**
 * The goals after `edit`, applied in the order remove, change, add. An edit naming a goal that is
 * not there changes nothing, so a replayed event is harmless. Only the newest settled goals stay.
 */
export function nukoBotGoalsAfter(
  goals: ReadonlyArray<NukoBotGoal> | undefined,
  edit: NukoBotGoalsEdit,
): ReadonlyArray<NukoBotGoal> {
  const { add, change, remove } = edit;
  let next = (goals ?? []).filter((goal) => remove === undefined || goal.id !== remove);
  if (change !== undefined) {
    next = next.map((goal) => {
      if (goal.id !== change.id) return goal;
      if (
        (change.expectedWaitingOn !== undefined && goal.waitingOn !== change.expectedWaitingOn) ||
        (change.expectedRevision !== undefined && (goal.revision ?? 0) !== change.expectedRevision)
      ) {
        return goal;
      }
      const {
        due: oldDue,
        criteria: oldCriteria,
        verifyCommand: oldVerifyCommand,
        cadence: oldCadence,
        waitingOn: oldWaitingOn,
        ...rest
      } = goal;
      const nextState = change.state ?? goal.state;
      const due = change.due === undefined ? oldDue : change.due;
      const criteria = change.criteria === undefined ? oldCriteria : change.criteria;
      const verifyCommand =
        change.verifyCommand === undefined ? oldVerifyCommand : change.verifyCommand;
      const cadence = change.cadence === undefined ? oldCadence : change.cadence;
      const waitingOn =
        nextState !== "open"
          ? null
          : change.waitingOn === undefined
            ? oldWaitingOn
            : change.waitingOn;
      return {
        ...rest,
        ...(change.text === undefined ? {} : { text: change.text }),
        ...(change.priority === undefined ? {} : { priority: change.priority }),
        state: nextState,
        ...(due == null ? {} : { due }),
        ...(criteria == null ? {} : { criteria }),
        ...(verifyCommand == null ? {} : { verifyCommand }),
        ...(cadence == null ? {} : { cadence }),
        ...(waitingOn == null ? {} : { waitingOn }),
        revision: (goal.revision ?? 0) + 1,
        changedAt: change.changedAt,
      };
    });
  }
  if (add !== undefined && !next.some((goal) => goal.id === add.id)) {
    const { revision: _ignoredRevision, ...withoutRevision } = add;
    const added =
      withoutRevision.state !== "open" && withoutRevision.waitingOn !== undefined
        ? (({ waitingOn: _dropped, ...rest }) => rest)(withoutRevision)
        : withoutRevision;
    next = [...next, added];
  }
  const settled = next
    .filter((goal) => goal.state !== "open")
    .sort((left, right) => right.changedAt.localeCompare(left.changedAt))
    .slice(0, NUKO_BOT_GOALS_SETTLED_KEPT);
  return next.filter((goal) => goal.state === "open" || settled.includes(goal));
}
