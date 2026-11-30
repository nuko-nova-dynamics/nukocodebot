import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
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
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useEnvironmentScope } from "~/state/session";

import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { useQuietThreadShells } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

const NO_ONE = "";

/** A Bot's title, whom it reports to, and whether it is the chief, on its page. */
export function NukoBotChainSettings(props: { threadRef: ScopedThreadRef; canWrite: boolean }) {
  const gt = useGT();
  const canChangeAuthority = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const shells = useQuietThreadShells();
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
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
  const managers = bots.filter((bot) => bot.id !== self.id && !below.has(bot.id));
  const named = self.botConfig?.reportsTo;
  const reportsTo =
    named !== undefined && named !== chief?.id && managers.some((bot) => bot.id === named)
      ? named
      : NO_ONE;

  const save = (nukoBotChain: NukoBotChainUpdate) =>
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to update Bot"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
    });
  const commitTitle = () => {
    const next = title.trim();
    if (next === savedTitle) return;
    save({ title: next === "" ? null : next });
  };
  const defaultLabel =
    chief === undefined || isChief ? gt("No one") : gt("{name}, the chief", { name: chief.title });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="nuko-bot-title">
          {gt("Title", { $context: "a Bot's job title, such as Head of security" })}
        </Label>
        <Input
          id="nuko-bot-title"
          size="sm"
          value={title}
          maxLength={NUKO_BOT_TITLE_MAX_CHARS}
          placeholder={gt("Such as Head of security")}
          disabled={!props.canWrite}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={commitTitle}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitTitle();
            if (event.key === "Escape") setTitle(savedTitle);
          }}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="nuko-bot-chief">
          <T>Chief</T>
        </Label>
        <Switch
          id="nuko-bot-chief"
          size="sm"
          checked={isChief}
          disabled={!props.canWrite || (chief !== undefined && !isChief)}
          title={
            chief !== undefined && !isChief
              ? gt("{name} is the chief", { name: chief.title })
              : undefined
          }
          onCheckedChange={(checked) => save({ chief: checked })}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor="nuko-bot-acts-for-me">{gt("Acts for me")}</Label>
          <p id="nuko-bot-acts-for-me-description" className="text-muted-foreground text-xs">
            {gt(
              "Lets this Bot answer its workers' questions and approve eligible commands and file changes in their workspace, their own scratch or temporary folders, and its assigned projects. Protected paths and broader permissions still need you. The server checks the command and named paths. Workspace scripts keep their usual access.",
            )}
          </p>
        </div>
        <Switch
          id="nuko-bot-acts-for-me"
          aria-describedby="nuko-bot-acts-for-me-description"
          size="sm"
          checked={self.botConfig?.actsForMe === true}
          disabled={!props.canWrite || !canChangeAuthority}
          onCheckedChange={(actsForMe) => save({ actsForMe })}
        />
      </div>
      {isChief ? null : (
        <div className="flex items-center justify-between gap-3">
          <Label render={<span />}>
            <T>Reports to</T>
          </Label>
          <Select
            value={reportsTo}
            disabled={!props.canWrite}
            onValueChange={(value) =>
              save({ reportsTo: value === NO_ONE || value === null ? null : ThreadId.make(value) })
            }
          >
            <SelectTrigger
              aria-label={gt("Reports to")}
              size="compact"
              variant="ghost"
              className="w-auto max-w-40 min-w-0"
            >
              <SelectValue>
                {reportsTo === NO_ONE
                  ? defaultLabel
                  : (managers.find((bot) => bot.id === reportsTo)?.title ?? defaultLabel)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={NO_ONE}>{defaultLabel}</SelectItem>
              {managers
                .filter((bot) => bot.id !== chief?.id)
                .map((bot) => (
                  <SelectItem key={bot.id} value={bot.id}>
                    {bot.botConfig?.title === undefined
                      ? bot.title
                      : `${bot.title} · ${bot.botConfig.title}`}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
        </div>
      )}
    </div>
  );
}
