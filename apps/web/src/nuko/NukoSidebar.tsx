import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nukoNeedsYou, type NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import { routineApprovals } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { RelativeTime } from "~/components/RelativeTime";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { routineEnvironment } from "./routines/state";

// One step of the reporting tree; a few levels still leave room for the name.
const INDENT_PX = 12;

/** Shifts a Bot row's avatar right by its depth in the reporting tree. */
export function nukoTreeIndent(depth: number | undefined, avatar: ReactNode): ReactNode {
  if (depth === undefined || depth === 0) return avatar;
  return (
    <span className="flex shrink-0" style={{ marginInlineStart: depth * INDENT_PX }}>
      {avatar}
    </span>
  );
}

/** The title Julio gave a Bot, after its name. */
export function NukoBotTitle(props: { bot: EnvironmentThreadShell }) {
  const title = props.bot.botConfig?.title;
  if (title === undefined) return null;
  return (
    <span className="min-w-0 max-w-[45%] shrink truncate text-2xs text-sidebar-muted-foreground">
      {title}
    </span>
  );
}

function NeedsYouRow(props: {
  item: NukoNeedsYouItem<EnvironmentThreadShell>;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { bot, worker, kind } = props.item;
  const detail =
    kind === "routine"
      ? gt('Routine "{title}" waits for your OK', { title: props.item.routine?.title ?? "" })
      : worker !== null
        ? kind === "approval"
          ? gt("{title} needs an approval", { title: worker.title })
          : kind === "guest"
            ? gt("{title} has a guest message", { title: worker.title })
            : gt("{title} asks you something", { title: worker.title })
        : kind === "approval"
          ? gt("Needs an approval")
          : kind === "guest"
            ? gt("Has a guest message")
            : kind === "message"
              ? gt("Sent you a message")
              : gt("Asks you something");
  return (
    <li>
      <button
        type="button"
        onClick={() => props.onNavigate(scopeThreadRef(bot.environmentId, bot.id))}
        className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="mt-0.5 flex shrink-0">
          <BotAvatar threadId={bot.id} choice={bot.botConfig?.avatar} state="waiting" size={16} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">{bot.title}</span>
            <span className="shrink-0 text-2xs text-sidebar-muted-foreground">
              <RelativeTime timestamp={props.item.since} />
            </span>
          </span>
          <span className="truncate text-xs text-sidebar-muted-foreground">{detail}</span>
        </span>
      </button>
    </li>
  );
}

const routineListsAtom = environmentAtomList("web-nuko-routines-needs-you", (environmentId) =>
  routineEnvironment.live({ environmentId, input: {} }),
);

/** Everything that waits on Julio across all Bots, newest first. Opening a row opens its Bot. */
export function NukoNeedsYou(props: {
  botGroups: BotGroups<EnvironmentThreadShell>;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  // Routines belong to Bots, so only environments with a Bot are asked for them.
  const environmentIds = [
    ...new Set<EnvironmentId>(props.botGroups.bots.map((bot) => bot.environmentId)),
  ].toSorted();
  const routineLists = useAtomValue(routineListsAtom(environmentIdsKey(environmentIds)));
  const approvals = environmentIds.flatMap((environmentId, index) =>
    routineApprovals(
      environmentId,
      AsyncResult.getOrElse(routineLists[index]!, () => null),
    ),
  );
  const items = nukoNeedsYou(props.botGroups, approvals);
  if (items.length === 0) return null;
  return (
    <section aria-label={gt("Needs you")} className="mb-2">
      <h2 className="px-2 pb-1 text-2xs font-medium text-sidebar-muted-foreground">
        <T>Needs you</T>
      </h2>
      <ul className="flex flex-col gap-px">
        {items.map((item) => (
          <NeedsYouRow key={item.key} item={item} onNavigate={props.onNavigate} />
        ))}
      </ul>
    </section>
  );
}
