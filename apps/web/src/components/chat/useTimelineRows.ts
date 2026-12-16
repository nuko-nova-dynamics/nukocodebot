import type { EnvironmentId } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
import type { MessageResolver } from "../../i18n/messages";
import {
  computeStableMessagesTimelineRows,
  handoffRunsSignature,
  type MessagesTimelineRowsInput,
  sameRowsInput,
  deriveMessagesTimelineRowsWithState,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { type BotGreeting, deriveBotTimelineRows } from "../bot/botTimelineRows.logic";
import { type HandoffTimelineRun } from "./V2LifecycleRow";

const EMPTY_TIMELINE_RUNS: ReadonlyArray<HandoffTimelineRun> = [];

function createHandoffRunsProjector() {
  let source: ReadonlyArray<HandoffTimelineRun> | null = null;
  let signature = "";
  let value: ReadonlyArray<HandoffTimelineRun> = EMPTY_TIMELINE_RUNS;
  return (runs: ReadonlyArray<HandoffTimelineRun>): ReadonlyArray<HandoffTimelineRun> => {
    if (source === runs) return value;
    const nextSignature = handoffRunsSignature(runs);
    if (nextSignature !== signature) {
      signature = nextSignature;
      value = runs.map((run) => ({
        id: run.id,
        ordinal: run.ordinal,
        providerInstanceId: run.providerInstanceId,
        modelSelection: run.modelSelection,
      }));
    }
    source = runs;
    return value;
  };
}

export function useStableHandoffRuns(
  runs: ReadonlyArray<HandoffTimelineRun>,
): ReadonlyArray<HandoffTimelineRun> {
  const [project] = useState(createHandoffRunsProjector);
  return project(runs);
}

/** A Bot's thread reads as a chat, from its own small set of rows. */
interface BotTimelineRowsOptions {
  readonly threadId?: string;
  readonly environmentId?: EnvironmentId;
  readonly greeting: BotGreeting | null;
  readonly suppressGreetingRow?: boolean;
  readonly chatRunIds: ReadonlySet<string>;
  readonly foldedQuestionIds?: ReadonlySet<string>;
  readonly ownerInputOrdinals?: Readonly<Record<string, number>>;
  readonly developerView?: boolean;
  /** nuko: the Conversations layout folds settled turns' work. */
  readonly foldTurns?: boolean;
}

interface TimelineRowsEntry {
  readonly identity: string;
  readonly locale: string;
  readonly projection: ReturnType<typeof deriveMessagesTimelineRowsWithState>;
  readonly chatRunIds: ReadonlySet<string> | null; // nuko:
  readonly foldedQuestionIds: ReadonlySet<string> | null; // nuko:
  readonly ownerInputOrdinalsKey: string; // nuko:
  readonly developerView: boolean; // nuko:
  readonly foldTurns: boolean; // nuko:
}

function createRowsProjector() {
  let current: TimelineRowsEntry | undefined;
  // Retain derived rows only while their exact timelineEntries array stays alive.
  const cachedByEntries = new WeakMap<
    MessagesTimelineRowsInput["timelineEntries"],
    TimelineRowsEntry
  >();
  return (
    identity: string,
    locale: string,
    input: MessagesTimelineRowsInput,
    resolve: MessageResolver,
    bot: BotTimelineRowsOptions | null, // nuko:
  ) => {
    if (current?.identity !== identity) {
      if (current && current.projection.input.timelineEntries.length > 0) {
        cachedByEntries.set(current.projection.input.timelineEntries, current);
      }
      current = cachedByEntries.get(input.timelineEntries);
    }
    const chatRunIds = bot?.chatRunIds ?? null; // nuko:
    const foldedQuestionIds = bot?.foldedQuestionIds ?? null; // nuko:
    const ownerInputOrdinalsKey = JSON.stringify(
      Object.entries(bot?.ownerInputOrdinals ?? {}).toSorted(([left], [right]) =>
        left.localeCompare(right),
      ),
    ); // nuko:
    const developerView = bot?.developerView === true; // nuko:
    const foldTurns = bot?.foldTurns === true; // nuko:
    const reusable = current?.identity === identity && current.locale === locale ? current : null;
    const previous = reusable?.projection ?? null;
    if (
      reusable &&
      sameRowsInput(reusable.projection.input, input) &&
      sameRunIds(reusable.chatRunIds, chatRunIds) && // nuko:
      sameRunIds(reusable.foldedQuestionIds, foldedQuestionIds) && // nuko:
      reusable.ownerInputOrdinalsKey === ownerInputOrdinalsKey && // nuko:
      reusable.developerView === developerView && // nuko:
      reusable.foldTurns === foldTurns // nuko:
    ) {
      return reusable.projection.rows;
    }
    // nuko: the identity carries whether this is a Bot thread, so Bot and agent rows never mix.
    const projection =
      bot !== null
        ? {
            input,
            rows: deriveBotTimelineRows(
              input,
              bot.greeting,
              bot.chatRunIds,
              bot.foldedQuestionIds,
              bot.threadId,
              bot.suppressGreetingRow,
              bot.environmentId,
              developerView,
              foldTurns,
              resolve,
              bot.ownerInputOrdinals ?? {}, // nuko:
            ),
          }
        : deriveMessagesTimelineRowsWithState(input, previous, resolve);
    current = {
      identity,
      locale,
      projection,
      chatRunIds,
      foldedQuestionIds,
      ownerInputOrdinalsKey, // nuko:
      developerView,
      foldTurns,
    };
    return projection.rows;
  };
}

/**
 * Rows derived from the previous projection of the same list, so a streamed
 * text update patches its message rows instead of deriving every row again.
 */
export function useIncrementalTimelineRows(
  identity: string,
  input: MessagesTimelineRowsInput,
  /** A Bot's thread reads as a chat, from its own small set of rows. */
  bot: BotTimelineRowsOptions | null,
): MessagesTimelineRow[] {
  // Keyed on the locale: without a GTProvider, useMessages() returns a new function every render.
  const locale = useLocale();
  const resolve = useMessages();
  const [project] = useState(createRowsProjector);
  return project(identity, locale, { ...input, locale }, resolve, bot);
}

function createStableRowsProjector() {
  let currentIdentity = "";
  let currentSource: MessagesTimelineRow[] | null = null;
  let currentStable: StableMessagesTimelineRowsState = { byId: new Map(), result: [] };
  const cachedBySource = new WeakMap<
    MessagesTimelineRow[],
    { readonly identity: string; readonly stable: StableMessagesTimelineRowsState }
  >();
  return (rows: MessagesTimelineRow[], identity: string): MessagesTimelineRow[] => {
    if (currentIdentity === identity && currentSource === rows) {
      return currentStable.result;
    }
    if (currentIdentity !== identity) {
      if (currentSource && currentSource.length > 0) {
        cachedBySource.set(currentSource, { identity: currentIdentity, stable: currentStable });
      }
      const restored = cachedBySource.get(rows);
      if (restored && restored.identity === identity) {
        currentIdentity = identity;
        currentSource = rows;
        currentStable = restored.stable;
        return currentStable.result;
      }
    }
    const stable = computeStableMessagesTimelineRows(
      rows,
      currentIdentity === identity ? currentStable : { byId: new Map(), result: [] },
    );
    currentIdentity = identity;
    currentSource = rows;
    currentStable = stable;
    return stable.result;
  };
}

function sameRunIds(left: ReadonlySet<string> | null, right: ReadonlySet<string> | null) {
  if (left === right) return true;
  if (left === null || right === null || left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

export function useStableRows(
  rows: MessagesTimelineRow[],
  identity: string,
): MessagesTimelineRow[] {
  const [project] = useState(createStableRowsProjector);
  return project(rows, identity);
}
