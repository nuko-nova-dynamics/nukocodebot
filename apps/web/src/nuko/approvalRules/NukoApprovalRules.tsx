import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  NUKO_APPROVAL_RULE_TEXT_MAX_CHARS,
  NUKO_APPROVAL_RULES_MAX,
  type NukoApprovalRule,
  type NukoApprovalRuleKind,
} from "@t3tools/contracts/nuko/approvalRules";
import { T, useGT } from "gt-react";
import { PencilIcon, TrashIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useNukoApprovalRules } from "./useApprovalRules";

function KindPicker(props: {
  value: NukoApprovalRuleKind;
  disabled?: boolean;
  onChange: (kind: NukoApprovalRuleKind) => void;
}) {
  const gt = useGT();
  const label = (kind: NukoApprovalRuleKind) =>
    kind === "allow"
      ? gt({ context: "an approval rule that approves matching actions" })`Allow`
      : gt({ context: "an approval rule that hands matching actions to the user" })`Ask first`;
  return (
    <Select
      value={props.value}
      disabled={props.disabled === true}
      onValueChange={(value) => {
        if (value === "allow" || value === "ask") props.onChange(value);
      }}
    >
      <SelectTrigger aria-label={gt`Rule type`} size="sm" className="w-28 shrink-0">
        <SelectValue>{label(props.value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        <SelectItem value="allow">{label("allow")}</SelectItem>
        <SelectItem value="ask">{label("ask")}</SelectItem>
      </SelectPopup>
    </Select>
  );
}

/** Edits one rule's type and text, or removes it. */
export function NukoApprovalRuleDialog(props: {
  botRef: ScopedThreadRef;
  ruleId: string | null;
  onClose: () => void;
}) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.botRef);
  const rule = editor.rules.find((candidate) => candidate.id === props.ruleId);
  return (
    <Dialog open={props.ruleId !== null} onOpenChange={(open) => (open ? null : props.onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Edit approval rule</T>
          </DialogTitle>
        </DialogHeader>
        {rule === undefined ? (
          <DialogPanel>
            <p className="text-sm text-muted-foreground">
              <T>This rule was removed.</T>
            </p>
          </DialogPanel>
        ) : (
          <RuleForm
            key={rule.id}
            rule={rule}
            canEdit={editor.canEdit}
            onSave={(change) =>
              void editor.change(rule.id, change).then((ok) => ok && props.onClose())
            }
            onRemove={() => void editor.remove(rule.id).then((ok) => ok && props.onClose())}
            closeLabel={gt`Cancel`}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function RuleForm(props: {
  rule: NukoApprovalRule;
  canEdit: boolean;
  onSave: (change: { kind: NukoApprovalRuleKind; text: string }) => void;
  onRemove: () => void;
  closeLabel: string;
}) {
  const gt = useGT();
  const [kind, setKind] = useState(props.rule.kind);
  const [text, setText] = useState(props.rule.text);
  const trimmed = text.trim();
  const changed = trimmed !== props.rule.text || kind !== props.rule.kind;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed !== "" && changed) props.onSave({ kind, text: trimmed });
      }}
    >
      <DialogPanel>
        <div className="flex items-center gap-2">
          <KindPicker value={kind} disabled={!props.canEdit} onChange={setKind} />
          <Input
            size="sm"
            aria-label={gt`Rule`}
            value={text}
            maxLength={NUKO_APPROVAL_RULE_TEXT_MAX_CHARS}
            disabled={!props.canEdit}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        {props.canEdit ? null : (
          <p className="mt-2 text-xs text-muted-foreground">
            <T>Only a device that can change settings can edit rules.</T>
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost-destructive"
          size="sm"
          className="me-auto"
          disabled={!props.canEdit}
          onClick={props.onRemove}
        >
          <T>Remove rule</T>
        </Button>
        <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
          {props.closeLabel}
        </DialogClose>
        <Button type="submit" size="sm" disabled={!props.canEdit || trimmed === "" || !changed}>
          <T>Save rule</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

/** the owner's plain-English approval rules on the Bot's page. */
export function NukoApprovalRulesSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.threadRef);
  const [kind, setKind] = useState<NukoApprovalRuleKind>("allow");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  if (!editor.isBot) return null;
  const full = editor.rules.length >= NUKO_APPROVAL_RULES_MAX;
  const add = () => {
    const trimmed = text.trim();
    if (trimmed === "" || busy || full) return;
    setBusy(true);
    void editor.add(kind, trimmed).then((rule) => {
      setBusy(false);
      if (rule !== null) setText("");
    });
  };
  return (
    <ThreadDetailsSection headingId="bot-board-approval-rules" title={gt`Approval rules`}>
      <div className="flex flex-col gap-2 px-2.5">
        <p className="text-xs text-muted-foreground">
          <T>
            Each command or file change a worker asks for is checked against these rules after the
            server's own checks. Ask first wins over Allow, and when the check is unsure it asks
            you. Rules never cover credentials, protected paths or wider access; those still come to
            you.
          </T>
        </p>
        {editor.rules.length === 0 ? null : (
          <ul className="flex flex-col gap-1" aria-label={gt`Saved approval rules`}>
            {editor.rules.map((rule) => (
              <li
                key={rule.id}
                id={`nuko-approval-rule-${rule.id}`}
                className="group flex min-w-0 flex-col gap-0.5 rounded-md px-1.5 py-1 text-sm hover:bg-accent"
              >
                <span className="flex min-h-6 items-center justify-between gap-2">
                  <span
                    className={
                      rule.kind === "ask"
                        ? "text-xs font-medium text-warning"
                        : "text-xs font-medium text-success"
                    }
                  >
                    {rule.kind === "ask"
                      ? gt({
                          context: "an approval rule that hands matching actions to the user",
                        })`Ask first`
                      : gt({ context: "an approval rule that approves matching actions" })`Allow`}
                  </span>
                  {editor.canEdit ? (
                    <span className="flex shrink-0 gap-0.5 opacity-70 group-hover:opacity-100">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Edit rule: ${{ text: rule.text }}`}
                        onClick={() => setEditing(rule.id)}
                      >
                        <PencilIcon className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Remove rule: ${{ text: rule.text }}`}
                        onClick={() => void editor.remove(rule.id)}
                      >
                        <TrashIcon className="size-3.5" />
                      </Button>
                    </span>
                  ) : null}
                </span>
                <span className="min-w-0 break-words">{rule.text}</span>
              </li>
            ))}
          </ul>
        )}
        {editor.canEdit ? (
          <form
            className="flex flex-col gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <Input
              size="sm"
              aria-label={gt`New rule`}
              placeholder={
                kind === "allow"
                  ? gt`Such as: running the test suite in its workspace`
                  : gt`Such as: anything that pushes to a remote`
              }
              value={text}
              maxLength={NUKO_APPROVAL_RULE_TEXT_MAX_CHARS}
              disabled={busy || full}
              onChange={(event) => setText(event.target.value)}
            />
            <span className="flex items-center justify-between gap-2">
              <KindPicker value={kind} disabled={busy || full} onChange={setKind} />
              <Button type="submit" size="sm" disabled={busy || full || text.trim() === ""}>
                <T>Add rule</T>
              </Button>
            </span>
          </form>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Only a device that can change settings can add or edit rules.</T>
          </p>
        )}
      </div>
      <NukoApprovalRuleDialog
        botRef={props.threadRef}
        ruleId={editing}
        onClose={() => setEditing(null)}
      />
    </ThreadDetailsSection>
  );
}
