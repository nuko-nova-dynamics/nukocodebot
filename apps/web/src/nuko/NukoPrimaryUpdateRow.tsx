import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { useGT } from "gt-react";
import { SettingsRow } from "../components/settings/settingsLayout";
import {
  ServerUpdateAction,
  ServerUpdateProgress,
  type ServerUpdateTarget,
} from "../components/ServerUpdateAction";
import { Button } from "../components/ui/button";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

export function NukoPrimaryUpdateRow({
  environmentId,
  label,
  source,
  state,
  target,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly source: NonNullable<ExecutionEnvironmentCapabilities["nukoUpdate"]>;
  readonly state: ServerUpdateState;
  readonly target: ServerUpdateTarget | null;
}) {
  const gt = useGT();
  const refresh = useAtomCommand(serverEnvironment.refreshNukoUpdateTip);
  return (
    <SettingsRow
      title={label}
      description={
        state.status !== "idle" ? (
          <ServerUpdateProgress state={state} />
        ) : (
          [
            source.installedCommit.slice(0, 8),
            source.latestCommit === source.installedCommit
              ? gt`You are up to date.`
              : source.latestCommit
                ? gt`A Nuko update is available.`
                : null,
          ]
            .filter(Boolean)
            .join(" · ")
        )
      }
      control={
        state.status !== "running" ? (
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() =>
                void refresh({
                  environmentId,
                  input: { nukoRefreshTip: true },
                })
              }
            >
              {gt`Check for updates`}
            </Button>
            {target ? <ServerUpdateAction {...target} /> : null}
          </div>
        ) : undefined
      }
    />
  );
}
