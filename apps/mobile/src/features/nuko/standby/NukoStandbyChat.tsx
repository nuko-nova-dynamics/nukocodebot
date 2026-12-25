import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  answeredOnStandbyLabel,
  beginStandbySend,
  discardStandbySend,
  exchangeNote,
  finishStandbySend,
  hasHeldStandbyText,
  mergeBotIdentities,
  newStandbyMessageId,
  reconcileStandbySends,
  resumeStandbySend,
  runningOnStandbyLabel,
  standbyAccepts,
  standbyComposerAtom,
  standbyIdentityKey,
  standbyStateNote,
} from "@t3tools/client-runtime/nuko/standby-chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  StandbyBotRef,
  StandbyChatCopy,
  StandbyExchange,
} from "@t3tools/contracts/nuko/standbyChat";
import { useGT, useMessages } from "gt-react-native";
import { ScrollView, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Notice } from "../../../components/ui/Notice";
import { RowPressable } from "../../../components/ui/RowPressable";
import { useBarOverlap, useContentBottomInset } from "../../../components/ui/useBarInset";
import { cn } from "../../../lib/cn";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { uuidv4 } from "../../../lib/uuid";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { BotAvatar } from "../../bots/BotAvatar";
import { botRowAppearance } from "../../bots/bot-row-appearance";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { THREAD_LIST_ROW_CONTENT_CLASS_NAME } from "../../threads/thread-list-row-appearance";
import { botRefOf, standbyChatEnvironment, useStandbyCopies, useStandbyRoute } from "./chatState";

function Exchange(props: {
  readonly exchange: StandbyExchange;
  readonly answeredOnStandby: boolean;
}) {
  const messages = useMessages();
  const { exchange } = props;
  const note = exchangeNote(exchange, messages);
  return (
    <View className="gap-1.5">
      <View className="max-w-[85%] self-end rounded-2xl bg-secondary px-3 py-2">
        <Text selectable className="text-base text-foreground">
          {exchange.text}
        </Text>
      </View>
      {exchange.reply === null ? null : (
        <Text selectable className="max-w-[85%] text-base text-foreground">
          {exchange.reply}
        </Text>
      )}
      {props.answeredOnStandby || note !== null ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {[props.answeredOnStandby ? answeredOnStandbyLabel(messages) : null, note]
            .filter((part) => part !== null)
            .join(" · ")}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * A bot's chat on its standby, for when home cannot be reached.
 */
export function NukoStandbyChat(props: {
  readonly botRef: StandbyBotRef;
  readonly copy: StandbyChatCopy;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { copy } = props;
  const barOverlap = useBarOverlap();
  const bottomInset = useContentBottomInset();
  const view = useEnvironmentQuery(
    standbyChatEnvironment.view({ environmentId: copy.standbyEnvironmentId, input: props.botRef }),
  );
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
    const messageId = newStandbyMessageId(uuidv4);
    const text = composer.draft;
    setComposer((current) => beginStandbySend(current, messageId));
    void deliver(messageId, text);
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" automaticOffset>
      <View className="gap-1 px-4 pb-2" style={{ paddingTop: barOverlap + 12 }}>
        <Text className="text-lg font-t3-medium text-foreground" numberOfLines={1}>
          {copy.name}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted" accessibilityRole="header">
          {runningOnStandbyLabel(messages)}
        </Text>
        <View className="self-start">
          <Button
            size="compact"
            label={gt`Back to home view`}
            onPress={() => setComposer((current) => ({ ...current, chosen: false }))}
          />
        </View>
      </View>
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-4 px-4 py-3"
        keyboardShouldPersistTaps="handled"
      >
        {view.data?.summary == null || view.data.summary === "" ? null : (
          <View className="gap-1 rounded-2xl border border-border px-3 py-2">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Where the chat stood when home was last copied`}
            </Text>
            <Text selectable className="text-base text-foreground">
              {view.data.summary}
            </Text>
          </View>
        )}
        {(view.data?.exchanges ?? []).map((exchange) => (
          <Exchange key={exchange.messageId} exchange={exchange} answeredOnStandby={false} />
        ))}
        {composer.sends.map((entry) => (
          <View key={entry.messageId} className="gap-1.5">
            <View className="max-w-[85%] self-end rounded-2xl bg-secondary px-3 py-2">
              <Text selectable className="text-base text-foreground">
                {entry.text}
              </Text>
            </View>
            {entry.status !== "uncertain" ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Sending`}
              </Text>
            ) : (
              <View className="gap-2">
                <Text textRole="footnote" className="text-warning-foreground">
                  {gt`Not confirmed. The standby may or may not have it.`}
                </Text>
                <View className="flex-row gap-2">
                  <Button
                    size="compact"
                    label={gt`Send again`}
                    disabled={!accepts}
                    onPress={() => {
                      setComposer((current) => resumeStandbySend(current, entry.messageId));
                      void deliver(entry.messageId, entry.text);
                    }}
                  />
                  <Button
                    size="compact"
                    tone="text"
                    label={gt`Move back to draft`}
                    onPress={() =>
                      setComposer((current) => discardStandbySend(current, entry.messageId))
                    }
                  />
                </View>
              </View>
            )}
          </View>
        ))}
      </ScrollView>
      {stateNote === null ? null : (
        <Text textRole="footnote" className="px-4 pb-2 text-warning-foreground">
          {stateNote}
        </Text>
      )}
      <View className="flex-row items-end gap-2 px-4" style={{ paddingBottom: bottomInset + 16 }}>
        <TextInput
          accessibilityLabel={gt`Message`}
          multiline
          value={composer.draft}
          onChangeText={(draft) => setComposer((current) => ({ ...current, draft }))}
          className="max-h-40 min-h-[44px] flex-1 rounded-2xl bg-secondary px-3 py-2 text-base text-foreground"
        />
        <Button
          label={gt`Send`}
          disabled={!accepts || composer.draft.trim() === ""}
          onPress={submit}
        />
      </View>
    </KeyboardAvoidingView>
  );
}

/** Shown while a direct check finds home unreachable and a standby holds a copy of this bot. */
export function NukoStandbyOffer(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { copy, route, setChosen } = useStandbyRoute(props.threadRef);
  if (copy === null || route !== "offer") return null;
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice
        message={gt`Home is not reachable. ${{ name: copy.name }} can answer from its standby; your draft stays here.`}
        icon="exclamationmark.triangle"
        floating
      />
      <View className="self-start">
        <Button size="compact" label={gt`Use standby`} onPress={() => setChosen(true)} />
      </View>
    </View>
  );
}

export function NukoStandbyRecovery(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const input = botRefOf(props.threadRef);
  const [composer, setComposer] = useAtom(standbyComposerAtom(standbyIdentityKey(input)));
  useEnvironmentQuery(
    composer.sends.length === 0
      ? null
      : standbyChatEnvironment.imported({ environmentId: input.homeEnvironmentId, input }),
  );
  if (!hasHeldStandbyText(composer)) return null;
  return (
    <ScrollView
      accessibilityLabel={gt`Standby chat`}
      className="max-h-40"
      contentContainerClassName="gap-3 px-4 pb-3"
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
    >
      {composer.draft === "" ? null : (
        <View className="gap-1">
          <Text className="font-t3-medium">{gt`Standby draft`}</Text>
          <Text selectable>{composer.draft}</Text>
          <View className="flex-row gap-2">
            <Button
              size="compact"
              label={gt`Copy`}
              onPress={() => copyTextWithHaptic(composer.draft)}
            />
            <Button
              size="compact"
              tone="text"
              label={gt`Clear`}
              onPress={() => setComposer((current) => ({ ...current, draft: "" }))}
            />
          </View>
        </View>
      )}
      {composer.sends.map((entry) => (
        <View key={entry.messageId} className="gap-1">
          <Text selectable>{entry.text}</Text>
          <Text
            textRole="footnote"
            className="text-foreground-muted"
            accessibilityLiveRegion="polite"
          >
            {entry.status === "uncertain"
              ? gt`Not confirmed. The standby may or may not have it.`
              : gt`Sending`}
          </Text>
          {entry.status === "uncertain" ? (
            <View className="self-start">
              <Button
                size="compact"
                tone="text"
                label={gt`Move back to draft`}
                onPress={() =>
                  setComposer((current) => discardStandbySend(current, entry.messageId))
                }
              />
            </View>
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}

/** What the standby answered while home was away, in home's chat after hand-back. */
function NukoImportedExchanges(props: { readonly threadRef: ScopedThreadRef }) {
  const view = useEnvironmentQuery(
    standbyChatEnvironment.imported({
      environmentId: props.threadRef.environmentId,
      input: botRefOf(props.threadRef),
    }),
  );
  // The latest few: this sits above the composer, which has a fixed share of the screen.
  const exchanges = view.data?.state === "home" ? view.data.exchanges.slice(-3) : [];
  if (exchanges.length === 0) return null;
  return (
    <View className="gap-4 px-4 pb-3">
      {exchanges.map((exchange) => (
        <Exchange key={exchange.messageId} exchange={exchange} answeredOnStandby />
      ))}
    </View>
  );
}

export function NukoStandbyComposerNotices(props: { readonly threadRef: ScopedThreadRef }) {
  return (
    <>
      <NukoStandbyOffer threadRef={props.threadRef} />
      <NukoStandbyRecovery threadRef={props.threadRef} />
      <NukoImportedExchanges threadRef={props.threadRef} />
    </>
  );
}

/** A bot row's status while the owner uses its standby. */
export function NukoStandbyRowLabel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly className: string;
}) {
  const key = standbyIdentityKey(botRefOf(props.threadRef));
  const chosen = useAtomValue(standbyComposerAtom(key)).chosen;
  return chosen ? <ChosenRowLabel {...props} /> : null;
}

function ChosenRowLabel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly className: string;
}) {
  const messages = useMessages();
  const { route } = useStandbyRoute(props.threadRef);
  if (route !== "standby") return null;
  return (
    <Text className={cn("shrink-0 text-xs", props.className)} numberOfLines={1}>
      {runningOnStandbyLabel(messages)}
    </Text>
  );
}

/**
 * Bots the client knows only from a standby's copy (home never seen, such as a cold start with home
 * offline). A bot with a home row is that row; these open the same route, so there is one entry.
 */
export function NukoStandbyOnlyRows(props: {
  readonly bots: ReadonlyArray<EnvironmentThreadShell>;
  readonly pane: "screen" | "sidebar";
  readonly selectedThreadKey: string | null;
}) {
  const copies = useStandbyCopies();
  const selectDetail = useSelectWorkspaceDetail();
  const entries = mergeBotIdentities(props.bots, copies).filter((entry) => entry.home === null);
  return entries.map((entry) => {
    const threadRef = scopeThreadRef(entry.homeEnvironmentId, entry.botThreadId);
    const selected =
      props.selectedThreadKey === scopedThreadKey(entry.homeEnvironmentId, entry.botThreadId);
    const appearance = botRowAppearance(props.pane, selected);
    return (
      <RowPressable
        key={entry.key}
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        className={appearance.className}
        accessibilityRole="button"
        accessibilityLabel={entry.name}
        accessibilityState={{ selected }}
        onPress={() =>
          selectDetail({
            name: "Thread",
            params: {
              environmentId: String(threadRef.environmentId),
              threadId: String(threadRef.threadId),
            },
          })
        }
      >
        <View
          className={cn(
            THREAD_LIST_ROW_CONTENT_CLASS_NAME,
            "min-h-[44px] flex-row items-center gap-3 py-2",
            props.pane === "sidebar" && "px-3",
          )}
        >
          <BotAvatar threadId={entry.botThreadId} choice={undefined} state="idle" size={26} />
          <Text
            className={cn(
              "min-w-0 flex-1 text-base font-t3-medium",
              appearance.foregroundClassName,
            )}
            numberOfLines={1}
          >
            {entry.name}
          </Text>
          <NukoStandbyRowLabel
            threadRef={threadRef}
            className={appearance.mutedForegroundClassName}
          />
        </View>
      </RowPressable>
    );
  });
}
