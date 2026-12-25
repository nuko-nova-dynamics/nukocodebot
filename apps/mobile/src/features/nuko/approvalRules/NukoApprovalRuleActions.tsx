import {
  NUKO_APPROVAL_DELIVERY_WAIT_MS,
  type NukoAlwaysAllowApproval,
  nukoAlwaysAllow,
  nukoAlwaysAllowOffer,
  nukoApprovalDeliveryStatus,
  nukoWaitForApprovalDelivery,
} from "@t3tools/client-runtime/nuko/approval-rules";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Haptics from "expo-haptics";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { cn } from "../../../lib/cn";
import { appAtomRegistry } from "../../../state/atom-registry";
import { useEnvironmentScope, usePreparedConnection } from "../../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { checkApproval } from "../push/pushResponseRuntime";
import { useAnswerGuard } from "../useAnswerGuard";
import { NukoApprovalRuleSheet } from "./NukoApprovalRuleSheet";
import { useNukoApprovalRules } from "./useNukoApprovalRules";

/**
 * "Always allow next time" on a worker's approval: approves this request and saves an Allow rule
 * for this kind of action, whose text it shows before the tap. As on the web, it shows only to a
 * device that can both answer the worker and change the Bot's rules.
 */
export function NukoAlwaysAllowButton(props: {
  readonly botRef: ScopedThreadRef | null;
  readonly worker: ScopedThreadRef;
  readonly approval: NukoAlwaysAllowApproval & { readonly requestId: RuntimeRequestId };
  readonly className?: string;
}) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.botRef);
  const connected = Option.isSome(usePreparedConnection(props.worker.environmentId));
  const canRespond = useEnvironmentScope(props.worker.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const guard = useAnswerGuard(props.approval.requestId);
  const offer =
    props.botRef === null || !editor.isBot || !editor.canEdit || !canRespond || !connected
      ? null
      : nukoAlwaysAllowOffer(editor.rules, props.approval);
  if (offer === null) return null;
  const tap = async () => {
    if (busy) return false;
    setBusy(true);
    const outcome = await nukoAlwaysAllow(offer, {
      approve: () =>
        respond({
          environmentId: props.worker.environmentId,
          input: {
            threadId: props.worker.threadId,
            requestId: props.approval.requestId,
            decision: "accept",
          },
        }).then((answered) => answered._tag !== "Failure"),
      awaitDelivery: () =>
        nukoWaitForApprovalDelivery({
          registry: appAtomRegistry,
          atom: environmentThreadDetails.threadAtom(props.worker),
          requestId: props.approval.requestId,
          timeoutMs: NUKO_APPROVAL_DELIVERY_WAIT_MS,
        }),
      addRule: (text) => editor.add("allow", text),
    });
    const unsaved = offer.exists ? undefined : gt`The rule was not saved.`;
    if (outcome.kind === "not-approved") {
      const { environmentId, threadId } = props.worker;
      const now = await checkApproval(environmentId, threadId, props.approval.requestId);
      setBusy(false);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (now === "open") Dialog.alert(gt`Could not approve this request`, unsaved);
      else
        Dialog.alert(
          now === "answered"
            ? gt`This request was already answered`
            : gt`The connection dropped, so your answer may not have gone through. Open the thread to check.`,
          unsaved,
        );
      return now === "answered";
    }
    setBusy(false);
    if (outcome.kind === "not-delivered") {
      const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(props.worker));
      const failed = nukoApprovalDeliveryStatus(thread, props.approval.requestId) === "failed";
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Dialog.alert(
        failed
          ? gt`Your answer did not reach the worker`
          : gt`The worker has not confirmed your answer yet`,
        unsaved,
      );
    } else if (outcome.kind === "unsaved") {
      // The rule's own failure alert names the cause; the request itself went through.
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    } else {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
    return outcome.kind !== "not-delivered";
  };
  return (
    <View className={cn("gap-1.5", props.className)}>
      <View className={cn("flex-row", guard.dimmed)}>
        <Button
          size="compact"
          tone="secondary"
          icon="checkmark.shield"
          label={gt`Always allow next time`}
          loading={busy}
          accessibilityHint={guard.hint}
          onPress={() => guard.press(tap)}
        />
      </View>
      <Text textRole="label" className="text-foreground-muted">
        {offer.exists ? (
          <T>
            Your rule already says: <Var>{offer.ruleText}</Var>
          </T>
        ) : (
          <T>
            Adds the rule: <Var>{offer.ruleText}</Var>
          </T>
        )}
      </Text>
    </View>
  );
}

/** The quiet line a Bot's chat shows when a saved rule approved a worker's action. */
export function NukoAutoApprovedLine(props: {
  readonly botRef: ScopedThreadRef;
  readonly title: string;
  readonly ruleId: string;
  readonly onOpenWorker: () => void;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const label = gt`${{ title: props.title }}: auto-approved by your saved rule`;
  return (
    <View className="mb-2 flex-row items-center gap-1 px-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={props.onOpenWorker}
        className="min-h-11 min-w-0 flex-1 flex-row items-center gap-2 rounded-xl active:opacity-60"
      >
        <SymbolView
          name="checkmark.shield"
          size={13}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
        <Text className="min-w-0 flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
          {label}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit rule`}
        accessibilityHint={label}
        onPress={() => setEditing(true)}
        className="min-h-11 justify-center rounded-xl px-2 active:opacity-60"
      >
        <Text className="font-t3-medium text-sm text-primary-text">
          <T>Edit rule</T>
        </Text>
      </Pressable>
      {editing ? (
        <NukoApprovalRuleSheet
          botRef={props.botRef}
          target={{ kind: "rule", id: props.ruleId }}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </View>
  );
}

/** Approvals that lapsed with nobody answering, in the Bot's chat until the owner clears them. */
export function NukoApprovalLapses(props: { readonly threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.threadRef);
  const canDismiss = useEnvironmentScope(
    props.threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  if (!editor.isBot || editor.lapses.length === 0) return null;
  return (
    // Capped at about three rows, so many lapses never push the composer off a short screen. On
    // its own card, so the chat scrolling under it never shows through.
    <ScrollView
      accessibilityLabel={gt`Lapsed approvals`}
      className="mx-3.5 my-1 rounded-[20px] border border-border bg-card-alt"
      contentContainerClassName="ps-3 pe-1"
      style={{ maxHeight: 140 }}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      {editor.lapses.map((lapse) => (
        <View key={lapse.requestId} className="min-h-11 flex-row items-center gap-2">
          <SymbolView
            name="clock.badge.xmark"
            size={13}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text
            className="min-w-0 flex-1 font-sans text-sm text-foreground-muted"
            numberOfLines={2}
          >
            <T>
              No answer in time, so <Var>{editor.botName}</Var> didn't do this:{" "}
              <Var>{lapse.title}</Var>
            </T>
          </Text>
          {canDismiss ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Dismiss`}
              hitSlop={6}
              onPress={() => void editor.dismissLapse(lapse.requestId)}
              className="size-11 items-center justify-center rounded-full active:opacity-60"
            >
              <SymbolView
                name="xmark"
                size={12}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}
