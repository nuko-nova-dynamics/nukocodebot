import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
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

export function useStableHandoffRuns(
  runs: ReadonlyArray<HandoffTimelineRun>,
): ReadonlyArray<HandoffTimelineRun> {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<HandoffTimelineRun> | null;
    readonly signature: string;
    readonly value: ReadonlyArray<HandoffTimelineRun>;
  }>({ source: null, signature: "", value: EMPTY_TIMELINE_RUNS });
  if (state.source === runs) return state.value;
  const signature = handoffRunsSignature(runs);
  const value =
    signature === state.signature
      ? state.value
      : runs.map((run) => ({
          id: run.id,
          ordinal: run.ordinal,
          providerInstanceId: run.providerInstanceId,
          modelSelection: run.modelSelection,
        }));
  setState({ source: runs, signature, value });
  return value;
}

/**
 * Rows derived from the previous projection of the same list, so a streamed
 * text update patches its message rows instead of deriving every row again.
 */
export function useIncrementalTimelineRows(
  identity: string,
  input: MessagesTimelineRowsInput,
  /** A Bot's thread reads as a chat, from its own small set of rows. */
  bot: {
    readonly greeting: BotGreeting | null;
    readonly chatRunIds: ReadonlySet<string>;
    readonly foldedQuestionIds?: ReadonlySet<string>;
  } | null,
): MessagesTimelineRow[] {
  // Keyed on the locale: without a GTProvider, useMessages() returns a new function every render.
  const locale = useLocale();
  const resolve = useMessages();
  const chatRunIds = bot?.chatRunIds ?? null;
  const foldedQuestionIds = bot?.foldedQuestionIds ?? null;
  const derive = (previous: ReturnType<typeof deriveMessagesTimelineRowsWithState> | null) =>
    bot !== null
      ? {
          input,
          rows: deriveBotTimelineRows(input, bot.greeting, bot.chatRunIds, bot.foldedQuestionIds),
        }
      : deriveMessagesTimelineRowsWithState(input, previous, resolve);
  const [state, setState] = useState(() => ({
    identity,
    input,
    locale,
    chatRunIds,
    foldedQuestionIds,
    projection: derive(null),
  }));
  const reusable = state.identity === identity && state.locale === locale;
  if (
    reusable &&
    sameRowsInput(state.input, input) &&
    sameRunIds(state.chatRunIds, chatRunIds) &&
    sameRunIds(state.foldedQuestionIds, foldedQuestionIds)
  ) {
    return state.projection.rows;
  }
  const projection = derive(reusable ? state.projection : null);
  setState({ identity, input, locale, chatRunIds, foldedQuestionIds, projection });
  return projection.rows;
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
  const [state, setState] = useState<{
    readonly identity: string;
    readonly source: MessagesTimelineRow[] | null;
    readonly stable: StableMessagesTimelineRowsState;
  }>({ identity, source: null, stable: { byId: new Map(), result: [] } });
  if (state.identity === identity && state.source === rows) return state.stable.result;
  const stable = computeStableMessagesTimelineRows(
    rows,
    state.identity === identity ? state.stable : { byId: new Map(), result: [] },
  );
  setState({ identity, source: rows, stable });
  return stable.result;
}
