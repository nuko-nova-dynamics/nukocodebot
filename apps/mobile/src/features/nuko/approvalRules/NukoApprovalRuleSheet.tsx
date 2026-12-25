import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  NUKO_APPROVAL_RULE_TEXT_MAX_CHARS,
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
  type NukoApprovalRuleKind,
} from "@t3tools/contracts/nuko/approvalRules";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { Sheet } from "../../../components/ui/Sheet";
import { approvalRuleAddition, approvalRuleChange, approvalRuleOneLine } from "./approvalRuleForm";
import { useNukoApprovalRules } from "./useNukoApprovalRules";

/** What the rule sheet opens on: a new rule, or one saved rule by id. */
export type NukoApprovalRuleSheetTarget =
  | { readonly kind: "new" }
  | { readonly kind: "rule"; readonly id: string };

/** The name of a rule's type, as the web shows it. */
export function useKindLabel() {
  const gt = useGT();
  return (kind: NukoApprovalRuleKind) =>
    kind === "allow"
      ? gt({ context: "an approval rule that approves matching actions" })`Allow`
      : gt({ context: "an approval rule that hands matching actions to the user" })`Ask first`;
}

/** Adds a rule, or edits one rule's type and text and removes it, in a native sheet. */
export function NukoApprovalRuleSheet(props: {
  readonly botRef: ScopedThreadRef;
  readonly target: NukoApprovalRuleSheetTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.botRef);
  const [busy, setBusy] = useState(false);
  const ruleId = props.target.kind === "rule" ? props.target.id : null;
  const rule = editor.rules.find((candidate) => candidate.id === ruleId);
  const title = ruleId === null ? gt`New approval rule` : gt`Edit approval rule`;
  return (
    <Sheet title={title} onClose={props.onClose} dismissDisabled={busy}>
      {ruleId !== null && rule === undefined ? (
        <View className="p-5">
          <Text textRole="body" className="text-foreground-muted">
            <T>This rule was removed.</T>
          </Text>
        </View>
      ) : (
        <RuleForm
          key={rule?.id ?? "new"}
          rule={rule ?? null}
          rules={editor.rules}
          canEdit={editor.canEdit}
          busy={busy}
          onSubmit={(kind, text) => {
            setBusy(true);
            const saved =
              rule === undefined
                ? editor.add(kind, text).then((added) => added !== null)
                : editor.change(rule.id, { kind, text });
            return saved.then((ok) => {
              setBusy(false);
              if (!ok) return;
              void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              props.onClose();
            });
          }}
          onRemove={
            rule === undefined
              ? null
              : () => {
                  setBusy(true);
                  void editor.remove(rule.id).then((ok) => {
                    setBusy(false);
                    if (ok) props.onClose();
                  });
                }
          }
        />
      )}
    </Sheet>
  );
}

function RuleForm(props: {
  readonly rule: NukoApprovalRule | null;
  readonly rules: ReadonlyArray<NukoApprovalRule>;
  readonly canEdit: boolean;
  readonly busy: boolean;
  /** Resolves once the server answered; a refusal leaves the draft to fix. */
  readonly onSubmit: (kind: NukoApprovalRuleKind, text: string) => Promise<void>;
  readonly onRemove: (() => void) | null;
}) {
  const gt = useGT();
  const kindLabel = useKindLabel();
  const insets = useSafeAreaInsets();
  const [kind, setKind] = useState<NukoApprovalRuleKind>(props.rule?.kind ?? "allow");
  const [text, setText] = useState(props.rule?.text ?? "");
  // The saved rule the draft started from. When it changes elsewhere (web, another phone), an
  // untouched draft follows it; an edited one keeps what was typed and must load the new version
  // before Save, so neither side's change is lost without a word.
  const [base, setBase] = useState(props.rule);
  const touched = base !== null && (kind !== base.kind || text !== base.text);
  const changedElsewhere =
    props.rule !== null &&
    base !== null &&
    (props.rule.kind !== base.kind || props.rule.text !== base.text);
  if (changedElsewhere && !touched) {
    setBase(props.rule);
    setKind(props.rule!.kind);
    setText(props.rule!.text);
  }
  const conflict = changedElsewhere && touched;
  const loadSaved = () => {
    if (props.rule === null) return;
    setBase(props.rule);
    setKind(props.rule.kind);
    setText(props.rule.text);
  };
  // Two submits in one event batch see the old state, so the lock is a ref too.
  const submitting = useRef(false);
  const pending =
    props.rule === null
      ? approvalRuleAddition(props.rules, kind, text)
      : approvalRuleChange(props.rule, kind, text);
  const editable = props.canEdit && !props.busy;
  const submit = () => {
    if (pending === null || !editable || conflict || submitting.current) return;
    submitting.current = true;
    void props.onSubmit(pending.kind, pending.text).then(() => {
      submitting.current = false;
    });
  };
  const full = props.rule === null && props.rules.length >= NUKO_APPROVAL_RULES_MAX;
  return (
    <ScrollView
      nestedScrollEnabled
      className="flex-1 bg-sheet-solid"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 p-5"
      contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
    >
      {props.canEdit ? (
        <SegmentedControl
          options={[
            { value: "allow" as const, label: kindLabel("allow") },
            { value: "ask" as const, label: kindLabel("ask") },
          ]}
          selected={kind}
          onSelect={(next) => {
            if (editable) setKind(next);
          }}
        />
      ) : (
        // The native control moves its selection on a tap even when the change is refused.
        <Text textRole="headline" className="text-foreground">
          {kindLabel(kind)}
        </Text>
      )}
      <Text textRole="footnote" className="text-foreground-muted">
        {kind === "allow" ? (
          <T>Matching actions are approved without asking you.</T>
        ) : (
          <T>Matching actions always come to you first.</T>
        )}
      </Text>
      <TextInput
        autoFocus={props.rule === null && props.canEdit}
        accessibilityLabel={gt`Rule`}
        placeholder={
          kind === "allow"
            ? gt`Such as: running the test suite in its workspace`
            : gt`Such as: anything that pushes to a remote`
        }
        value={text}
        onChangeText={(value) => setText(approvalRuleOneLine(value))}
        maxLength={NUKO_APPROVAL_RULE_TEXT_MAX_CHARS}
        editable={editable && !full}
        multiline
        submitBehavior="blurAndSubmit"
        returnKeyType="done"
        onSubmitEditing={submit}
        className="min-h-24"
        textAlignVertical="top"
      />
      {full ? (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>This Bot has the most rules it can keep. Remove one first.</T>
        </Text>
      ) : null}
      {props.canEdit ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>Only a device that can change settings can edit rules.</T>
        </Text>
      )}
      {conflict ? (
        <View className="gap-2">
          <Text textRole="footnote" className="text-warning-foreground">
            <T>This rule changed on another device. Load it to see the change, then edit again.</T>
          </Text>
          <Button tone="secondary" label={gt`Load the saved rule`} onPress={loadSaved} />
        </View>
      ) : null}
      <View className="gap-2">
        <Button
          tone="primary"
          fullWidth
          label={props.rule === null ? gt`Add rule` : gt`Save rule`}
          loading={props.busy}
          disabled={pending === null || !editable || conflict}
          onPress={submit}
        />
        {props.onRemove === null ? null : (
          <Button
            tone="text"
            fullWidth
            label={gt`Remove rule`}
            disabled={!editable}
            onPress={props.onRemove}
          />
        )}
      </View>
    </ScrollView>
  );
}
