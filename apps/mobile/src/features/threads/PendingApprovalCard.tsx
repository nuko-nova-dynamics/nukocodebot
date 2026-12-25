import { Button } from "../../components/ui/Button";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts/providerPolicy";
import {
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { useEnvironmentScope } from "../../state/session";
import { useAnswerGuard } from "../nuko/useAnswerGuard"; // nuko:

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  /** Why it cannot be answered from here, in place of the missing-permission line. */
  readonly unavailableNotice?: string;
  readonly nukoTitle?: string; // nuko: drawn on Home's open decision, which has its own frame
  readonly nukoMore?: ReactNode;
  readonly nukoPicked?: ProviderApprovalDecision | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

// nuko: Home shows yes and no first; wider permissions sit behind one line.
const isPlainAnswer = (option: ProviderApprovalOption) =>
  option.decision === "accept" || option.decision === "decline" || option.decision === "cancel";

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const locale = useFormattingLocale();
  const options: ReadonlyArray<ProviderApprovalOption> = props.approval.options ?? [
    { decision: "accept", label: gt`Allow once` },
    { decision: "acceptForSession", label: gt`Allow session` },
    {
      decision: "decline",
      label: gt({ context: "verb, rejects the approval request" })`Decline`,
    },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled = !canRespond || props.respondingApprovalId === props.approval.requestId;
  const [explanationOpen, setExplanationOpen] = useState(false);
  // nuko: a tap meant for the request just answered never answers this one.
  const guard = useAnswerGuard(props.approval.requestId);
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = props.approval;
  const detail =
    !pushHooks && props.approval.detail ? approvalTextParts(props.approval.detail) : null;
  const focus = props.nukoTitle !== undefined; // nuko:
  const picked = props.nukoPicked ?? null; // nuko:
  const [moreOpen, setMoreOpen] = useState(false); // nuko:
  const command = focus && props.approval.requestKind === "command"; // nuko:
  return (
    <View
      className={
        focus ? "gap-3" : "gap-2.5 rounded-[20px] border border-border bg-card-alt p-4" // nuko:
      }
    >
      {focus ? null : ( // nuko:
        <Text className="font-t3-bold text-2xs tracking-[1.1px] text-foreground-secondary">
          {gt`Approval needed`.toUpperCase()}
        </Text>
      )}
      <Text className={cn("font-t3-bold text-foreground", focus ? "px-1 text-xl" : "text-lg")}>
        {pushHooks
          ? m(PUSH_HOOKS_APPROVAL_QUESTION)
          : (props.nukoTitle ?? props.approval.appName ?? props.approval.requestKind)}
      </Text>
      {pushHooks ? (
        <View className="gap-1.5">
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
              <Text selectable className="font-sans text-sm leading-normal text-foreground">
                {row.name ? `${row.name}  ` : null}
                <Text className="font-mono text-sm text-foreground">{row.code}</Text>
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <View
          className={focus ? "gap-2 rounded-[16px] bg-subtle px-3.5 py-3" : "gap-2.5"} // nuko:
        >
          <ApprovalTextScroll parts={detail.parts} code={command} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text className="font-sans text-xs leading-normal text-warning-foreground">
                {gt`${plural(
                  { count: detail.hiddenLength },
                  {
                    one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`,
                    other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.`,
                  },
                )} The text ends with:`}
              </Text>
              <ApprovalTextScroll
                parts={detail.tail}
                fromEnd
                code={command} // nuko:
              />
            </>
          ) : null}
        </View>
      ) : null}
      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {props.approval.reason}
        </Text>
      ) : null}
      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <Text className="font-t3-bold text-xs text-foreground-secondary underline">
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      {warning ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">{warning}</Text>
      ) : null}
      {/* nuko: dimmed while another request was just answered */}
      <View className={cn(focus ? "flex-row flex-wrap gap-2" : "gap-2", guard.dimmed)}>
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .filter((option) => !focus || moreOpen || isPlainAnswer(option)) // nuko:
          .map((option) => (
            <View
              key={option.decision}
              className={
                focus ? (option.decision === "accept" ? "w-full" : "min-w-[45%] flex-1") : undefined
              } // nuko:
            >
              <Button
                label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
                tone={
                  option.decision === "accept"
                    ? "primary"
                    : option.decision === "decline" && !focus // nuko:
                      ? "danger"
                      : "secondary"
                }
                {...(picked === option.decision ? { icon: "checkmark" as const } : {})} // nuko:
                disabled={
                  (disabled && picked !== option.decision) || !props.canOperateThread // nuko:
                }
                accessibilityHint={guard.hint} // nuko:
                onPress={() =>
                  guard.press(() => props.onRespond(props.approval.requestId, option.decision))
                }
                fullWidth
              />
            </View>
          ))}
      </View>
      {
        // nuko:
        focus && moreOpen ? props.nukoMore : null
      }
      {
        // nuko:
        focus && !moreOpen && canRespond ? (
          <View className="-mb-2 items-center">
            <Button
              tone="text"
              label={gt({
                context: "button: show the wider permissions an approval offers",
              })`More ways to allow`}
              fullWidth
              onPress={() => setMoreOpen(true)}
            />
          </View>
        ) : null
      }
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {props.unavailableNotice ?? <T>This connection cannot respond to approvals.</T>}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Approval text in a height-capped box that scrolls on its own, so long prompts never push
 * the approval buttons off-screen. When `fromEnd` is set, the box opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly fromEnd?: boolean;
  readonly code?: boolean; // nuko:
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className="max-h-40 grow-0"
      nestedScrollEnabled
      alwaysBounceVertical={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} code={props.code === true} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly code: boolean; // nuko:
}) {
  return (
    <Text
      className={cn(
        "leading-normal",
        props.code
          ? "font-mono text-base text-foreground"
          : "font-sans text-sm text-foreground-secondary",
      )}
    >
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
