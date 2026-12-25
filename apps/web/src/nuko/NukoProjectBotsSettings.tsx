import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { nukoBotsLookingAfter } from "@t3tools/contracts/nuko/botProjects";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { useQuietThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

/** Which Bots look after this project, on its settings page. Every checkout counts. */
export function NukoProjectBotsSettings(props: {
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const shells = useQuietThreadShells();
  const { environments } = useEnvironments();
  const refs = props.members.map((member) => ({
    environmentId: member.environmentId,
    projectId: member.id,
  }));
  const bots = nukoBotsLookingAfter(groupBots(shells).bots, refs);
  const machineOf = (environmentId: string) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label;
  const multipleMachines = new Set(bots.map((bot) => bot.environmentId)).size > 1;
  return (
    <SettingsSection title={gt`Bots`}>
      {bots.length === 0 ? (
        <SettingsRow
          title={gt`No Bot looks after this project`}
          description={
            <T>Add it from a Bot's page, under Projects. Any Bot can still work in it.</T>
          }
        />
      ) : (
        bots.map((bot) => (
          <SettingsRow
            key={`${bot.environmentId}:${bot.id}`}
            title={
              bot.botConfig?.title === undefined
                ? bot.title
                : `${bot.title} · ${bot.botConfig.title}`
            }
            description={multipleMachines ? machineOf(bot.environmentId) : undefined}
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(scopeThreadRef(bot.environmentId, bot.id)),
                  })
                }
              >
                <T>Open</T>
              </Button>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}
