import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
  type NukoApprovalRuleKind,
} from "@t3tools/contracts/nuko/approvalRules";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { RowPressable } from "../../../components/ui/RowPressable";
import {
  NukoApprovalRuleSheet,
  type NukoApprovalRuleSheetTarget,
  useKindLabel,
} from "./NukoApprovalRuleSheet";
import { useNukoApprovalRules } from "./useNukoApprovalRules";

function KindIcon(props: { readonly kind: NukoApprovalRuleKind }) {
  return props.kind === "ask" ? (
    <SymbolView
      name="hand.raised"
      size={20}
      tintColorClassName="accent-warning-foreground"
      type="monochrome"
    />
  ) : (
    <SymbolView
      name="checkmark.shield"
      size={20}
      tintColorClassName="accent-icon"
      type="monochrome"
    />
  );
}

function RuleRow(props: {
  readonly rule: NukoApprovalRule;
  readonly canEdit: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const kindLabel = useKindLabel();
  const layout = (
    <ListRowLayout
      leading={<KindIcon kind={props.rule.kind} />}
      label={props.rule.text}
      description={kindLabel(props.rule.kind)}
      accessory={
        props.canEdit ? (
          <SymbolView
            name="chevron.right"
            size={16}
            tintColorClassName="accent-chevron"
            type="monochrome"
            weight="semibold"
          />
        ) : undefined
      }
    />
  );
  if (!props.canEdit)
    return (
      <View
        accessible
        accessibilityLabel={`${kindLabel(props.rule.kind)}: ${props.rule.text}`}
        className="bg-grouped-card"
      >
        {layout}
      </View>
    );
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={gt`Edit rule: ${{ text: props.rule.text }}`}
      accessibilityHint={kindLabel(props.rule.kind)}
      onPress={props.onOpen}
      className="bg-grouped-card"
    >
      {layout}
    </RowPressable>
  );
}

/** the owner's plain-English approval rules, on the Bot's page: a list, and a sheet to add or edit. */
export function NukoApprovalRulesSection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.threadRef);
  const [sheet, setSheet] = useState<NukoApprovalRuleSheetTarget | null>(null);
  if (!editor.isBot) return null;
  const full = editor.rules.length >= NUKO_APPROVAL_RULES_MAX;
  return (
    <>
      <ListSection
        title={gt`Approval rules`}
        footer={gt`Each command or file change a worker asks for is checked against these rules after the server's own checks. Ask first wins over Allow, and when the check is unsure it asks you. Rules never cover credentials, protected paths or wider access; those still come to you.`}
      >
        {editor.rules.map((rule) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            canEdit={editor.canEdit}
            onOpen={() => setSheet({ kind: "rule", id: rule.id })}
          />
        ))}
        {editor.canEdit ? (
          <ListActionRow
            icon="plus"
            label={gt`Add rule`}
            {...(full
              ? { description: gt`This Bot has the most rules it can keep. Remove one first.` }
              : {})}
            disabled={full}
            onPress={() => setSheet({ kind: "new" })}
          />
        ) : (
          <View className="px-4 py-3">
            <Text textRole="footnote" className="text-foreground-muted">
              <T>Only a device that can change settings can add or edit rules.</T>
            </Text>
          </View>
        )}
      </ListSection>
      {sheet === null ? null : (
        <NukoApprovalRuleSheet
          botRef={props.threadRef}
          target={sheet}
          onClose={() => setSheet(null)}
        />
      )}
    </>
  );
}
