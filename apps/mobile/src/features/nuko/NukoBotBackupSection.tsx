import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { buildModelOptions } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertNukoBotFailure } from "./botFailure";

/** The model a Bot's turn retries on once when its provider or model fails, on its page. */
export function NukoBotBackupSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const config = useEnvironmentServerConfig(props.threadRef.environmentId);
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const [picking, setPicking] = useState(false);
  const bot = shells.find(
    (shell) =>
      shell.environmentId === props.threadRef.environmentId &&
      shell.id === props.threadRef.threadId,
  );
  if (!nukoIsBot(bot)) return null;
  const backup = bot.botConfig.backupModel;
  const options = buildModelOptions(config, null, undefined, null).filter(
    (option) =>
      option.isUnavailable !== true &&
      option.selection.instanceId !== bot.modelSelection.instanceId,
  );
  const current =
    backup === undefined
      ? undefined
      : options.find((option) => modelSelectionsEqual(option.selection, backup));

  const save = (backupModel: ModelSelection | null) => {
    setPicking(false);
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain: { backupModel } },
    }).then((result) => {
      alertNukoBotFailure({
        title: gt`Failed to update Bot`,
        environmentId: props.threadRef.environmentId,
        result,
        resend: () => save(backupModel),
      });
    });
  };

  return (
    <ListSection
      title={gt`Backup model`}
      footer={gt`If this Bot's provider is signed out or down, or its model is removed, its turn retries once on this model. It goes back when the main model answers again.`}
    >
      {picking ? (
        <>
          <ListChoiceRow
            label={gt({ context: "no backup model is set" })`Off`}
            selected={backup === undefined}
            onPress={() => save(null)}
          />
          {options.map((option) => (
            <ListChoiceRow
              key={option.key}
              label={option.shortName ?? option.label}
              description={option.providerLabel}
              selected={backup !== undefined && modelSelectionsEqual(option.selection, backup)}
              onPress={() => save(option.selection)}
            />
          ))}
        </>
      ) : (
        <ListRow
          icon="arrow.left.arrow.right"
          label={
            backup === undefined
              ? gt({ context: "no backup model is set" })`Off`
              : (current?.shortName ?? current?.label ?? backup.model)
          }
          {...(current === undefined ? {} : { description: current.providerLabel })}
          disabled={!props.canWrite || (options.length === 0 && backup === undefined)}
          onPress={() => setPicking(true)}
        />
      )}
    </ListSection>
  );
}
