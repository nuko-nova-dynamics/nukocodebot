import { nukoIsBot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  type NukoBotChainUpdate,
  type NukoBotProject,
  nukoProjectChoices,
  nukoSameProject,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { m } from "../../i18n/messages";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const isOf = (ref: NukoBotProject) => (project: EnvironmentProject) =>
  nukoSameProject(ref, { environmentId: project.environmentId, projectId: project.id });

const keyOf = (project: { readonly environmentId: string; readonly projectId: string }) =>
  `${project.environmentId}\u0000${project.projectId}`;

const ACTION_ROW_CLASS =
  "min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-3 active:opacity-70";

function ProjectRow(props: {
  readonly listed: NukoBotProject;
  readonly project: EnvironmentProject | undefined;
  readonly machine: string | null;
  readonly connected: boolean;
  readonly canWrite: boolean;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  // Only a connected machine whose data is current can say a project is gone.
  const live = useAtomValue(environmentShell.statusAtom(props.listed.environmentId)) === "live";
  const current = props.connected && live;
  const label =
    props.project?.title ?? (current ? gt("Project no longer exists") : gt("Project not loaded"));
  const machine = props.machine ?? gt("A machine not connected here");
  return (
    <ListRow
      icon="folder"
      label={label}
      description={props.connected ? machine : gt("{machine} is not connected", { machine })}
      disabled={!props.canWrite}
      onPress={() =>
        Dialog.confirm({
          title: gt("Remove {title} from this Bot?", { title: label }),
          message: gt("The Bot can still work in it."),
          confirmText: gt("Remove"),
          destructive: true,
          onConfirm: props.onRemove,
        })
      }
    />
  );
}

function ActionRow(props: {
  readonly icon: "plus" | "checkmark";
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className={ACTION_ROW_CLASS}
    >
      <SymbolView
        name={props.icon}
        size={18}
        tintColorClassName="accent-primary-text"
        type="monochrome"
      />
      <Text textRole="body" className="text-primary-text">
        {props.label}
      </Text>
    </Pressable>
  );
}

/** The projects a Bot looks after, on its page: add from any connected machine, or remove. */
export function NukoBotProjectsSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const bot = shells.find(
    (shell) =>
      shell.environmentId === props.threadRef.environmentId &&
      shell.id === props.threadRef.threadId,
  );
  if (!nukoIsBot(bot)) return null;
  const listed = bot.botConfig.projects ?? [];
  const machineOf = (environmentId: string) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const isConnected = (environmentId: string) =>
    connected.some((environment) => environment.environmentId === environmentId);
  const picker = nukoProjectChoices({ projects, listed, machines: connected, query });
  const canAdd =
    props.canWrite &&
    nukoProjectChoices({ projects, listed, machines: connected, query: "" }).choices.length > 0;

  const save = (nukoBotChain: NukoBotChainUpdate) =>
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      Dialog.alert(
        gt("Failed to update Bot"),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    });
  const close = () => {
    setAdding(false);
    setQuery("");
  };

  return (
    <ListSection
      title={gt("Projects")}
      {...(listed.length === 0 && !adding
        ? { footer: gt("Projects this Bot looks after. It can still work in any project.") }
        : {})}
    >
      {listed.map((entry) => (
        <ProjectRow
          key={keyOf(entry)}
          listed={entry}
          project={projects.find(isOf(entry))}
          machine={machineOf(entry.environmentId)}
          connected={isConnected(entry.environmentId)}
          canWrite={props.canWrite}
          onRemove={() => save({ removeProject: entry })}
        />
      ))}
      {adding ? (
        <>
          <TextInput
            autoFocus
            accessibilityLabel={gt("Search projects or machines")}
            placeholder={gt("Search projects or machines")}
            value={query}
            onChangeText={setQuery}
            returnKeyType="search"
            className="rounded-none border-0 bg-transparent px-4 py-3"
          />
          {picker.choices.map(({ project, machine }) => (
            <ListRow
              key={keyOf({ environmentId: project.environmentId, projectId: project.id })}
              icon="plus"
              label={project.title}
              {...(connected.length > 1 ? { description: machine } : {})}
              onPress={() =>
                save({
                  addProject: { environmentId: project.environmentId, projectId: project.id },
                })
              }
            />
          ))}
          {picker.choices.length === 0 ? (
            <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
              {gt("No projects match")}
            </Text>
          ) : null}
          {picker.more > 0 ? (
            <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
              {gt("{count} more: type to narrow", { count: picker.more })}
            </Text>
          ) : null}
          <ActionRow icon="checkmark" label={gt("Done")} onPress={close} />
        </>
      ) : canAdd ? (
        <ActionRow icon="plus" label={gt("Add a project")} onPress={() => setAdding(true)} />
      ) : null}
    </ListSection>
  );
}
