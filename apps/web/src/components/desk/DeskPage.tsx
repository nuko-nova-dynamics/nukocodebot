import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useNukoNeedsYouItems, useNukoQuestionsWaiting } from "~/nuko/NukoSidebar";
import { useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

import { SidebarInset } from "../ui/sidebar";
import { DeskCard, type DeskOpenThread } from "./DeskCard";
import { DeskMovingNow } from "./DeskMovingNow";
import {
  buildDeskQueue,
  buildMovingNow,
  type DeskConfirmation,
  deskConfirmation,
  deskConfirmationPhase,
  deskConfirmationsNextChange,
  deskDecisionKey,
  deskQueueOrder,
  deskSubline,
  deskThreadTarget,
  mergeBotCards,
  pruneDeskConfirmations,
} from "./desk.logic";
import { useDeskBotCards } from "./useDeskBotCards";

/** The current time, moved on when the next confirmation starts to fade or goes. */
function useNow(nextChangeAt: number | null) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the clock is outside React: a confirmation that outlived its card ends on a timer
  useEffect(() => {
    if (nextChangeAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextChangeAt - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [nextChangeAt]);
  return now;
}

function useOpenDeskThread(): DeskOpenThread {
  const navigate = useNavigate();
  const connected = new Set(useConnectedEnvironmentIds());
  return (thread: ScopedThreadRef, bot: EnvironmentThreadShell) => {
    const target = deskThreadTarget(thread, bot.environmentId, connected);
    if (target.kind === "local") {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
      return;
    }
    void navigate({
      to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      params: {
        viaEnvironmentId: target.viaEnvironmentId,
        linkedEnvironmentId: thread.environmentId,
        linkedThreadId: thread.threadId,
      },
    });
  };
}

function DeskHeader(props: { subline: ReturnType<typeof deskSubline> }) {
  const gt = useGT();
  const { subline } = props;
  return (
    <header className="flex flex-col gap-1.5">
      <h1 id="desk-needs-you" className="nk-title flex items-baseline gap-2.5">
        <T>Needs you</T>
        {subline.kind === "count" ? (
          // On bare sky only primary ink keeps its contrast; weight sets the count apart.
          <span className="font-normal text-(--nk-ink) tabular-nums">{subline.things}</span>
        ) : null}
      </h1>
      <p className="nk-body text-(--nk-ink-2)">
        {subline.kind === "empty"
          ? gt`Nothing needs you right now.`
          : gt`${{
              things: gt`${plural({ count: subline.things }, { one: part`${{ count: subline.things }} thing`, other: part`${{ count: subline.things }} things` })}`,
            }} from ${{
              bots: gt`${plural({ count: subline.bots }, { one: part`${{ count: subline.bots }} Bot`, other: part`${{ count: subline.bots }} Bots` })}`,
            }}`}
      </p>
    </header>
  );
}

/** The Desk: one queue of everything that needs the user, and what is moving now. */
export function DeskPage() {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const botGroups = groupBots(threads);
  const items = useNukoNeedsYouItems(botGroups);
  const botCards = useDeskBotCards(botGroups.bots);
  const questionsWaiting = useNukoQuestionsWaiting(botGroups);
  const identities = useEnvironmentIdentities();
  const openThread = useOpenDeskThread();
  // Decisions taken here, by decision: the card folds into its confirmation, which stays while
  // the decision is listed and a few seconds after it leaves, and goes when it asks again.
  const [confirmations, setConfirmations] = useState<
    ReadonlyMap<string, DeskConfirmation<EnvironmentThreadShell>>
  >(new Map());
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const now = useNow(nextChangeAt);

  const shellByKey = new Map(
    threads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );
  const machineById = new Map(
    identities.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const queue = buildDeskQueue({
    items: mergeBotCards(items, botGroups.bots, botCards, questionsWaiting),
    groups: botGroups,
    shellByKey,
  });
  const moving = buildMovingNow({ groups: botGroups, shellByKey, machineById });
  const shownConfirmations = pruneDeskConfirmations(confirmations, queue, now);
  if (shownConfirmations !== confirmations) setConfirmations(shownConfirmations);
  const nextChange = deskConfirmationsNextChange(shownConfirmations, queue, now);
  if (nextChange !== nextChangeAt) setNextChangeAt(nextChange);
  // A confirmation whose item already left the queue keeps its place until it goes.
  const listedKeys = new Set(queue.map((item) => deskDecisionKey(item)));
  const shown = [
    ...queue,
    ...[...shownConfirmations.values()]
      .map((confirmation) => confirmation.item)
      .filter((item) => !listedKeys.has(deskDecisionKey(item))),
  ].toSorted(deskQueueOrder);

  const bottomClear = "calc(var(--nk-tabbar-height, 0px) + env(safe-area-inset-bottom) + 32px)";

  // Wide: the queue scrolls on the sky, and Moving now is a full-height glass column on the
  // right. Narrow: one scroller, with Moving now under the queue.
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="@container h-full min-h-0">
        <div className="scrollbar-gutter-both h-full min-h-0 overflow-y-auto @min-[1080px]:grid @min-[1080px]:grid-cols-[minmax(0,1fr)_400px] @min-[1080px]:overflow-hidden">
          <div className="scrollbar-gutter-both min-w-0 @min-[1080px]:h-full @min-[1080px]:overflow-y-auto">
            {/* On a phone the sidebar toggle floats over the top left: start below it. */}
            <div
              aria-hidden
              className="md:hidden"
              style={{
                height:
                  "calc(var(--workspace-controls-top, 0px) + var(--workspace-topbar-height, 2.5rem))",
              }}
            />
            <section
              aria-labelledby="desk-needs-you"
              className="mx-auto flex w-full max-w-[880px] flex-col gap-6 px-4 pt-4 sm:px-8 md:pt-8"
              style={{ paddingBottom: bottomClear }}
            >
              {/* On the sky, aligned to the queue; it scrolls with it, since bare sky behind a
                  sticky title would let cards show through. */}
              <DeskHeader subline={deskSubline(queue)} />
              {shown.length === 0 ? (
                <p className="nk-body">
                  <T>Bots will bring the next decision here.</T>
                </p>
              ) : (
                <ul aria-label={gt`Needs you`} className="flex flex-col gap-4">
                  {shown.map((item) => {
                    const decision = deskDecisionKey(item);
                    const confirmation = shownConfirmations.get(decision);
                    return (
                      <DeskCard
                        key={decision}
                        item={item}
                        machine={
                          item.machine ?? machineById.get((item.worker ?? item.bot).environmentId)
                        }
                        resolvedLabel={confirmation?.label ?? null}
                        fading={
                          confirmation !== undefined &&
                          deskConfirmationPhase(confirmation, queue, now) === "fading"
                        }
                        onResolved={(label) =>
                          setConfirmations((current) =>
                            new Map(current).set(
                              decision,
                              deskConfirmation(item, label, Date.now()),
                            ),
                          )
                        }
                        onOpen={openThread}
                      />
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
          <aside
            className="nk-glass mx-4 mb-8 rounded-none px-2 py-5 sm:mx-8 @min-[1080px]:m-0 @min-[1080px]:h-full @min-[1080px]:overflow-y-auto @min-[1080px]:pt-8"
            style={{ paddingBottom: bottomClear }}
          >
            <DeskMovingNow rows={moving} onOpen={openThread} />
          </aside>
        </div>
      </div>
    </SidebarInset>
  );
}
