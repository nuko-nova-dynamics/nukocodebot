import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { nukoIsBookkeeping } from "@t3tools/shared/nuko/chatEvent";
import { sentListOnlyFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

import {
  type BotChatEntry,
  botChatRules,
  botChatShowsReply,
} from "~/components/bot/botTimelineRows.logic";

export type NukoLibraryKind = "page" | "media";
export type NukoLibraryFilter = "all" | NukoLibraryKind;
export type NukoLibraryGroupKey = "today" | "week" | "older";

export interface NukoLibraryItem {
  readonly url: string;
  readonly label: string;
  readonly host: string;
  readonly kind: NukoLibraryKind;
  /** When the Bot's message that holds it was written, as an ISO time. */
  readonly at: string;
}

/** Something the Bot wrote: a reply or a message it sent with `send_to_user`. */
export interface NukoLibrarySource {
  readonly text: string;
  readonly at: string;
}

const MEDIA_PATH = /\.(png|jpe?g|gif|webp|avif|svg|heic|mp4|mov|webm|m4v|mp3|m4a|wav|ogg)$/i;
// A URL may hold one level of balanced parentheses, as in `/wiki/Mercury_(planet)`.
const MARKDOWN_LINK = /(!?)\[([^\]]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;
const BARE_URL = /https?:\/\/(?:[^\s<>()[\]"'`]|\([^\s<>()[\]"'`]*\))+/g;

/**
 * What the Bot's chat shows from its thread: the replies it keeps (see `botChatRules`) and every
 * message sent with `send_to_user`. Hidden replies of routines, wakes and running turns stay out.
 */
export function nukoBotLibrarySources(
  items: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>,
  greets: boolean,
  activeRunId: string | null,
  /** `botChatRunIds` of the thread, which reach above the loaded rows. */
  chatRunIds?: ReadonlySet<string>,
  finalAnswerOnlyRunIds?: ReadonlySet<string>,
): NukoLibrarySource[] {
  const lines: BotChatEntry[] = [];
  for (const { item } of items) {
    const sentText =
      item.type === "dynamic_tool" && item.status === "completed"
        ? sentMessageFromToolItem(item)
        : undefined;
    if (item.type === "user_message") {
      lines.push({
        id: item.messageId,
        role: "user",
        runId: item.runId,
        text: item.text,
        createdBy: item.createdBy,
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        inputIntent: item.inputIntent,
      });
    } else if (
      item.type === "user_input_request" &&
      item.questionAnswer !== undefined &&
      item.responseMode !== "message"
    ) {
      lines.push({
        id: `async-answer:${item.questionAnswer.requestId}`,
        role: "user",
        runId: item.runId,
        text: "",
        createdBy: "user",
      });
    } else if (item.type === "assistant_message") {
      lines.push({
        id: item.messageId,
        role: "assistant",
        runId: item.runId,
        text: item.text,
        createdBy: "agent",
        streaming: item.streaming,
        status: item.status,
        phase: item.phase,
        delivery: item.delivery,
      });
    } else if (sentText !== undefined) {
      lines.push({
        role: "sent-to-user",
        runId: item.runId,
        text: sentText,
        listOnly: item.type === "dynamic_tool" && sentListOnlyFromToolItem(item),
      });
    } else if (
      item.type !== "reasoning" &&
      item.type !== "todo_list" &&
      item.type !== "checkpoint"
    ) {
      lines.push({ role: "work", runId: item.runId, bookkeeping: nukoIsBookkeeping(item) });
    }
  }
  const rules = botChatRules(lines, greets, chatRunIds, finalAnswerOnlyRunIds);
  const sources: NukoLibrarySource[] = [];
  for (const { item } of items) {
    const at = DateTime.formatIso(item.completedAt ?? item.updatedAt);
    if (item.type === "assistant_message") {
      if (
        !item.streaming &&
        botChatShowsReply({ id: item.messageId, runId: item.runId }, rules, activeRunId)
      )
        sources.push({ text: item.text, at });
    } else if (item.type === "dynamic_tool" && item.status === "completed") {
      const text = sentMessageFromToolItem(item);
      if (text !== undefined) sources.push({ text, at });
    }
  }
  return sources;
}

function parsed(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function item(url: string, label: string, image: boolean, at: string): NukoLibraryItem | null {
  const trimmed = url.replace(/[.,;:!?]+$/, "");
  const parsedUrl = parsed(trimmed);
  if (parsedUrl === null) return null;
  const host = parsedUrl.host.replace(/^www\./, "");
  return {
    url: trimmed,
    label: label.trim() === "" ? host + parsedUrl.pathname.replace(/\/$/, "") : label.trim(),
    host,
    kind: image || MEDIA_PATH.test(parsedUrl.pathname) ? "media" : "page",
    at,
  };
}

/** The links in what the Bot wrote, newest first, each URL once under its latest label. */
export function nukoBotLibraryItems(
  sources: ReadonlyArray<NukoLibrarySource>,
): ReadonlyArray<NukoLibraryItem> {
  const byUrl = new Map<string, NukoLibraryItem>();
  const keep = (next: NukoLibraryItem | null) => {
    if (next === null) return;
    const known = byUrl.get(next.url);
    if (known === undefined || Date.parse(next.at) >= Date.parse(known.at))
      byUrl.set(next.url, next);
  };
  for (const source of sources) {
    const linked = new Set<string>();
    for (const match of source.text.matchAll(MARKDOWN_LINK)) {
      const [, bang, label, url] = match;
      linked.add(url!);
      keep(item(url!, label!, bang === "!", source.at));
    }
    const withoutLinks = source.text.replace(MARKDOWN_LINK, " ");
    for (const match of withoutLinks.matchAll(BARE_URL)) {
      if (linked.has(match[0])) continue;
      keep(item(match[0], "", false, source.at));
    }
  }
  return [...byUrl.values()].toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Today, the last seven days, then everything older; empty groups are left out. */
export function nukoLibraryGroups(
  items: ReadonlyArray<NukoLibraryItem>,
  filter: NukoLibraryFilter,
  now: Date,
): ReadonlyArray<{ readonly key: NukoLibraryGroupKey; readonly items: NukoLibraryItem[] }> {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStart = startOfToday - 6 * DAY_MS;
  const groups: Record<NukoLibraryGroupKey, NukoLibraryItem[]> = {
    today: [],
    week: [],
    older: [],
  };
  for (const entry of items) {
    if (filter !== "all" && entry.kind !== filter) continue;
    const at = Date.parse(entry.at);
    groups[at >= startOfToday ? "today" : at >= weekStart ? "week" : "older"].push(entry);
  }
  return (["today", "week", "older"] as const)
    .map((key) => ({ key, items: groups[key] }))
    .filter((group) => group.items.length > 0);
}
