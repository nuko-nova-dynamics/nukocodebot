import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  NukoRsiMemoryCleanupEntry,
  NukoRsiUndoMemoryCleanupResult,
} from "@t3tools/contracts/nuko/rsi";
import { recentCleanupKey } from "@t3tools/shared/nuko/memoryCleanup";
import { T, useGT } from "gt-react";
import { CheckIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { memoryCleanupEnvironment } from "./state";

const SHOWN_AT_FIRST = 4;

type UndoResult = NukoRsiUndoMemoryCleanupResult["result"];
type Undo = (entryId: string) => Promise<UndoResult>;

function RemovedLine(props: { entry: NukoRsiMemoryCleanupEntry; canUndo: boolean; undo: Undo }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [result, setResult] = useState<UndoResult | null>(null);
  const { entry } = props;
  const restored =
    entry.status === "restored" || result === "restored" || result === "already_restored";
  const putBack = async () => {
    setUndoing(true);
    setResult(await props.undo(entry.id));
    setUndoing(false);
  };
  const reason =
    entry.reason === "duplicate"
      ? gt`Saved twice, one copy stays`
      : entry.reason === "day-review"
        ? gt`About work that has ended`
        : gt`Past its end date`;
  return (
    <li className="flex min-w-0 flex-col gap-1 px-2.5 py-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          "min-w-0 rounded-sm text-left text-xs leading-relaxed break-words whitespace-pre-line text-foreground/90 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          !open && "line-clamp-3",
        )}
      >
        {entry.text}
      </button>
      <div className="flex min-h-6 items-center justify-between gap-2">
        <span className="min-w-0 text-2xs text-muted-foreground">
          {entry.memory === "shared" ? `${gt`Shared memory`} · ` : null}
          {reason} ·{" "}
          <span className="whitespace-nowrap">
            <RelativeTime timestamp={entry.removedAt} />
          </span>
        </span>
        {restored ? (
          <span className="flex shrink-0 items-center gap-1 text-2xs font-medium text-success-foreground">
            <CheckIcon aria-hidden className="size-3" />
            <T>Back in memory</T>
          </span>
        ) : props.canUndo ? (
          <Button
            size="xs"
            variant="outline"
            className="shrink-0"
            disabled={undoing}
            onClick={() => void putBack()}
          >
            <Undo2Icon aria-hidden className="size-3" />
            <T>Undo</T>
          </Button>
        ) : null}
      </div>
      {restored || result === null ? null : (
        <p role="alert" className="text-2xs text-destructive-foreground">
          {result === "busy" ? (
            <T>Memory is being cleaned right now. Try again in a few minutes.</T>
          ) : (
            <T>This line could not be put back. It stays removed.</T>
          )}
        </p>
      )}
    </li>
  );
}

export function NukoRemovedMemory(props: {
  entries: ReadonlyArray<NukoRsiMemoryCleanupEntry>;
  canUndo: boolean;
  undo: Undo;
}) {
  const gt = useGT();
  const [showAll, setShowAll] = useState(false);
  const { entries } = props;
  if (entries.length === 0) return null;
  return (
    <ThreadDetailsSection headingId="bot-removed-memory" title={gt`Removed from memory`}>
      <div className="flex flex-col gap-2 px-0.5">
        <p className="px-2 text-xs text-muted-foreground">
          <T>Every night, lines that are out of date or saved twice are removed.</T>
        </p>
        <ul
          aria-label={gt`Removed from memory`}
          className="m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
        >
          {(showAll ? entries : entries.slice(0, SHOWN_AT_FIRST)).map((entry) => (
            <RemovedLine key={entry.id} entry={entry} canUndo={props.canUndo} undo={props.undo} />
          ))}
        </ul>
        {entries.length > SHOWN_AT_FIRST ? (
          <Button
            size="xs"
            variant="ghost"
            className="self-start"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            {showAll ? <T>Show less</T> : <T>Show all</T>}
          </Button>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

export function NukoRemovedMemorySection(props: { threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = props.threadRef;
  const log = useEnvironmentQuery(
    memoryCleanupEnvironment.log({
      environmentId,
      input: { nightKey: recentCleanupKey(threadId) },
    }),
  );
  const undo = useAtomCommand(memoryCleanupEnvironment.undo);
  const canUndo = useAtomValue(memoryCleanupEnvironment.undo.permissionAtom(environmentId));
  return (
    <NukoRemovedMemory
      entries={log.data?.entries ?? []}
      canUndo={canUndo}
      undo={async (entryId) => {
        const answer = await undo({ environmentId, input: { entryId } });
        log.refresh();
        return answer._tag === "Success" ? answer.value.result : "unavailable";
      }}
    />
  );
}
