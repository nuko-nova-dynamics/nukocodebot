import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  answeredOnStandbyLabel,
  beginStandbySend,
  discardStandbySend,
  exchangeNote,
  finishStandbySend,
  hasHeldStandbyText,
  newStandbyMessageId,
  reconcileStandbySends,
  resumeStandbySend,
  runningOnStandbyLabel,
  standbyAccepts,
  standbyComposerAtom,
  standbyIdentityKey,
  standbyStateNote,
} from "@t3tools/client-runtime/nuko/standby-chat";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  StandbyBotRef,
  StandbyChatCopy,
  StandbyExchange,
} from "@t3tools/contracts/nuko/standbyChat";
import { T, useGT, useMessages, Var } from "gt-react";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { mergeBotIdentities } from "@t3tools/client-runtime/nuko/standby-chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { BotAvatar } from "~/components/bot/BotAvatar";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { randomUUID } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { standbyChatEnvironment } from "./state";
import { botRefOf, useStandbyCopies, useStandbyRoute } from "./useStandbyRoute";

function Exchange(props: { exchange: StandbyExchange; answeredOnStandby: boolean }) {
  const messages = useMessages();
  const { exchange } = props;
  const note = exchangeNote(exchange, messages);
  return (
    <li className="flex flex-col gap-1.5">
      <p className="ms-auto max-w-[85%] rounded-2xl bg-muted px-3 py-2 text-sm whitespace-pre-wrap">
        {exchange.text}
      </p>
      {exchange.reply === null ? null : (
        <p className="max-w-[85%] text-sm whitespace-pre-wrap">{exchange.reply}</p>
      )}
      <p className="text-2xs text-muted-foreground">
        {props.answeredOnStandby ? answeredOnStandbyLabel(messages) : null}
        {props.answeredOnStandby && note !== null ? " · " : null}
        {note}
      </p>
    </li>
  );
}

/**
 * A bot's chat on its standby, for when home cannot be reached.
 */
export function NukoStandbyChat(props: { botRef: StandbyBotRef; copy: StandbyChatCopy }) {
  const gt = useGT();
  const messages = useMessages();
  const { copy } = props;
  const target = { environmentId: copy.standbyEnvironmentId, input: props.botRef } as const;
  const view = useEnvironmentQuery(standbyChatEnvironment.view(target), messages);
  const canSend = useAtomValue(
    standbyChatEnvironment.send.permissionAtom(copy.standbyEnvironmentId),
  );
  const [stored, setComposer] = useAtom(standbyComposerAtom(standbyIdentityKey(props.botRef)));
  const send = useAtomCommand(standbyChatEnvironment.send, { reportFailure: false });
  const composer = view.data === null ? stored : reconcileStandbySends(stored, view.data);
  const accepts = canSend && standbyAccepts(view.data);
  const stateNote = view.data === null ? view.error : standbyStateNote(view.data, messages);

  const deliver = async (messageId: MessageId, text: string) => {
    const result = await send({
      environmentId: copy.standbyEnvironmentId,
      input: { ...props.botRef, messageId, text },
    });
    setComposer((current) => finishStandbySend(current, messageId, result));
    view.refresh();
  };

  const submit = () => {
    if (!accepts || composer.draft.trim() === "") return;
    const messageId = newStandbyMessageId(randomUUID);
    const text = composer.draft;
    setComposer((current) => beginStandbySend(current, messageId));
    void deliver(messageId, text);
  };

  const exchanges = view.data?.exchanges ?? [];
  return (
    <section aria-label={gt`Standby chat`} className="flex min-h-0 flex-1 flex-col gap-3 p-4 pt-12">
      <header className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <h1 className="truncate text-base font-medium">{copy.name}</h1>
          <p className="text-xs text-muted-foreground" role="status">
            {runningOnStandbyLabel(messages)}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setComposer((current) => ({ ...current, chosen: false }))}
        >
          <T>Back to home view</T>
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {view.data?.summary == null || view.data.summary === "" ? null : (
          <details className="rounded-lg border border-border px-3 py-2 text-sm">
            <summary className="cursor-pointer text-xs text-muted-foreground">
              <T>Where the chat stood when home was last copied</T>
            </summary>
            <p className="mt-2 whitespace-pre-wrap">{view.data.summary}</p>
          </details>
        )}
        <ul className="flex flex-col gap-4">
          {exchanges.map((exchange) => (
            <Exchange key={exchange.messageId} exchange={exchange} answeredOnStandby={false} />
          ))}
          {composer.sends.map((entry) => (
            <li key={entry.messageId} className="flex flex-col gap-1.5">
              <p className="ms-auto max-w-[85%] rounded-2xl bg-muted px-3 py-2 text-sm whitespace-pre-wrap">
                {entry.text}
              </p>
              {entry.status !== "uncertain" ? (
                <p className="text-2xs text-muted-foreground">
                  <T>Sending</T>
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-2xs text-warning-foreground">
                  <span role="status">
                    <T>Not confirmed. The standby may or may not have it.</T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!accepts}
                    onClick={() => {
                      setComposer((current) => resumeStandbySend(current, entry.messageId));
                      void deliver(entry.messageId, entry.text);
                    }}
                  >
                    <T>Send again</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setComposer((current) => discardStandbySend(current, entry.messageId))
                    }
                  >
                    <T>Move back to draft</T>
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
      {stateNote === null ? null : (
        <p className="text-xs text-warning-foreground" role="status">
          <Var>{stateNote}</Var>
        </p>
      )}
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Textarea
          aria-label={gt`Message`}
          value={composer.draft}
          onChange={(event) => {
            const draft = event.target.value;
            setComposer((current) => ({ ...current, draft }));
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <Button type="submit" disabled={!accepts || composer.draft.trim() === ""}>
          <T>Send</T>
        </Button>
      </form>
    </section>
  );
}

/** Shown below home's chat when home cannot be reached and a standby holds a copy. */
export function NukoStandbyOffer(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { copy, route, setChosen } = useStandbyRoute(props.threadRef);
  if (copy === null || route !== "offer") return null;
  return (
    <div
      className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-4 py-2 text-sm"
      role="status"
    >
      <span className="min-w-0">
        <T>
          Home is not reachable. <Var>{copy.name}</Var> can answer from its standby; your draft
          stays here.
        </T>
      </span>
      <Button size="sm" onClick={() => setChosen(true)}>
        {gt`Use standby`}
      </Button>
    </div>
  );
}

export function NukoStandbyRecovery(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const input = botRefOf(props.threadRef);
  const [composer, setComposer] = useAtom(standbyComposerAtom(standbyIdentityKey(input)));
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  useEnvironmentQuery(
    composer.sends.length === 0
      ? null
      : standbyChatEnvironment.imported({ environmentId: input.homeEnvironmentId, input }),
  );
  if (!hasHeldStandbyText(composer)) return null;
  return (
    <section
      aria-label={gt`Standby chat`}
      className="max-h-40 shrink-0 space-y-3 overflow-y-auto border-t border-border px-4 py-2 text-sm"
    >
      {composer.draft === "" ? null : (
        <div className="space-y-1">
          <p className="font-medium">
            <T>Standby draft</T>
          </p>
          <p className="whitespace-pre-wrap break-words">{composer.draft}</p>
          <div className="flex gap-2">
            <Button
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(composer.draft, undefined)}
            >
              {isCopied ? gt`Copied` : gt`Copy`}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setComposer((current) => ({ ...current, draft: "" }))}
            >
              <T>Clear</T>
            </Button>
          </div>
        </div>
      )}
      {composer.sends.map((entry) => (
        <div key={entry.messageId} className="space-y-1">
          <p className="whitespace-pre-wrap break-words">{entry.text}</p>
          <p className="text-muted-foreground" role="status">
            {entry.status === "uncertain"
              ? gt`Not confirmed. The standby may or may not have it.`
              : gt`Sending`}
          </p>
          {entry.status === "uncertain" ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setComposer((current) => discardStandbySend(current, entry.messageId))}
            >
              <T>Move back to draft</T>
            </Button>
          ) : null}
        </div>
      ))}
    </section>
  );
}

/** What the standby answered while home was away, in home's chat after hand-back. */
export function NukoImportedExchanges(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const view = useEnvironmentQuery(
    standbyChatEnvironment.imported({
      environmentId: props.threadRef.environmentId,
      input: botRefOf(props.threadRef),
    }),
    messages,
  );
  const exchanges = view.data?.state === "home" ? view.data.exchanges : [];
  if (exchanges.length === 0) return null;
  return (
    <section aria-label={gt`Answered on standby`} className="border-t border-border p-4">
      <ul className="flex flex-col gap-4">
        {exchanges.map((exchange) => (
          <Exchange key={exchange.messageId} exchange={exchange} answeredOnStandby />
        ))}
      </ul>
    </section>
  );
}

/** A bot row's status while the owner uses its standby. */
export function NukoStandbyRowLabel(props: { threadRef: ScopedThreadRef }) {
  const key = standbyIdentityKey(botRefOf(props.threadRef));
  const chosen = useAtomValue(standbyComposerAtom(key)).chosen;
  return chosen ? <ChosenRowLabel threadRef={props.threadRef} /> : null;
}

function ChosenRowLabel(props: { threadRef: ScopedThreadRef }) {
  const messages = useMessages();
  const { route } = useStandbyRoute(props.threadRef);
  if (route !== "standby") return null;
  return (
    <span className="shrink-0 text-2xs text-sidebar-muted-foreground">
      {runningOnStandbyLabel(messages)}
    </span>
  );
}

/**
 * Bots the client knows only from a standby's copy (home never seen, such as a cold start with home
 * offline). A bot with a home row is that row; these open the same route, so there is one entry.
 */
export function NukoStandbyOnlyRows(props: {
  bots: ReadonlyArray<EnvironmentThreadShell>;
  routeThreadKey: string | null;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const copies = useStandbyCopies();
  const entries = mergeBotIdentities(props.bots, copies).filter((entry) => entry.home === null);
  return entries.map((entry) => {
    const threadRef = scopeThreadRef(entry.homeEnvironmentId, entry.botThreadId);
    return (
      <li key={entry.key}>
        <button
          type="button"
          aria-current={props.routeThreadKey === scopedThreadKey(threadRef) ? "page" : undefined}
          onClick={() => props.onNavigate(threadRef)}
          className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-sidebar-row-active"
        >
          <BotAvatar threadId={entry.botThreadId} choice={undefined} state="idle" size={20} />
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          <NukoStandbyRowLabel threadRef={threadRef} />
        </button>
      </li>
    );
  });
}
