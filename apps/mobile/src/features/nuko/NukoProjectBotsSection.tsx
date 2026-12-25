import { useAtomValue } from "@effect/atom-react";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { nukoBotsLookingAfter } from "@t3tools/contracts/nuko/botProjects";
import { useGT } from "gt-react-native";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import { SettingsSection } from "../settings/components/SettingsSection";

/** Which Bots look after this project, on its overview. Every checkout shown counts. */
export function NukoProjectBotsSection(props: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }>;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { environments } = useEnvironments();
  const bots = nukoBotsLookingAfter(
    groupBots(shells).bots,
    props.members.map((member) => ({ environmentId: member.environmentId, projectId: member.id })),
  );
  const multipleMachines = new Set(bots.map((bot) => bot.environmentId)).size > 1;
  const labelClass =
    Platform.OS === "android" ? "text-base text-foreground" : "text-lg text-foreground";
  return (
    <SettingsSection title={gt`Bots`}>
      {bots.length === 0 ? (
        <View className="gap-1 p-4">
          <Text className={labelClass}>{gt`No Bot looks after this project`}</Text>
          <Text className="text-sm leading-normal text-foreground-muted">
            {gt`Add it from a Bot's page, under Projects. Any Bot can still work in it.`}
          </Text>
        </View>
      ) : (
        bots.map((bot, index) => {
          const machine = environments.find(
            (environment) => environment.environmentId === bot.environmentId,
          )?.label;
          const detail = [bot.botConfig?.title, multipleMachines ? machine : undefined]
            .filter((part) => part !== undefined)
            .join(" · ");
          return (
            <View
              key={`${bot.environmentId}:${bot.id}`}
              className={index === 0 ? "gap-1 p-4" : "gap-1 border-t border-border-subtle p-4"}
            >
              <Text className={labelClass}>{bot.title}</Text>
              {detail === "" ? null : (
                <Text className="text-sm leading-normal text-foreground-muted">{detail}</Text>
              )}
            </View>
          );
        })
      )}
    </SettingsSection>
  );
}
