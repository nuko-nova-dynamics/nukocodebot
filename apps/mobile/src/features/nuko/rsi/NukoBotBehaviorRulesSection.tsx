import { useAtomValue } from "@effect/atom-react";
import {
  canApproveOrRejectImprovement,
  canRollbackRsiImprovement,
  formatRsiDelta,
  formatRsiPercent,
  groupPolicyCheckpoints,
  isRsiAwaitingOwnerDecision,
  isRsiBehaviorRuleChange,
  rsiBehaviorRuleSteps,
  summarizeRsiBehaviorRules,
  type RsiBehaviorRuleStep,
} from "@t3tools/client-runtime/nuko/rsi";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  RsiBehaviorStrategy,
  RsiBehaviorStrategyArea,
  RsiImprovement,
  RsiPolicyCheckpoint,
} from "@t3tools/contracts/nuko/rsi";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { Sheet } from "../../../components/ui/Sheet";
import { SheetScrollView } from "../../../components/ui/SheetScrollView";
import { cn } from "../../../lib/cn";
import { useEnvironmentQuery } from "../../../state/query";
import { readEnvironmentScope } from "../../../state/session";
import { tryOpenWebLink } from "../../../lib/openExternalUrl";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useAnswerGuard } from "../useAnswerGuard";
import {
  alertOnFailure,
  Badge,
  deltaTone,
  domainLabel,
  type GtTranslator,
  riskTierLabel,
  riskTierTone,
  stageLabel,
  stageTone,
  verifierVerdictLabel,
  verifierVerdictTone,
} from "./NukoBotRsiSection";
import { rsiEnvironment } from "./state";

const MAX_RECENT_CHANGES = 10;
const SETTLED_STAGES = new Set(["adopted", "rejected", "rolled_back"]);

type Decision = "approve" | "reject" | "rollback";

export function behaviorAreaLabel(area: RsiBehaviorStrategyArea, gt: GtTranslator): string {
  switch (area) {
    case "reasoning":
      return gt({ context: "behavior rule area" })`Reasoning`;
    case "planning":
      return gt({ context: "behavior rule area" })`Planning`;
    case "tool_selection":
      return gt({ context: "behavior rule area" })`Tool choice`;
    case "context":
      return gt({ context: "behavior rule area" })`Context`;
    case "communication":
      return gt({ context: "behavior rule area" })`Communication`;
    case "delegation":
      return gt({ context: "behavior rule area" })`Delegation`;
    case "recovery":
      return gt({ context: "behavior rule area" })`Recovery`;
    case "escalation":
      return gt({ context: "behavior rule area" })`Escalation`;
    case "uncertainty":
      return gt({ context: "behavior rule area" })`Uncertainty`;
  }
}

/**
 * A Bot's saved behavior rules: what is active, what the Bot proposes to add, edit or retire,
 * and earlier versions to roll back to. Mirrors the behavior parts of the web RSI Observatory.
 */
export function NukoBotBehaviorRulesSection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const live = useEnvironmentQuery(rsiEnvironment.live({ environmentId, input: { threadId } }));
  const canDecide = useAtomValue(rsiEnvironment.decideImprovement.permissionAtom(environmentId));
  const canRollback = useAtomValue(rsiEnvironment.rollbackPolicy.permissionAtom(environmentId));
  const decideImprovement = useAtomCommand(rsiEnvironment.decideImprovement, {
    label: "rsi decide improvement",
    reportFailure: false,
  });
  const rollbackPolicy = useAtomCommand(rsiEnvironment.rollbackPolicy, {
    label: "rsi rollback policy",
    reportFailure: false,
  });

  const [openRuleId, setOpenRuleId] = useState<string | null>(null);
  const [openProposalId, setOpenProposalId] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [busyDecision, setBusyDecision] = useState<Decision | null>(null);
  const [busyVersion, setBusyVersion] = useState<number | null>(null);

  const snapshot = live.data;
  if (snapshot === null) {
    return (
      <ListSection title={gt`Behavior rules`}>
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          {live.error ?? <T>Loading…</T>}
        </Text>
      </ListSection>
    );
  }

  const rules = summarizeRsiBehaviorRules(snapshot.behaviorPolicy);
  const changes = snapshot.improvements.filter(isRsiBehaviorRuleChange);
  const proposed = changes.filter((item) => !SETTLED_STAGES.has(item.stage));
  const recent = changes
    .filter((item) => SETTLED_STAGES.has(item.stage))
    .filter(
      (item, index) => index < MAX_RECENT_CHANGES || canRollbackRsiImprovement(item, snapshot),
    );
  const versions = groupPolicyCheckpoints(snapshot.policyCheckpoints).behavior;
  const openRule =
    openRuleId === null
      ? undefined
      : snapshot.behaviorPolicy.strategies.find((strategy) => strategy.id === openRuleId);
  const openProposal =
    openProposalId === null ? undefined : changes.find((item) => item.id === openProposalId);

  const handleDecide = async (item: RsiImprovement, decision: Decision) => {
    if (
      busyDecision !== null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return false;
    }
    setBusyDecision(decision);
    const result = await decideImprovement({
      environmentId,
      input: { threadId, improvementId: item.id, decision },
    });
    setBusyDecision(null);
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setOpenProposalId(null);
      return result;
    }
    alertOnFailure(
      decision === "approve"
        ? gt`Could not approve improvement`
        : decision === "reject"
          ? gt`Could not reject improvement`
          : gt`Could not roll back improvement`,
      result,
    );
    return result;
  };

  const confirmProposalRollback = (item: RsiImprovement) => {
    Dialog.confirm({
      title: gt`Roll back "${{ title: item.title }}"?`,
      message: gt`This reverts the adopted change to its previous snapshot.`,
      confirmText: gt`Rollback`,
      destructive: true,
      onConfirm: () => void handleDecide(item, "rollback"),
    });
  };

  const confirmVersionRollback = (checkpoint: RsiPolicyCheckpoint) => {
    Dialog.confirm({
      title: gt`Roll back behavior rules to v${{ version: checkpoint.version }}?`,
      message: gt`The Bot goes back to the rules it had in that version.`,
      confirmText: gt`Rollback`,
      destructive: true,
      onConfirm: () => {
        if (
          busyVersion !== null ||
          !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
        ) {
          return;
        }
        setBusyVersion(checkpoint.version);
        void rollbackPolicy({
          environmentId,
          input: { threadId, policyKind: "behavior", version: checkpoint.version },
        }).then((result) => {
          setBusyVersion(null);
          if (result._tag === "Success") {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          }
          alertOnFailure(gt`Could not roll back behavior rules`, result);
        });
      },
    });
  };

  return (
    <>
      <ListSection
        title={gt`Active rules`}
        trailing={
          <Text textRole="footnote" className="px-2 text-foreground-muted tabular-nums">
            {`${rules.active.length} / ${rules.maxActive}`}
          </Text>
        }
        footer={gt`Your Bot proposes rule changes from what it learns. You approve or reject them below.`}
      >
        {rules.active.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>No saved behavior rules yet.</T>
          </Text>
        ) : (
          rules.active.map((rule, index) => (
            <View key={rule.id} className={cn(index > 0 && "border-t border-separator")}>
              <RuleRow rule={rule} onPress={() => setOpenRuleId(rule.id)} />
            </View>
          ))
        )}
      </ListSection>

      <ListSection
        title={gt`Proposed changes`}
        trailing={
          proposed.length === 0 ? undefined : (
            <Badge
              label={String(proposed.length)}
              tone={proposed.some(isRsiAwaitingOwnerDecision) ? "warning" : "neutral"}
            />
          )
        }
      >
        {proposed.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>No rule changes in progress.</T>
          </Text>
        ) : (
          proposed.map((item, index) => (
            <View key={item.id} className={cn(index > 0 && "border-t border-separator")}>
              <ProposalRow item={item} onPress={() => setOpenProposalId(item.id)} />
            </View>
          ))
        )}
      </ListSection>

      {recent.length === 0 ? null : (
        <ListSection title={gt`Recent changes`}>
          {recent.map((item, index) => (
            <View key={item.id} className={cn(index > 0 && "border-t border-separator")}>
              <ProposalRow item={item} onPress={() => setOpenProposalId(item.id)} />
            </View>
          ))}
        </ListSection>
      )}

      {rules.retired.length === 0 ? null : (
        <ListSection>
          <ListActionRow
            icon={showRetired ? "chevron.down" : "chevron.right"}
            label={gt`Retired rules · ${{ count: rules.retired.length }}`}
            onPress={() => setShowRetired(!showRetired)}
          />
          {showRetired
            ? rules.retired.map((rule) => (
                <View key={rule.id} className="border-t border-separator">
                  <RuleRow rule={rule} onPress={() => setOpenRuleId(rule.id)} />
                </View>
              ))
            : null}
        </ListSection>
      )}

      <ListSection title={gt`Versions`}>
        {versions.activeCheckpoint === null ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>Using the default rules. Earlier versions appear here after a change is adopted.</T>
          </Text>
        ) : (
          <>
            <ListRowLayout
              label={gt`Version ${{ version: versions.activeCheckpoint.version }}`}
              description={versions.activeCheckpoint.reason}
              meta={
                <Text textRole="footnote" className="text-foreground-muted">
                  <RelativeTime timestamp={versions.activeCheckpoint.createdAt} />
                </Text>
              }
              accessory={<Badge label={gt`Current`} tone="positive" />}
            />
            {versions.priorCheckpoints.map((checkpoint) => (
              <View key={checkpoint.version} className="border-t border-separator">
                <ListRowLayout
                  label={gt`Version ${{ version: checkpoint.version }}`}
                  description={checkpoint.reason}
                  meta={
                    <Text textRole="footnote" className="text-foreground-muted">
                      <RelativeTime timestamp={checkpoint.createdAt} />
                    </Text>
                  }
                  accessory={
                    canRollback ? (
                      <Button
                        tone="secondary"
                        icon="arrow.uturn.backward"
                        label={gt`Rollback`}
                        accessibilityLabel={gt`Roll back to version ${{ version: checkpoint.version }}`}
                        disabled={busyVersion !== null}
                        loading={busyVersion === checkpoint.version}
                        onPress={() => confirmVersionRollback(checkpoint)}
                      />
                    ) : undefined
                  }
                />
              </View>
            ))}
          </>
        )}
      </ListSection>

      {openRule === undefined ? null : (
        <RuleSheet rule={openRule} onClose={() => setOpenRuleId(null)} />
      )}
      {openProposal === undefined ? null : (
        <ProposalSheet
          item={openProposal}
          steps={rsiBehaviorRuleSteps(openProposal, snapshot.behaviorPolicy)}
          canDecide={canDecide}
          canRollback={canRollbackRsiImprovement(openProposal, snapshot)}
          busyDecision={busyDecision}
          onDecide={(decision) => handleDecide(openProposal, decision)}
          onRollback={() => confirmProposalRollback(openProposal)}
          onClose={() => setOpenProposalId(null)}
        />
      )}
    </>
  );
}

function RuleRow(props: { readonly rule: RsiBehaviorStrategy; readonly onPress: () => void }) {
  const gt = useGT();
  const { rule } = props;
  const helpful = rule.helpfulCount ?? 0;
  const harmful = rule.harmfulCount ?? 0;
  const retired = typeof rule.retiredAt === "string" && rule.retiredAt !== "";
  return (
    <ListRow
      label={rule.rule}
      description={
        retired && rule.retiredReason
          ? `${behaviorAreaLabel(rule.area, gt)} · ${rule.retiredReason}`
          : behaviorAreaLabel(rule.area, gt)
      }
      meta={
        <View className="flex-row flex-wrap items-center gap-1.5">
          {retired ? (
            <Badge label={gt`Retired`} />
          ) : rule.verified ? (
            <Badge label={gt`Verified`} tone="positive" />
          ) : null}
          {helpful > 0 || harmful > 0 ? (
            <Text textRole="caption" className="text-foreground-muted tabular-nums">
              {gt`${{ helpful }} helpful, ${{ harmful }} harmful`}
            </Text>
          ) : null}
        </View>
      }
      onPress={props.onPress}
    />
  );
}

function ProposalRow(props: { readonly item: RsiImprovement; readonly onPress: () => void }) {
  const gt = useGT();
  const { item } = props;
  const awaiting = isRsiAwaitingOwnerDecision(item);
  return (
    <ListRow
      label={item.title}
      description={item.changeSummary.trim() === "" ? undefined : item.changeSummary}
      meta={
        <View className="flex-row flex-wrap items-center gap-1.5">
          <Badge
            label={awaiting ? gt`Awaiting approval` : stageLabel(item.stage, gt)}
            tone={awaiting ? "warning" : stageTone(item.stage)}
          />
          {item.deltaScore === null ? null : (
            <Badge
              label={formatRsiDelta(item.deltaScore, gt`no measurable change`)}
              tone={deltaTone(item.deltaScore)}
            />
          )}
        </View>
      }
      onPress={props.onPress}
    />
  );
}

function StatRow(props: {
  readonly label: string;
  readonly value: string;
  readonly first?: boolean;
}) {
  return (
    <View
      className={cn(
        "min-h-11 flex-row items-center justify-between gap-3 px-4 py-2.5",
        !props.first && "border-t border-separator",
      )}
    >
      <Text textRole="body" className="text-foreground">
        {props.label}
      </Text>
      <Text textRole="body" className="text-foreground-muted tabular-nums">
        {props.value}
      </Text>
    </View>
  );
}

function RuleSheet(props: { readonly rule: RsiBehaviorStrategy; readonly onClose: () => void }) {
  const gt = useGT();
  const { rule } = props;
  const retired = typeof rule.retiredAt === "string" && rule.retiredAt !== "";
  return (
    <Sheet title={behaviorAreaLabel(rule.area, gt)} onClose={props.onClose}>
      <SheetScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 20 }}>
        <ListSection title={retired ? gt`Retired rule` : gt`Rule`}>
          <Text selectable textRole="body" className="px-4 py-3 text-foreground">
            {rule.rule}
          </Text>
        </ListSection>
        <ListSection
          title={gt`Track record`}
          footer={gt`A rule retires on its own after at least 3 harmful outcomes that outnumber the helpful ones.`}
        >
          <StatRow first label={gt`Helpful`} value={String(rule.helpfulCount ?? 0)} />
          <StatRow label={gt`Harmful`} value={String(rule.harmfulCount ?? 0)} />
          <StatRow label={gt`Evidence`} value={gt`${{ count: rule.evidenceCount }}x`} />
          <StatRow label={gt`Verified`} value={rule.verified ? gt`Yes` : gt`No`} />
          {rule.lastMatchedAt ? (
            <View className="min-h-11 flex-row items-center justify-between gap-3 border-t border-separator px-4 py-2.5">
              <Text textRole="body" className="text-foreground">
                <T>Last used</T>
              </Text>
              <Text textRole="body" className="text-foreground-muted">
                <RelativeTime timestamp={rule.lastMatchedAt} />
              </Text>
            </View>
          ) : null}
        </ListSection>
        {retired && rule.retiredAt ? (
          <ListSection title={gt`Retired`}>
            <View className="gap-1 px-4 py-3">
              <Text textRole="footnote" className="text-foreground-muted">
                <RelativeTime timestamp={rule.retiredAt} />
              </Text>
              {rule.retiredReason ? (
                <Text selectable textRole="body" className="text-foreground">
                  {rule.retiredReason}
                </Text>
              ) : null}
            </View>
          </ListSection>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}

/** One add, edit or retire step of a proposed rule change, as its own row. */
function StepRow(props: { readonly step: RsiBehaviorRuleStep; readonly first: boolean }) {
  const gt = useGT();
  const { step } = props;
  const icon = step.op === "add" ? "plus" : step.op === "edit" ? "pencil" : "archivebox";
  const verb =
    step.op === "add"
      ? gt({ context: "a step of a proposed behavior rule change: add a new rule" })`Add`
      : step.op === "edit"
        ? gt({ context: "a step of a proposed behavior rule change: change a saved rule" })`Edit`
        : gt({ context: "a step of a proposed behavior rule change: retire a saved rule" })`Retire`;
  return (
    <View
      className={cn(
        "flex-row items-start gap-3 px-4 py-3",
        !props.first && "border-t border-separator",
      )}
    >
      <View className="pt-0.5">
        <SymbolView
          name={icon}
          size={15}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text textRole="footnote" className="font-t3-bold text-foreground-muted">
          {step.op === "add" ? `${verb} · ${behaviorAreaLabel(step.area, gt)}` : verb}
        </Text>
        {step.op === "add" ? (
          <Text selectable textRole="body" className="text-foreground">
            {step.rule}
          </Text>
        ) : step.op === "edit" ? (
          <>
            {step.rule === null ? (
              // Only its area, verification or evidence changes: name the rule as it stands.
              step.saved === null ? null : (
                <Text selectable textRole="body" className="text-foreground">
                  {step.saved}
                </Text>
              )
            ) : (
              <>
                {step.before === null ? null : (
                  <Text
                    selectable
                    textRole="footnote"
                    className="text-foreground-muted line-through"
                  >
                    {step.before}
                  </Text>
                )}
                <Text selectable textRole="body" className="text-foreground">
                  {step.rule}
                </Text>
              </>
            )}
            {step.area === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt({ context: "an edit step that moves a rule to another area" })`Moves to ${{
                  area: behaviorAreaLabel(step.area, gt),
                }}.`}
              </Text>
            )}
            {step.verified === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted">
                {step.verified
                  ? gt({
                      context: "an edit step that marks a behavior rule verified",
                    })`Marks it verified.`
                  : gt({
                      context: "an edit step that marks a behavior rule unverified",
                    })`Marks it unverified.`}
              </Text>
            )}
            {step.evidenceCount === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt({
                  context: "an edit step that changes only how much evidence backs a rule",
                })`Updates its evidence count.`}
              </Text>
            )}
          </>
        ) : (
          <>
            <Text selectable textRole="body" className="text-foreground line-through">
              {step.rule ??
                gt({
                  context: "a retire step whose rule is no longer saved",
                })`A rule that is no longer saved`}
            </Text>
            {step.reason === null ? null : (
              <Text selectable textRole="footnote" className="text-foreground-muted">
                {step.reason}
              </Text>
            )}
          </>
        )}
      </View>
    </View>
  );
}

function ProposalSheet(props: {
  readonly item: RsiImprovement;
  /** The proposal's add, edit and retire steps; null when it carries none. */
  readonly steps: readonly RsiBehaviorRuleStep[] | null;
  readonly canDecide: boolean;
  readonly canRollback: boolean;
  readonly busyDecision: Decision | null;
  readonly onDecide: (decision: "approve" | "reject") => Promise<unknown>;
  readonly onRollback: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const guard = useAnswerGuard(props.item.id);
  const { item } = props;
  const awaiting = isRsiAwaitingOwnerDecision(item);
  const showApproveReject = props.canDecide && canApproveOrRejectImprovement(item);
  const showRollback = props.canDecide && props.canRollback;
  const prUrl = item.prUrl?.trim() ?? null;
  return (
    <Sheet
      title={gt`Rule change`}
      onClose={props.onClose}
      dismissDisabled={props.busyDecision !== null}
    >
      <SheetScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 20 }}>
        <View className="gap-2 px-2">
          <Text selectable textRole="headline" className="font-t3-medium text-foreground">
            {item.title}
          </Text>
          <View className="flex-row flex-wrap items-center gap-1.5">
            <Badge
              label={awaiting ? gt`Awaiting approval` : stageLabel(item.stage, gt)}
              tone={awaiting ? "warning" : stageTone(item.stage)}
            />
            <Badge label={domainLabel(item.domain, gt)} />
            <Badge label={riskTierLabel(item.riskTier, gt)} tone={riskTierTone(item.riskTier)} />
            {item.holdoutPassed === null ? null : (
              <Badge
                label={item.holdoutPassed ? gt`Holdout passed` : gt`Holdout failed`}
                tone={item.holdoutPassed ? "positive" : "danger"}
              />
            )}
          </View>
        </View>

        <ListSection title={gt`Change & target`}>
          <View className="gap-1.5 px-4 py-3">
            <Text selectable textRole="footnote" className="font-mono text-foreground-muted">
              {item.targetArtifact}
            </Text>
            {item.changeSummary.trim() === "" ? null : (
              <Text selectable textRole="body" className="text-foreground">
                {item.changeSummary}
              </Text>
            )}
          </View>
        </ListSection>

        {props.steps === null ? null : (
          <ListSection
            title={gt({
              context: "section listing each step of a proposed behavior rule change",
            })`Steps`}
          >
            {props.steps.map((step, index) => (
              <StepRow key={`${step.op}:${step.id}`} step={step} first={index === 0} />
            ))}
          </ListSection>
        )}

        {item.hypothesis.trim() === "" ? null : (
          <ListSection title={gt`Hypothesis`}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {item.hypothesis}
            </Text>
          </ListSection>
        )}

        <ListSection title={gt`Evaluation`}>
          <StatRow first label={gt`Baseline`} value={formatRsiPercent(item.baselineScore)} />
          <StatRow label={gt`Candidate`} value={formatRsiPercent(item.candidateScore)} />
          <StatRow
            label={gt`Delta`}
            value={formatRsiDelta(item.deltaScore, gt`no measurable change`)}
          />
        </ListSection>

        <ListSection title={gt`Verifier`}>
          <View className="gap-1.5 px-4 py-3">
            <View className="flex-row flex-wrap items-center gap-1.5">
              <Badge
                label={verifierVerdictLabel(item.verifierVerdict, gt)}
                tone={verifierVerdictTone(item.verifierVerdict)}
              />
              {item.verifierModel === null ? null : (
                <Text textRole="footnote" className="font-mono text-foreground-muted">
                  {item.verifierModel}
                </Text>
              )}
            </View>
            {item.verifierThreadId === null ? null : (
              <Text selectable textRole="footnote" className="font-mono text-foreground-muted">
                {gt`Thread ${{ id: item.verifierThreadId }}`}
              </Text>
            )}
            {item.verifierNotes === null || item.verifierNotes.trim() === "" ? null : (
              <Text selectable textRole="footnote" className="text-foreground">
                {item.verifierNotes}
              </Text>
            )}
          </View>
        </ListSection>

        {item.decisionReason === null || item.decisionReason.trim() === "" ? null : (
          <ListSection title={gt`Decision`}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {item.decisionReason}
            </Text>
          </ListSection>
        )}

        <ListSection>
          <View className="min-h-11 flex-row items-center justify-between gap-3 px-4 py-2.5">
            <Text textRole="body" className="text-foreground">
              <T>Updated</T>
            </Text>
            <Text textRole="body" className="text-foreground-muted">
              <RelativeTime timestamp={item.updatedAt} />
            </Text>
          </View>
          {item.commitSha === null ? null : (
            <StatRow label={gt`Commit`} value={item.commitSha.slice(0, 8)} />
          )}
          {prUrl === null || !/^https?:\/\//i.test(prUrl) ? null : (
            <View className="border-t border-separator">
              <ListActionRow
                icon="arrow.up.right"
                label={gt`View PR`}
                onPress={() => void tryOpenWebLink(prUrl, "pull-request")}
              />
            </View>
          )}
        </ListSection>

        {showApproveReject ? (
          <View className={cn("gap-2", guard.dimmed)}>
            <Button
              fullWidth
              tone="primary"
              icon="checkmark"
              label={gt`Approve`}
              accessibilityLabel={gt`Approve ${{ title: item.title }}`}
              disabled={props.busyDecision !== null}
              loading={props.busyDecision === "approve"}
              accessibilityHint={guard.hint}
              onPress={() => guard.press(() => props.onDecide("approve"))}
            />
            <Button
              fullWidth
              tone="secondary"
              icon="xmark"
              label={gt`Reject`}
              accessibilityLabel={gt`Reject ${{ title: item.title }}`}
              disabled={props.busyDecision !== null}
              loading={props.busyDecision === "reject"}
              accessibilityHint={guard.hint}
              onPress={() => guard.press(() => props.onDecide("reject"))}
            />
          </View>
        ) : null}
        {showRollback ? (
          <Button
            fullWidth
            tone="danger"
            icon="arrow.uturn.backward"
            label={gt`Rollback`}
            accessibilityLabel={gt`Roll back ${{ title: item.title }}`}
            disabled={props.busyDecision !== null}
            loading={props.busyDecision === "rollback"}
            onPress={props.onRollback}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
