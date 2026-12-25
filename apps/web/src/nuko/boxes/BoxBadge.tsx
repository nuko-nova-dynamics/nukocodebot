import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NukoBoxBadgeState, NukoBoxSummary } from "@t3tools/contracts/nuko/boxes";
import { nukoBoxMemoryGib, nukoBoxUsd as usd } from "@t3tools/shared/nuko/boxBadge";
import { T, useGT, useMessages, Var } from "gt-react";
import { BoxIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { boxEnvironment } from "./state";

const VARIANT: Record<NukoBoxBadgeState, "success" | "secondary" | "warning" | "outline"> = {
  starting: "warning",
  running: "success",
  asleep: "secondary",
  deleting: "warning",
  deleted: "outline",
};

function BoxBadgeView(props: { readonly summary: NukoBoxSummary }) {
  const gt = useGT();
  const { summary } = props;
  const state: Record<NukoBoxBadgeState, string> = {
    starting: gt`starting`,
    running: gt`running`,
    asleep: gt`asleep`,
    deleting: gt`deleting`,
    deleted: gt`deleted`,
  };
  const memory = nukoBoxMemoryGib(summary.memMib);
  return (
    <SharedTooltipTrigger
      render={
        <Badge
          variant={VARIANT[summary.state]}
          size="sm"
          className="min-w-0 max-w-72 shrink"
          data-nuko-box-badge={summary.state}
        />
      }
      label={
        <T>
          Runs on instabox box <Var>{summary.box}</Var> (<Var>{summary.vcpus}</Var> vCPU,{" "}
          <Var>{memory}</Var> GiB), <Var>{state[summary.state]}</Var>. Cost so far{" "}
          <Var>{usd(summary.costUsd)}</Var>; now <Var>{usd(summary.hourlyUsd)}</Var> an hour.
        </T>
      }
    >
      <BoxIcon aria-hidden />
      <span className="truncate">
        <T>
          <Var>{summary.box}</Var> · <Var>{summary.vcpus}</Var> vCPU ·{" "}
          <Var>{state[summary.state]}</Var> · <Var>{usd(summary.costUsd)}</Var>
        </T>
      </span>
    </SharedTooltipTrigger>
  );
}

/** The box behind `environmentId`, asked of `ownerEnvironmentId`; nothing when it owns none. */
export function BoxBadge(props: {
  readonly ownerEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const summary = useEnvironmentQuery(
    props.ownerEnvironmentId === props.environmentId
      ? null
      : boxEnvironment.forEnvironment({
          environmentId: props.ownerEnvironmentId,
          input: { environmentId: props.environmentId },
        }),
    messages,
  ).data;
  return summary === null ? null : <BoxBadgeView summary={summary} />;
}

/**
 * The box badge on a thread opened on the box's own environment: asks each other connected
 * environment, and the one that owns the box answers.
 */
export function ThreadBoxBadge(props: { readonly environmentId: EnvironmentId }) {
  const owners = useEnvironments().environments.filter(
    (environment) =>
      environment.environmentId !== props.environmentId &&
      environment.connection.phase === "connected",
  );
  return owners.map((owner) => (
    <BoxBadge
      key={owner.environmentId}
      ownerEnvironmentId={owner.environmentId}
      environmentId={props.environmentId}
    />
  ));
}
