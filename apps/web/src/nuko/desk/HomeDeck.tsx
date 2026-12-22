import { deskDecisionKey } from "@t3tools/client-runtime/nuko/desk";
import { homeDecisions, isDecision } from "@t3tools/client-runtime/nuko/home-brief";
import {
  getHomeFocus,
  HOME_TAP_GUARD_MS,
  openHomeDecision,
  skipHomeDecision,
  subscribeHomeFocus,
} from "@t3tools/client-runtime/nuko/home-focus";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";

import { DeskFocusCard, useStatement } from "./DeskCard";
import type { DeskCardItem } from "./deskParts";
import { useDeskQueue, useMachineById, useOpenDeskThread } from "./useDeskQueue";

const useHomeFocus = () => useSyncExternalStore(subscribeHomeFocus, getHomeFocus, getHomeFocus);

export interface HomeDeckState {
  readonly waiting: ReadonlyArray<DeskCardItem>;
  readonly receipt: { readonly label: string; readonly decidedAt: number } | null;
  readonly resolve: (item: DeskCardItem, label: string) => void;
}

export function useHomeDeck(): HomeDeckState {
  const { shown, confirmationOf, resolve } = useDeskQueue();
  const { skipped } = useHomeFocus();
  const decisions = homeDecisions(shown, skipped);
  const decided = shown.filter(isDecision).flatMap((item) => {
    const confirmation = confirmationOf(item);
    return confirmation === null ? [] : [{ item, ...confirmation }];
  });
  const latest = decided.reduce<(typeof decided)[number] | null>(
    (newest, entry) => (newest === null || entry.decidedAt > newest.decidedAt ? entry : newest),
    null,
  );
  return {
    waiting: decisions.filter((item) => confirmationOf(item) === null),
    receipt: latest,
    resolve,
  };
}

const threadOf = (item: DeskCardItem): ScopedThreadRef => {
  if (item.approval !== undefined) return item.approval.thread;
  if (item.work !== undefined) return item.work.thread;
  const thread = item.questionId !== undefined || item.worker === null ? item.bot : item.worker;
  return scopeThreadRef(thread.environmentId, thread.id);
};

const LETTERS = "abcdefg";
const typesText = (target: EventTarget) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.matches("input, textarea, select"));

function focusByLetter(event: KeyboardEvent<HTMLElement>) {
  if (event.metaKey || event.ctrlKey || event.altKey || typesText(event.target)) return;
  const place = event.key.length === 1 ? LETTERS.indexOf(event.key.toLowerCase()) : -1;
  if (place < 0) return;
  const options = event.currentTarget.querySelectorAll<HTMLButtonElement>(
    "button[data-nuko-option]",
  );
  const option = options[place];
  if (option === undefined) return;
  event.preventDefault();
  option.focus();
}

function DecisionCard(props: {
  kind: DeskCardItem["kind"];
  label: string;
  onShown: (card: HTMLElement) => void;
  children: ReactNode;
}) {
  const [shownAt] = useState(() => performance.now());
  return (
    <article
      ref={(node) => {
        if (node !== null) props.onShown(node);
      }}
      tabIndex={-1}
      aria-label={props.label}
      data-nuko-decision={props.kind}
      onKeyDown={focusByLetter}
      onClickCapture={(event: MouseEvent) => {
        if (event.detail === 0 || event.timeStamp - shownAt > HOME_TAP_GUARD_MS) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {props.children}
    </article>
  );
}

function WaitingRow(props: { item: DeskCardItem; skipped: boolean }) {
  const { item } = props;
  const statement = useStatement(item);
  return (
    <li>
      <button
        type="button"
        data-nuko-waiting-row=""
        onClick={() => openHomeDecision(deskDecisionKey(item))}
      >
        <BotAvatar
          threadId={item.bot.id}
          choice={item.bot.botConfig?.avatar}
          state="waiting"
          size={24}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-foreground">
            {item.kind === "proposal" ? (item.proposal?.reason ?? statement) : statement}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{item.bot.title}</span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {props.skipped ? (
            <T context="a decision the user put off for now">Skipped</T>
          ) : (
            <RelativeTime timestamp={item.since} />
          )}
        </span>
      </button>
    </li>
  );
}

export function HomeReceipt(props: { receipt: HomeDeckState["receipt"] }) {
  const { receipt } = props;
  return (
    <div role="status" className="min-w-0 flex-1">
      {receipt === null ? null : (
        <p
          key={receipt.decidedAt}
          data-nuko-receipt=""
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <CheckIcon
            aria-hidden
            strokeWidth={2.25}
            className="size-4 shrink-0 text-(--nuko-working)"
          />
          <span className="min-w-0 truncate">{receipt.label}</span>
        </p>
      )}
    </div>
  );
}

export function HomeDeck(props: { deck: HomeDeckState }) {
  const gt = useGT();
  const openThread = useOpenDeskThread();
  const machines = useMachineById();
  const { chosen, skipped } = useHomeFocus();
  const { waiting, resolve } = props.deck;
  const focusNext = useRef(false);
  const [shown, setShown] = useState<string | null>(null);
  const find = (key: string | null) => waiting.find((item) => deskDecisionKey(item) === key);
  const open = find(chosen) ?? find(shown) ?? waiting[0];
  const rest = waiting.filter((item) => item !== open);
  const decision = open === undefined ? null : deskDecisionKey(open);
  if (decision !== shown) setShown(decision);
  const work = open?.worker?.title ?? open?.work?.title ?? open?.routine?.title ?? null;
  const machine =
    open === undefined || machines.size < 2
      ? undefined
      : (open.machine ?? machines.get((open.worker ?? open.bot).environmentId));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {open === undefined || decision === null ? null : (
        <DecisionCard
          key={decision}
          onShown={(card) => {
            if (!focusNext.current) return;
            focusNext.current = false;
            card.focus({ preventScroll: true });
          }}
          label={gt({
            context: "the open decision on Home, then the Bot that asks",
          })`Decision for ${{ name: open.bot.title }}`}
          kind={open.kind}
        >
          <header className="flex min-w-0 items-center gap-3">
            <BotAvatar
              threadId={open.bot.id}
              choice={open.bot.botConfig?.avatar}
              state="waiting"
              size={40}
              live
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-foreground">
                {open.bot.title}
              </span>
              <span className="flex min-w-0 gap-2.5 text-xs text-muted-foreground tabular-nums">
                <span className="shrink-0">
                  <RelativeTime timestamp={open.since} />
                </span>
                {work === null ? null : <span className="min-w-0 truncate">{work}</span>}
                {machine === undefined ? null : <span className="min-w-0 truncate">{machine}</span>}
              </span>
            </span>
          </header>
          <DeskFocusCard
            decision={decision}
            item={open}
            onOpen={openThread}
            onResolved={(label) => {
              focusNext.current = true;
              resolve(open, label);
            }}
            footer={
              <>
                {rest.length === 0 ? null : (
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    onClick={() => {
                      focusNext.current = true;
                      setShown(null);
                      skipHomeDecision(decision);
                    }}
                  >
                    <T context="button: put off a decision and see the next one">Skip for now</T>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost-muted"
                  onClick={() => openThread(threadOf(open), open.bot)}
                >
                  {threadOf(open).threadId === open.bot.id ? <T>Open chat</T> : <T>Open thread</T>}
                </Button>
              </>
            }
          />
        </DecisionCard>
      )}
      {rest.length === 0 ? null : (
        <ul aria-label={gt`Waiting`} className="flex flex-col">
          {rest.map((item) => (
            <WaitingRow
              key={deskDecisionKey(item)}
              item={item}
              skipped={skipped.includes(deskDecisionKey(item))}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
