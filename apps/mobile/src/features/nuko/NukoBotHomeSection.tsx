import { nukoIsBot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type NukoBotProject,
  nukoHomeProjectChoices,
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
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const ACTION_ROW_CLASS =
  "min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-3 active:opacity-70";

function ActionRow(props: {
  readonly icon: "pencil" | "checkmark";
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

/** The project a Bot runs in and reads, on its page: pick one on its machine, or clear it. */
export function NukoBotHomeSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const live = useAtomValue(environmentShell.statusAtom(props.threadRef.environmentId)) === "live";
  const projects = useProjects();
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const bot = shells.find(
    (shell) =>
      shell.environmentId === props.threadRef.environmentId &&
      shell.id === props.threadRef.threadId,
  );
  if (!nukoIsBot(bot)) return null;
  const home = bot.botConfig.homeProject;
  const project =
    home === undefined
      ? undefined
      : projects.find((entry) =>
          nukoSameProject(home, { environmentId: entry.environmentId, projectId: entry.id }),
        );
  const choices = (search: string) =>
    nukoHomeProjectChoices({
      projects,
      environmentId: props.threadRef.environmentId,
      home,
      query: search,
    });
  const picker = choices(query);
  const canPick = props.canWrite && choices("").choices.length > 0;

  const close = () => {
    setPicking(false);
    setQuery("");
  };
  const save = (homeProject: NukoBotProject | null) => {
    close();
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain: { homeProject } },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      Dialog.alert(
        gt("Failed to update Bot"),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    });
  };
  const title =
    project?.title ?? (live ? gt("Project no longer exists") : gt("Project not loaded"));

  return (
    <ListSection
      title={gt("Home project")}
      {...(home === undefined && !picking
        ? {
            footer: gt(
              "None: it runs in a scratch folder. With a home project it reads that project's files, and changes still go to workers.",
            ),
          }
        : {})}
    >
      {home === undefined ? null : (
        <ListRow
          icon="house"
          label={title}
          description={
            project === undefined
              ? gt("Runs in a scratch folder until the project is back")
              : gt("Reads its files here. Changes go to workers.")
          }
          disabled={!props.canWrite}
          onPress={() =>
            Dialog.confirm({
              title: gt("Remove the home project?"),
              message: gt("The Bot goes back to a scratch folder."),
              confirmText: gt("Remove"),
              destructive: true,
              onConfirm: () => save(null),
            })
          }
        />
      )}
      {picking ? (
        <>
          <TextInput
            autoFocus
            accessibilityLabel={gt("Search projects")}
            placeholder={gt("Search projects")}
            value={query}
            onChangeText={setQuery}
            returnKeyType="search"
            className="rounded-none border-0 bg-transparent px-4 py-3"
          />
          {picker.choices.map(({ project: choice }) => (
            <ListRow
              key={choice.id}
              icon="folder"
              label={choice.title}
              onPress={() => save({ environmentId: choice.environmentId, projectId: choice.id })}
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
      ) : canPick ? (
        <ActionRow
          icon="pencil"
          label={gt("Choose a home project")}
          onPress={() => setPicking(true)}
        />
      ) : null}
    </ListSection>
  );
}
