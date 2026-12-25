import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { FileTextIcon, ImageIcon } from "lucide-react";
import { useState } from "react";

import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import {
  useBotChatRunIds,
  useBotFinalAnswerOnlyRunIds,
  useQuietThreadShell,
  useThreadVisibleTurnItems,
} from "~/state/entities";
import {
  type NukoLibraryFilter,
  type NukoLibraryGroupKey,
  type NukoLibraryItem,
  nukoBotLibraryItems,
  nukoBotLibrarySources,
  nukoLibraryGroups,
} from "./botLibrary.logic";
import { NukoBotHostNote } from "./NukoBotHostNote";

type TurnItems = ReturnType<typeof useThreadVisibleTurnItems>;

// Links are read once per set of turn items and chat runs, so switching the filter or
// re-rendering reads none.
const itemsBySet = new WeakMap<
  TurnItems,
  { readonly chatRunIds: string; readonly items: ReadonlyArray<NukoLibraryItem> }
>();

function useLibraryItems(threadRef: ScopedThreadRef): ReadonlyArray<NukoLibraryItem> {
  const turnItems = useThreadVisibleTurnItems(threadRef);
  const bot = useQuietThreadShell(threadRef);
  const latestRun = bot?.latestRun ?? null;
  const activeRunId =
    latestRun !== null && latestRun.completedAt === null && latestRun.turnEnded !== true
      ? latestRun.runId
      : null;
  const chatRunIds = useBotChatRunIds(threadRef);
  const finalAnswerOnlyRunIds = useBotFinalAnswerOnlyRunIds(threadRef);
  const chatRunIdKey = `${[...chatRunIds].join("\n")}\t${[...finalAnswerOnlyRunIds].join("\n")}`;
  const cached = itemsBySet.get(turnItems);
  if (cached !== undefined && cached.chatRunIds === chatRunIdKey && activeRunId === null)
    return cached.items;
  const items = nukoBotLibraryItems(
    nukoBotLibrarySources(
      turnItems,
      bot?.botConfig?.greets === true,
      activeRunId,
      chatRunIds,
      finalAnswerOnlyRunIds,
    ),
  );
  if (activeRunId === null) itemsBySet.set(turnItems, { chatRunIds: chatRunIdKey, items });
  return items;
}

/** The pages and media the Bot has linked in what it wrote, by how recent they are. */
export function NukoBotLibrary(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const [filter, setFilter] = useState<NukoLibraryFilter>("all");
  const items = useLibraryItems(props.threadRef);
  const [now] = useState(() => new Date());
  const groups = nukoLibraryGroups(items, filter, now);
  const groupTitle: Record<NukoLibraryGroupKey, string> = {
    today: gt`Today`,
    week: gt`This week`,
    older: gt`Older`,
  };
  return (
    <div className="flex flex-col gap-3 px-2 pt-1 pb-3">
      <ToggleGroup
        aria-label={gt`Show`}
        variant="default"
        className="mx-1.5"
        value={[filter]}
        onValueChange={(value) => {
          const next = value[0];
          if (next === "all" || next === "page" || next === "media") setFilter(next);
        }}
      >
        <Toggle variant="pill" size="compact" value="all">
          {gt({ context: "show every kind of item" })`All`}
        </Toggle>
        <Toggle variant="pill" size="compact" value="page">
          <T>Pages</T>
        </Toggle>
        <Toggle variant="pill" size="compact" value="media">
          <T>Media</T>
        </Toggle>
      </ToggleGroup>
      {groups.length === 0 ? (
        <p className="px-2.5 text-xs text-muted-foreground">
          {items.length === 0 ? (
            <NukoBotHostNote environmentId={props.threadRef.environmentId}>
              <T>Pages and media this Bot links in its messages show up here.</T>
            </NukoBotHostNote>
          ) : (
            <T>Nothing of this kind yet.</T>
          )}
        </p>
      ) : (
        groups.map((group) => (
          <section key={group.key} aria-label={groupTitle[group.key]}>
            <h3 className="px-2.5 pb-1 text-2xs font-medium text-muted-foreground select-none">
              {groupTitle[group.key]}
            </h3>
            <ul className="m-0 flex list-none flex-col p-0">
              {group.items.map((entry) => {
                const Icon = entry.kind === "media" ? ImageIcon : FileTextIcon;
                return (
                  <li key={entry.url}>
                    <a
                      href={entry.url}
                      target="_blank"
                      rel="noreferrer"
                      className="flex min-h-8 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
