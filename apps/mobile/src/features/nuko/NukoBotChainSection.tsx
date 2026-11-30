import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import {
  AuthSettingsWriteScope,
  NUKO_BOT_TITLE_MAX_CHARS,
  type NukoBotChainUpdate,
  nukoBotTree,
  nukoChief,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";

import { AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { m } from "../../i18n/messages";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** A Bot's title, whether it is the chief, and whom it reports to, on its page. */
export function NukoBotChainSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const canChangeAuthority = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const bots = groupBots(shells).bots.filter(
    (bot) => bot.environmentId === props.threadRef.environmentId,
  );
  const self = bots.find((bot) => bot.id === props.threadRef.threadId);
  const savedTitle = self?.botConfig?.title ?? "";
  const [title, setTitle] = useState(savedTitle);
  const [editedFrom, setEditedFrom] = useState(savedTitle);
  if (editedFrom !== savedTitle) {
    setEditedFrom(savedTitle);
    setTitle(savedTitle);
  }
  if (self === undefined) return null;
  const chief = nukoChief(bots);
  const isChief = chief?.id === self.id;
  // A Bot cannot report to itself or to anyone who reports to it, directly or not.
  const tree = nukoBotTree(bots);
  const start = tree.findIndex((entry) => entry.bot.id === self.id);
  const below = new Set<string>();
  for (
    let index = start + 1;
    index < tree.length && tree[index]!.depth > tree[start]!.depth;
    index++
  )
    below.add(tree[index]!.bot.id);
  const managers = bots.filter(
    (bot) => bot.id !== self.id && bot.id !== chief?.id && !below.has(bot.id),
  );
  const named = self.botConfig?.reportsTo;
  const reportsTo = managers.some((bot) => bot.id === named) ? named : undefined;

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
  const commitTitle = () => {
    const next = title.trim();
    if (next === savedTitle) return;
    save({ title: next === "" ? null : next });
  };

  return (
    <>
      <ListSection title={gt("Title", { $context: "a Bot's job title, such as Head of security" })}>
        <TextInput
          editable={props.canWrite}
          accessibilityLabel={gt("Title", {
            $context: "a Bot's job title, such as Head of security",
          })}
          placeholder={gt("Such as Head of security")}
          maxLength={NUKO_BOT_TITLE_MAX_CHARS}
          value={title}
          onChangeText={setTitle}
          onBlur={commitTitle}
          onSubmitEditing={commitTitle}
          returnKeyType="done"
          className="rounded-none border-0 bg-transparent px-4 py-3"
        />
      </ListSection>
      <ListSection>
        <ListToggleRow
          label={gt("Chief")}
          {...(chief !== undefined && !isChief
            ? { description: gt("{name} is the chief", { name: chief.title }) }
            : {})}
          value={isChief}
          disabled={!props.canWrite || (chief !== undefined && !isChief)}
          onValueChange={(checked) => save({ chief: checked })}
        />
      </ListSection>
      <ListSection>
        <ListToggleRow
          label={gt("Acts for me")}
          description={gt(
            "Lets this Bot answer its workers' questions and approve eligible commands and file changes in their workspace, their own scratch or temporary folders, and its assigned projects. Protected paths and broader permissions still need you. The server checks the command and named paths. Workspace scripts keep their usual access.",
          )}
          value={self.botConfig?.actsForMe === true}
          disabled={!props.canWrite || !canChangeAuthority}
          onValueChange={(actsForMe) => save({ actsForMe })}
        />
      </ListSection>
      {isChief ? null : (
        <ListSection title={gt("Reports to")}>
          <ListRow
            label={
              chief === undefined ? gt("No one") : gt("{name}, the chief", { name: chief.title })
            }
            selected={reportsTo === undefined}
            disabled={!props.canWrite}
            onPress={() => save({ reportsTo: null })}
          />
          {managers.map((bot) => (
            <ListRow
              key={bot.id}
              label={bot.title}
              {...(bot.botConfig?.title === undefined ? {} : { description: bot.botConfig.title })}
              selected={reportsTo === bot.id}
              disabled={!props.canWrite}
              onPress={() => save({ reportsTo: ThreadId.make(bot.id) })}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}
