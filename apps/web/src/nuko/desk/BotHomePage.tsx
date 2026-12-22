import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botHasUnseenMessage } from "@t3tools/client-runtime/state/bot-avatar";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type BotGroups,
  botWorkersBoard,
  groupBots,
} from "@t3tools/client-runtime/state/thread-grouping";
import { AuthOrchestrationOperateScope, nukoBotLatestLine } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { ArrowUpIcon, PlusIcon } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { resolveBotStatus } from "~/components/bot/botStatus";
import { openNewBotDialog } from "~/components/chat/NewBotDialog";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn, newMessageId } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useNukoSidebarLayout } from "~/nuko/botUi/sidebarLayout";
import { NavCountBadge } from "~/nuko/layout/navEntries";
import { homeBot } from "~/nuko/layout/navModel.logic";
import { botKeyOf, useNeedsYouCounts } from "~/nuko/layout/useNeedsYou";
import { useAtomValue } from "@effect/atom-react";
import { botFilesEnvironment } from "~/state/botFiles";
import { useQuietThreadShells } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { DeskControls, DeskDensityContext } from "./deskParts";
import { buildHomeFeed, type HomeFeedEvent } from "./homeFeed.logic";
import { useDeskQueue, useMachineById, useOpenDeskThread } from "./useDeskQueue";

/** How many of the Bots' workers are at work now. */
function countRunning(groups: BotGroups<EnvironmentThreadShell>): number {
  return groups.bots.reduce(
    (sum, bot) => sum + botWorkersBoard(groups, botKeyOf(bot)).working.length,
    0,
  );
}

/** The first line: what needs the user, then what runs. Plain words, no tally tiles. */
function HomeStatus(props: { needs: number; running: number }) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <h2 className="text-lg font-semibold text-foreground text-balance">
        {props.needs === 0
          ? gt`Nothing needs you right now.`
          : gt`${plural({ count: props.needs }, { one: part`One thing needs you.`, other: part`${{ count: props.needs }} things need you.` })}`}
      </h2>
      <p className="text-sm text-muted-foreground">
        {props.running === 0
          ? gt`No workers are running.`
          : gt`${plural({ count: props.running }, { one: part`One worker is running.`, other: part`${{ count: props.running }} workers are running.` })}`}
      </p>
    </div>
  );
}

/** What the user wrote on Bot home, and the Bot it was written to: its environment and thread. */
interface HomeDraft {
  readonly text: string;
  readonly to: string;
  readonly toName: string;
  /** The machine of the Bot it was written to, to tell two Bots with one name apart. */
  readonly toMachine: EnvironmentThreadShell["environmentId"];
}

/**
 * A message to the chief, sent as the Bot's own chat sends one; the chat opens to show the reply.
 * Enter sends, Shift+Enter starts a new line. The draft keeps the Bot it was written to: when the
 * addressee changes under it (the chief's machine connects after the user began, while another
 * Bot stood in), the draft says who it now goes to and waits for a Send that names that Bot.
 */
function HomeComposer(props: { bot: EnvironmentThreadShell }) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { bot } = props;
  const botKey = botKeyOf(bot);
  const [draft, setDraft] = useState<HomeDraft>({
    text: "",
    to: botKey,
    toName: bot.title,
    toMachine: bot.environmentId,
  });
  const [sending, setSending] = useState(false);
  // The text as last typed, read when a send returns, after the state it began with has moved on.
  const typedText = useRef("");
  const canSend = useEnvironmentScope(bot.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const written = draft.text.trim();
  // An empty draft simply follows the addressee; a written one keeps its own.
  const moved = written.length > 0 && draft.to !== botKey;
  // Two Bots can share a name: the new one is then named with its machine, when that differs.
  const machines = useMachineById();
  const sameName = draft.toName === bot.title;
  const newMachine = machines.get(bot.environmentId);
  const newName =
    sameName && draft.toMachine !== bot.environmentId && newMachine
      ? `${bot.title} (${newMachine})`
      : bot.title;
  const ready = canSend && !sending && written.length > 0;
  const send = async () => {
    if (!ready) return;
    const sentText = draft.text;
    // The page this send began on. A slow send that returns after the user opened another page
    // leaves them there.
    const from = router.state.location.state.__TSR_key ?? router.state.location.href;
    setSending(true);
    const result = await startTurn({
      environmentId: bot.environmentId,
      input: {
        threadId: bot.id,
        modelSelection: bot.modelSelection,
        message: { messageId: newMessageId(), role: "user", text: written, attachments: [] },
        runtimeMode: bot.runtimeMode,
        interactionMode: bot.interactionMode,
      },
    });
    setSending(false);
    if (result._tag !== "Success") {
      toastManager.add({ type: "error", title: gt`Could not send to ${{ name: bot.title }}` });
      return;
    }
    // Text typed while it was on its way stays, and so does the user: the draft lives only here,
    // so opening the chat would drop it.
    const typedMore = typedText.current !== sentText;
    setDraft((current) =>
      current.text === sentText
        ? { text: "", to: botKey, toName: bot.title, toMachine: bot.environmentId }
        : current,
    );
    if (typedMore) return;
    typedText.current = "";
    if ((router.state.location.state.__TSR_key ?? router.state.location.href) !== from) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(bot.environmentId, bot.id)),
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    // A draft whose addressee changed waits for "Send to …".
    if (!moved) void send();
  };
  const label = gt({ context: "placeholder: write to a Bot from Bot home" })`Message ${{
    name: bot.title,
  }}`;
  return (
    <div className="flex flex-col gap-2">
      <form
        data-nuko-home-composer=""
        className="group/composer flex items-end gap-2 rounded-xl border border-border bg-card py-2 ps-3.5 pe-2 transition-[border-color,box-shadow] duration-150 ease-out focus-within:border-(--nuko-focus-edge) motion-reduce:transition-none"
        onSubmit={(event) => {
          event.preventDefault();
          if (!moved) void send();
        }}
      >
        <textarea
          aria-label={label}
          placeholder={label}
          value={draft.text}
          rows={1}
          disabled={!canSend}
          onChange={(event) => {
            const text = event.currentTarget.value;
            typedText.current = text;
            // Typing into an empty draft writes to the Bot shown; a written draft keeps its own.
            setDraft((current) =>
              current.text.trim().length === 0
                ? { text, to: botKey, toName: bot.title, toMachine: bot.environmentId }
                : { ...current, text },
            );
          }}
          onKeyDown={onKeyDown}
          className="max-h-40 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1 text-base leading-6 text-foreground outline-none field-sizing-content placeholder:text-muted-foreground disabled:cursor-not-allowed sm:text-sm"
        />
        <DeskControls>
          <Button type="submit" size="icon-sm" disabled={!ready || moved} aria-label={gt`Send`}>
            <ArrowUpIcon aria-hidden strokeWidth={2} />
          </Button>
        </DeskControls>
      </form>
      <div role="status" className="empty:hidden">
        {moved ? (
          <div
            data-nuko-home-recipient=""
            className="flex flex-wrap items-center gap-x-3 gap-y-1.5 ps-1 text-sm text-muted-foreground"
          >
            <span className="min-w-0">
              {sameName
                ? gt({
                    context:
                      "Bot home: the draft's addressee changed to another Bot with the same name before it was sent",
                  })`A different Bot named ${{ name: newName }} now gets this.`
                : gt({
                    context: "Bot home: the draft's addressee changed before it was sent",
                  })`This now goes to ${{ name: bot.title }}, not ${{ previous: draft.toName }}.`}
            </span>
            <DeskControls>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!ready}
                onClick={() => {
                  setDraft((current) => ({
                    ...current,
                    to: botKey,
                    toName: bot.title,
                    toMachine: bot.environmentId,
                  }));
                  void send();
                }}
              >
                {gt({ context: "button: send the Bot home draft to its new addressee" })`Send to ${{
                  name: newName,
                }}`}
              </Button>
            </DeskControls>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A Bot as a contact on a phone's Bots page: face, name, latest line, and its counts. */
function ContactRow(props: {
  bot: EnvironmentThreadShell;
  groups: BotGroups<EnvironmentThreadShell>;
  count: number;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bot } = props;
  const key = botKeyOf(bot);
  const status = resolveBotStatus(bot, botWorkersBoard(props.groups, key));
  const line = nukoBotLatestLine(bot.botConfig);
  const unseen = botHasUnseenMessage(bot);
  const working = status.state === "working" || status.state === "thinking";
  return (
    <li>
      <button
        type="button"
        aria-label={
          props.count > 0
            ? gt`${{ name: bot.title }}, ${{ count: props.count }} need you`
            : bot.title
        }
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(bot.environmentId, bot.id)),
          })
        }
        className="flex min-h-14 w-full min-w-0 items-center gap-3 rounded-lg px-3 py-2 text-left outline-none active:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="relative flex shrink-0">
          <BotAvatar
            threadId={bot.id}
            choice={bot.botConfig?.avatar}
            state={status.state}
            mood={status.mood}
            size={40}
          />
          {working ? (
            <span
              aria-hidden
              className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-background bg-(--nuko-working)"
            />
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-base",
                unseen ? "font-semibold" : "font-medium",
              )}
            >
              {bot.title}
            </span>
            {line === undefined ? null : (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                <RelativeTime timestamp={line.at} />
              </span>
            )}
          </span>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              {line?.text === undefined
                ? working
                  ? gt`Working`
                  : " "
                : line.byUser
                  ? gt({
                      context: "a Bot list row showing the start of the user's own last message",
                    })`You: ${{ text: line.text }}`
                  : line.text}
            </span>
            <NavCountBadge count={props.count} />
          </span>
        </span>
      </button>
    </li>
  );
}

function FeedLine(props: { event: HomeFeedEvent<EnvironmentThreadShell> }) {
  const gt = useGT();
  const openThread = useOpenDeskThread();
  const { event } = props;
  const what =
    event.kind === "message"
      ? event.text
      : event.kind === "finished"
        ? gt({
            context: "Bot home feed: a worker thread finished",
          })`Finished ${{ title: event.text }}`
        : event.kind === "failed"
          ? gt({
              context: "Bot home feed: a worker thread failed",
            })`Failed: ${{ title: event.text }}`
          : event.kind === "stopped"
            ? gt({
                context: "Bot home feed: a worker thread was stopped before it finished",
              })`Stopped ${{ title: event.text }}`
            : gt({
                context: "Bot home feed: a Bot started a worker thread",
              })`Started ${{ title: event.text }}`;
  return (
    <li>
      <button
        type="button"
        onClick={() => openThread(event.opens, event.bot)}
        className="grid w-full min-w-0 grid-cols-[4.5rem_1.5rem_minmax(0,1fr)] items-start gap-x-3 rounded-md px-2 py-2.5 text-left outline-none transition-colors duration-150 ease-out hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
      >
        <span className="pt-0.5 text-xs text-muted-foreground tabular-nums">
          <RelativeTime timestamp={event.at} />
        </span>
        <span className="flex pt-px">
          <BotAvatar
            threadId={event.bot.id}
            choice={event.bot.botConfig?.avatar}
            state="idle"
            size={20}
          />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium text-foreground">{event.bot.title}</span>
          <span
            className={cn(
              "line-clamp-2 text-sm break-words",
              event.kind === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {what}
          </span>
          {event.kind === "failed" && event.reason !== undefined ? (
            <span className="line-clamp-2 text-sm break-words text-muted-foreground">
              {event.reason}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function NoBots() {
  const gt = useGT();
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(null);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  return (
    <div className="flex flex-col items-start gap-3">
      <h2 className="text-lg font-semibold">
        <T>No Bots yet</T>
      </h2>
      <p className="text-sm text-muted-foreground">
        <T>A Bot keeps a chat with you and runs threads for you. Make one to start.</T>
      </p>
      {environmentId === null || !canCreate ? null : (
        <DeskControls>
          <Button onClick={() => openNewBotDialog(environmentId)}>
            <PlusIcon aria-hidden />
            {gt`New Bot`}
          </Button>
        </DeskControls>
      )}
    </div>
  );
}

/**
 * Bot home: the page the Bots-first layout opens on. A message line to the chief, everything that
 * needs the user as cards that answer in place, and what the Bots did lately. On a phone it is the
 * Bots tab, so the Bots themselves list here too, under what needs the user.
 */
export function BotHomePage() {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const groups = groupBots(threads);
  const chief = homeBot(groups.bots);
  const { layout } = useNukoSidebarLayout();
  const hidden = new Set(layout?.hidden ?? []);
  // The chief first, as the sidebar lists them; hidden Bots stay hidden here too.
  const contacts = (
    chief === null ? [] : [chief, ...groups.bots.filter((bot) => bot !== chief)]
  ).filter((bot) => !hidden.has(botKeyOf(bot)));
  const needsYou = useNeedsYouCounts();
  const { queue, shown, card } = useDeskQueue();
  const feed = buildHomeFeed(groups);
  const title = gt({ context: "page title: the Bots-first layout's overview" })`Home`;
  return (
    <SidebarInset
      {...workspaceAreaProps("bots", 1, title)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 truncate text-sm font-medium">{title}</h1>
        </WorkspacePageHeader>
        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-10 px-4 pt-8 pb-12 sm:px-8 md:pt-12">
            {chief === null ? (
              <NoBots />
            ) : (
              <section
                aria-label={gt`Message ${{ name: chief.title }}`}
                className="flex flex-col gap-5"
              >
                <div className="flex items-center gap-3.5">
                  <span className="flex shrink-0">
                    <BotAvatar
                      threadId={chief.id}
                      choice={chief.botConfig?.avatar}
                      state={
                        resolveBotStatus(chief, botWorkersBoard(groups, botKeyOf(chief))).state
                      }
                      size={44}
                      live
                    />
                  </span>
                  <HomeStatus needs={queue.length} running={countRunning(groups)} />
                </div>
                <HomeComposer bot={chief} />
              </section>
            )}
            <section aria-labelledby="home-needs-you" className="flex flex-col gap-4">
              <h2
                id="home-needs-you"
                className="flex items-baseline gap-2.5 text-base font-semibold"
              >
                <T>Needs you</T>
                {queue.length === 0 ? null : (
                  <span className="font-normal text-muted-foreground tabular-nums">
                    {queue.length}
                  </span>
                )}
              </h2>
              {shown.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Bots will bring the next decision here.</T>
                </p>
              ) : (
                <DeskDensityContext value="full">
                  <ul aria-label={gt`Needs you`} className="flex flex-col gap-3">
                    {shown.map(card)}
                  </ul>
                </DeskDensityContext>
              )}
            </section>
            {contacts.length === 0 ? null : (
              <section aria-labelledby="home-bots" className="flex flex-col gap-2 md:hidden">
                <h2 id="home-bots" className="text-base font-semibold">
                  <T>Bots</T>
                </h2>
                <ul className="-mx-3 flex flex-col">
                  {contacts.map((bot) => (
                    <ContactRow
                      key={scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id))}
                      bot={bot}
                      groups={groups}
                      count={needsYou.countByBot.get(botKeyOf(bot)) ?? 0}
                    />
                  ))}
                </ul>
              </section>
            )}
            {feed.length === 0 ? null : (
              <section aria-labelledby="home-happening" className="flex flex-col gap-2">
                <h2 id="home-happening" className="text-base font-semibold">
                  <T>What's been happening</T>
                </h2>
                <ul className="-mx-2 flex flex-col">
                  {feed.map((event) => (
                    <FeedLine key={event.key} event={event} />
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
