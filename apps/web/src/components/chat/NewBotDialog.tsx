import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nukoNewBotOfferedTools } from "@t3tools/client-runtime/nuko/bot-tools";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoHomeProjectOptions } from "@t3tools/contracts/nuko/botProjects";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { useState, type FormEvent } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { botFilesEnvironment } from "~/state/botFiles";
import { useProjects } from "~/state/entities";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { nukoBotFailureAction, nukoBotFailureOf } from "~/nuko/botUi/botFailure";
import { botChatEnvironment } from "~/nuko/botUi/state";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { TraitsPicker } from "./TraitsPicker";

const newBotEnvironmentAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("bots:new-bot-dialog-environment"),
);

export function openNewBotDialog(environmentId: EnvironmentId): void {
  appAtomRegistry.set(newBotEnvironmentAtom, environmentId);
}

const close = () => appAtomRegistry.set(newBotEnvironmentAtom, null);

// nuko: the Select's value for "no home project".
const NO_HOME = "none";

/** Hosted once at the root, so the command palette can open it from anywhere. */
export function NewBotDialogHost() {
  const environmentId = useAtomValue(newBotEnvironmentAtom);
  return environmentId === null ? null : (
    <NewBotDialog key={environmentId} initialEnvironmentId={environmentId} />
  );
}

/** Connected machines that can host a Bot: it runs in a scratch folder there. */
function useBotMachines() {
  const { environments } = useEnvironments();
  const canOperate = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  return environments
    .filter(
      (environment) =>
        canOperate.has(environment.environmentId) &&
        availableScratchWorkspaceRoot(environment.connection.phase, environment.serverConfig) !==
          null,
    )
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
    }));
}

function NewBotDialog({ initialEnvironmentId }: { readonly initialEnvironmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const machines = useBotMachines();
  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
  const machine = machines.find((entry) => entry.environmentId === environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(botFilesEnvironment.create, { reportFailure: false });
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const [homeId, setHomeId] = useState<ProjectId | null>(null); // nuko:
  const projects = useProjects();
  const homeOptions = nukoHomeProjectOptions(projects, environmentId);
  const home = homeOptions.find((project) => project.id === homeId);
  // nuko: the home project's skills come along; its servers only when added here.
  const messages = useMessages();
  const canGiveTools = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const homeTools = useEnvironmentQuery(
    home === undefined
      ? null
      : botChatEnvironment.projectTools({ environmentId, input: { projectId: home.id } }),
    messages,
  );
  const [added, setAdded] = useState<{ home: ProjectId | null; names: ReadonlyArray<string> }>({
    home: null,
    names: [],
  });
  const addedNames = added.home === (home?.id ?? null) ? added.names : [];
  const offered = canGiveTools ? (homeTools.data?.mcpServers ?? []) : [];
  const offeredTools = nukoNewBotOfferedTools(offered, addedNames);
  const toggleServer = (name: string) =>
    setAdded({
      home: home?.id ?? null,
      names: addedNames.includes(name)
        ? addedNames.filter((other) => other !== name)
        : [...addedNames, name],
    });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorAction, setErrorAction] = useState<ReturnType<typeof nukoBotFailureAction>>(null);

  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const selection = picked ?? scheduledTaskDefaultModel({ settings, providers }, null);
  const shownInstanceId =
    selection?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const shownModel = selection?.model ?? "";
  const shownEntry = instanceEntries.find((entry) => entry.instanceId === shownInstanceId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    shownInstanceId,
    shownModel,
  );
  const ready = canCreate && !pending && selection !== null;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ready || selection === null) return;
    setPending(true);
    setError(null);
    setErrorAction(null);
    const result = await create({
      environmentId,
      // The Bot names itself once it knows its job.
      input: {
        title: gt`New Bot`,
        instructions: "",
        modelSelection: selection,
        ...(home === undefined
          ? {}
          : {
              nukoChain: {
                homeProject: { environmentId, projectId: home.id },
                ...(offeredTools === undefined ? {} : { tools: offeredTools }),
              },
            }),
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      close();
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = nukoBotFailureOf(environmentId, result, messages);
      setError(failure.description);
      // No resend: a create whose reply was lost may have made the Bot already.
      setErrorAction(nukoBotFailureAction(environmentId, failure, undefined, messages));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (open || pending ? undefined : close())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>New Bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              A Bot coordinates other threads for you. Pick where it runs and its model, then tell
              it in the chat what to look after.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="new-bot"
            className="flex flex-col gap-3"
            onSubmit={(event) => void submit(event)}
          >
            {machines.length > 1 ? (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Machine</T>
                </Label>
                <Select
                  value={environmentId}
                  disabled={pending}
                  onValueChange={(value) => {
                    if (value === null || value === environmentId) return;
                    setEnvironmentId(value);
                    // Each machine has its own providers, so its default model applies.
                    setPicked(null);
                    setHomeId(null);
                    // The failure and its Reconnect were about the machine just left.
                    setError(null);
                    setErrorAction(null);
                  }}
                >
                  <SelectTrigger aria-label={gt`Machine`} className="w-full" size="sm">
                    <SelectValue>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <EnvironmentMachineIcon
                          kind={machine?.machine ?? "server"}
                          className="size-3.5 shrink-0"
                        />
                        <span className="truncate">{machine?.label ?? environmentId}</span>
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {machines.map((entry) => (
                      <SelectItem key={entry.environmentId} value={entry.environmentId}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          <EnvironmentMachineIcon
                            kind={entry.machine}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">{entry.label}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Model</T>
              </Label>
              <div className="flex flex-wrap items-center gap-1.5">
                <ProviderModelPicker
                  environmentId={environmentId}
                  disabled={pending}
                  activeInstanceId={shownInstanceId}
                  model={shownModel}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  isComposerOwned={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onInstanceModelChange={(instanceId, model) =>
                    setPicked(createModelSelection(instanceId, model))
                  }
                />
                {selection !== null && shownEntry !== undefined ? (
                  <TraitsPicker
                    provider={shownEntry.driverKind}
                    models={shownEntry.models}
                    model={shownModel}
                    modelOptions={selection.options ?? []}
                    allowPromptInjectedEffort={false}
                    includePlanAgent={selectsPlanAgent(selection.options)}
                    disabled={pending}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      setPicked(createModelSelection(shownInstanceId, shownModel, options))
                    }
                  />
                ) : null}
              </div>
            </div>
            {homeOptions.length === 0 ? null : (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Home project</T>
                </Label>
                <Select
                  value={home?.id ?? NO_HOME}
                  disabled={pending}
                  onValueChange={(value) =>
                    setHomeId(value === null || value === NO_HOME ? null : (value as ProjectId))
                  }
                >
                  <SelectTrigger aria-label={gt`Home project`} className="w-full" size="sm">
                    <SelectValue>
                      <span className="truncate">{home?.title ?? gt`None`}</span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NO_HOME}>
                      <T>None</T>
                    </SelectItem>
                    {homeOptions.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        <span className="truncate">{project.title}</span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="text-muted-foreground text-xs">
                  <T>
                    Optional. The Bot runs in this project's folder and reads its files. Changes
                    still go to workers.
                  </T>
                </p>
                {home === undefined || homeTools.data === null ? null : (
                  <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                    {homeTools.data.skills.length === 0 ? null : (
                      <span>
                        <T>Skills from this project come along.</T>
                      </span>
                    )}
                    {offered.length === 0 ? null : (
                      <>
                        <span>
                          <T>Its servers:</T>
                        </span>
                        {offered.map((choice) => (
                          <InlineButton
                            key={choice.name}
                            disabled={pending}
                            aria-pressed={addedNames.includes(choice.name)}
                            onClick={() => toggleServer(choice.name)}
                          >
                            {addedNames.includes(choice.name)
                              ? gt`${{ name: choice.name }} added`
                              : gt`Add ${{ name: choice.name }}`}
                          </InlineButton>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
            {error === null ? null : (
              <p className="text-destructive text-xs" role="alert">
                {error}
                {errorAction === null ? null : (
                  <>
                    {" "}
                    <InlineButton
                      tone="muted"
                      onClick={() => {
                        errorAction.run();
                        setError(null);
                        setErrorAction(null);
                      }}
                    >
                      {errorAction.label}
                    </InlineButton>
                  </>
                )}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="new-bot" size="sm" disabled={!ready}>
            {pending ? gt`Starting Bot…` : gt`Create Bot`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
