import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import {
  nukoUpdateProgressText,
  serverUpdateFailureText,
} from "@t3tools/client-runtime/state/server";
import { AppText } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { serverEnvironment } from "../../../state/server";
import { environmentSession } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { ConnectedEnvironmentSummary } from "../../../state/remote-runtime-types";
import { canMaintainEnvironment } from "../../settings/environment-maintenance";
import { SettingsSection } from "../../settings/components/SettingsSection";

const hostsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    (JSON.parse(key) as EnvironmentId[]).map((id) => ({
      config: get(serverEnvironment.configValueAtom(id)),
      session: get(environmentSession.sessionStateValueAtom(id)),
      update: get(serverEnvironment.updateStateAtom(id)),
    })),
  ),
);

export function NukoUpdateAll({
  environments,
}: {
  readonly environments: readonly ConnectedEnvironmentSummary[];
}) {
  const gt = useGT();
  const messages = useMessages();
  const hosts = useAtomValue(
    hostsAtom(JSON.stringify(environments.map(({ environmentId }) => environmentId))),
  );
  const update = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const running = useRef(false);
  const [pending, setPending] = useState(false);
  const [updated, setUpdated] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const rows = environments.map((environment, index) => {
    const host = hosts[index]!;
    const source = host.config?.environment.capabilities.nukoUpdate;
    const target = source?.latestCommit;
    const connection = environment.isEnabled && environment.connectionState === "connected";
    const denied = managedUpdatesDenial(host.config?.managedPolicy, messages);
    const allowed = canMaintainEnvironment(host.session, connection);
    const eligible =
      target !== undefined &&
      target !== source?.installedCommit &&
      host.update.status !== "running" &&
      allowed &&
      denied === undefined;
    return { ...environment, ...host, source, target, eligible, connection, denied, allowed };
  });
  if (!rows.some((row) => row.source)) return null;

  async function updateAll() {
    if (running.current) return;
    running.current = true;
    setPending(true);
    await Promise.all(
      rows.map(async ({ environmentId, eligible, target }) => {
        if (!eligible || target === undefined) return;
        const result = await update({ environmentId, input: { targetVersion: target } });
        if (AsyncResult.isSuccess(result)) {
          setUpdated((previous) => new Set([...previous, environmentId]));
        }
      }),
    ).finally(() => {
      running.current = false;
      setPending(false);
    });
  }

  return (
    <SettingsSection title={gt`Server updates`}>
      <ListActionRow
        icon="arrow.up.circle"
        label={gt`Update all`}
        loading={pending}
        disabled={pending || !rows.some((row) => row.eligible)}
        onPress={() => void updateAll()}
      />
      {rows.map(
        ({
          environmentId,
          environmentLabel,
          update,
          target,
          source,
          connection,
          denied,
          allowed,
        }) => {
          const detail =
            update.status === "failed"
              ? serverUpdateFailureText(update, messages)
              : update.status === "running"
                ? (nukoUpdateProgressText(update, messages) ?? gt`Installing update…`)
                : !connection
                  ? gt`Not connected`
                  : (denied ??
                    (!allowed
                      ? gt`This connection does not have permission to manage the environment.`
                      : !source
                        ? gt`Updates unavailable`
                        : target === undefined
                          ? gt`Check for updates`
                          : target !== source?.installedCommit
                            ? gt`A Nuko update is available.`
                            : updated.has(environmentId)
                              ? gt`Updated to ${{ version: target.slice(0, 8) }}.`
                              : gt`You are up to date.`));
          return (
            <AppText key={environmentId} className="px-4 py-2 text-sm text-foreground">
              {environmentLabel} · {detail}
            </AppText>
          );
        },
      )}
    </SettingsSection>
  );
}
