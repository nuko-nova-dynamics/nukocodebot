import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { nukoNewBotOfferedTools } from "@t3tools/client-runtime/nuko/bot-tools";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  DEFAULT_RUNTIME_MODE,
  type EnvironmentId,
  type ModelSelection,
  NUKO_BOT_TITLE_MAX_CHARS,
  type ProjectId,
  nukoHomeProjectOptions,
  nukoIsBot,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { nukoAvatarPlateColor } from "@t3tools/client-runtime/nuko/bot-chat-tint"; // nuko:
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import Animated, { ReduceMotion, ZoomIn } from "react-native-reanimated";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import {
  resolveProviderOptionDescriptors,
  withImplicitFastModeSelection,
} from "../../lib/providerOptions";
import { botFilesEnvironment } from "../../state/botFiles";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { stickyComposerModelSelectionAtom } from "../../state/use-composer-drafts";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { botChatEnvironment } from "../nuko/botChat/botChatState";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { scheduledTaskDefaultModel } from "../settings/scheduledTaskDraft";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarChooser, randomBotAvatarChoice } from "./BotAvatarChooser";
import { updateNewBotDraft, useBotMachines, useNewBotDraft } from "./new-bot";

const PREVIEW_PLATE = 104;
// Each pick pops the preview in again, so the new look lands with a little bounce.
const PREVIEW_ENTER = ZoomIn.springify()
  .damping(11)
  .stiffness(240)
  .reduceMotion(ReduceMotion.System);

/**
 * The draft's model. Until one is picked: the user's default model, else the newest Bot's model
 * on that machine, else the last model picked in the composer.
 */
function useNewBotModel() {
  const draft = useNewBotDraft();
  const environmentId = draft?.environmentId ?? null;
  const config = useEnvironmentServerConfig(environmentId);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const composerModel = useAtomValue(stickyComposerModelSelectionAtom);
  const selection =
    draft?.modelSelection ??
    scheduledTaskDefaultModel(config, null, [newestBotModel(shells, environmentId), composerModel]);
  const options = buildModelOptions(config, selection, undefined, null);
  const option =
    selection === null
      ? undefined
      : options.find(
          (entry) =>
            entry.selection.instanceId === selection.instanceId &&
            entry.selection.model === selection.model,
        );
  return { draft, config, selection, options, option };
}

function newestBotModel(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId | null,
): ModelSelection | null {
  let newest: EnvironmentThreadShell | null = null;
  for (const shell of shells) {
    if (shell.environmentId !== environmentId || !nukoIsBot(shell)) continue;
    if (newest === null || shell.createdAt > newest.createdAt) newest = shell;
  }
  return newest?.modelSelection ?? null;
}

const setModel = (modelSelection: ModelSelection) =>
  updateNewBotDraft((draft) => ({ ...draft, modelSelection }));

/** Starts a Bot: where it runs and its model. It greets the user and sets itself up in chat. */
export function NewBotRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const machines = useBotMachines();
  const { draft, config, selection, options, option } = useNewBotModel();
  const environmentId = draft?.environmentId ?? null;
  const projects = useProjects();
  // nuko: a home must be on the machine the Bot runs on.
  const homeOptions = environmentId === null ? [] : nukoHomeProjectOptions(projects, environmentId);
  const home = homeOptions.find((project) => project.id === draft?.homeProjectId);
  // nuko: the home project's skills come along; its servers only when added here.
  const canGiveTools = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const homeTools = useEnvironmentQuery(
    home === undefined || environmentId === null
      ? null
      : botChatEnvironment.projectTools({ environmentId, input: { projectId: home.id } }),
  );
  const [added, setAdded] = useState<{ home: ProjectId | null; names: ReadonlyArray<string> }>({
    home: null,
    names: [],
  });
  const addedNames = added.home === (home?.id ?? null) ? added.names : [];
  const offered = canGiveTools ? (homeTools.data?.mcpServers ?? []) : [];
  const offeredTools = nukoNewBotOfferedTools(offered, addedNames);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(botFilesEnvironment.create, { reportFailure: false });
  const setAvatar = useAtomCommand(threadEnvironment.setBotAvatar, { reportFailure: false });
  const [avatar, setAvatarChoice] = useState(randomBotAvatarChoice);
  // The random first look is not Julio's pick; any tap in the chooser is, even on the shown look.
  const [avatarPicked, setAvatarPicked] = useState(false);
  const [name, setName] = useState("");
  const { themeAppearance } = useAppearancePreferences();
  const look = botAvatarFor("new-bot", avatar);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = canCreate && !pending && selection !== null;

  const submit = async () => {
    if (!ready || environmentId === null || selection === null) return;
    setPending(true);
    setError(null);
    const given = name.trim();
    const nukoChain = {
      ...(given === "" ? {} : { named: true as const }),
      ...(avatarPicked ? { avatarPicked: true as const } : {}),
      ...(home === undefined ? {} : { homeProject: { environmentId, projectId: home.id } }),
      ...(home === undefined || offeredTools === undefined ? {} : { tools: offeredTools }),
    };
    const result = await create({
      environmentId,
      // Unnamed, the Bot asks Julio what to call it once it knows its job.
      input: {
        title: given === "" ? gt("New Bot") : given,
        instructions: "",
        modelSelection: withImplicitFastModeSelection(selection, config?.providers ?? []),
        ...(Object.keys(nukoChain).length === 0 ? {} : { nukoChain }),
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      // Creating takes no avatar, so the pick is set right after.
      void setAvatar({
        environmentId,
        input: { threadId: result.value.threadId, botAvatar: avatar },
      }).then((saved) => {
        if (saved._tag === "Success" || isAtomCommandInterrupted(saved)) return;
        Dialog.alert(
          gt("Could not set the Bot's look"),
          gt("The Bot was created. Pick its look again on its page under Edit."),
        );
      });
      selectDetail({
        name: "Thread",
        params: { environmentId: String(environmentId), threadId: String(result.value.threadId) },
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      );
    }
  };

  return (
    <FitSheet
      // A tap on the look or a model row while naming the Bot acts, not just closes the keyboard.
      keyboardShouldPersistTaps="handled"
      header={
        <SheetHeader
          title={gt("New Bot")}
          onCancel={() => navigation.goBack()}
          dismissDisabled={pending}
          confirm={{
            label: gt("Create", { $context: "verb, creates a Bot" }),
            onPress: () => void submit(),
            disabled: !ready,
            loading: pending,
          }}
        />
      }
    >
      <View className="gap-6">
        <View className="items-center pt-2">
          <Animated.View
            key={`${avatar.shape}:${avatar.color}`}
            entering={PREVIEW_ENTER}
            className="items-center justify-center rounded-full"
            style={{
              width: PREVIEW_PLATE,
              height: PREVIEW_PLATE,
              backgroundColor: nukoAvatarPlateColor(look.color, themeAppearance),
            }}
          >
            <BotAvatar
              threadId="new-bot"
              choice={avatar}
              state="idle"
              mood="happy"
              size={Math.round(PREVIEW_PLATE * 0.72)}
            />
          </Animated.View>
        </View>
        <ListSection
          title={gt("Name", { $context: "a Bot's name" })}
          footer={gt("Optional. Without a name, the Bot asks you what to call it.")}
        >
          <TextInput
            accessibilityLabel={gt("Name", { $context: "a Bot's name" })}
            placeholder={gt("Name your Bot")}
            value={name}
            onChangeText={setName}
            maxLength={NUKO_BOT_TITLE_MAX_CHARS}
            editable={!pending}
            autoCapitalize="words"
            returnKeyType="done"
            className="rounded-none border-0 bg-transparent px-4 py-3"
          />
        </ListSection>
        <ListSection title={gt("Look", { $context: "a Bot's avatar shape and color" })}>
          <BotAvatarChooser
            threadId="new-bot"
            value={avatar}
            disabled={pending}
            onChange={(choice) => {
              setAvatarChoice(choice);
              setAvatarPicked(true);
            }}
            centered
          />
        </ListSection>
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {gt(
            "A Bot coordinates other threads for you. Pick where it runs and its model, then tell it in the chat what to look after.",
          )}
        </Text>
        {machines.length > 1 ? (
          <ListSection title={gt("Machine")}>
            {machines.map((machine, index) => (
              <ListChoiceRow
                key={machine.environmentId}
                label={machine.label}
                leading={
                  <EnvironmentMachineSymbol
                    kind={machine.machine}
                    size={18}
                    tintColorClassName="accent-icon"
                  />
                }
                selected={machine.environmentId === environmentId}
                separated={index > 0}
                disabled={pending}
                onPress={() =>
                  // Each machine has its own providers, so its default model applies.
                  updateNewBotDraft((current) =>
                    current.environmentId === machine.environmentId
                      ? current
                      : {
                          environmentId: machine.environmentId,
                          modelSelection: null,
                          homeProjectId: null,
                        },
                  )
                }
              />
            ))}
          </ListSection>
        ) : null}
        <ListSection title={gt("Model")}>
          <ListRow
            label={
              option?.label ??
              selection?.model ??
              (options.length > 0 ? gt("Choose model") : gt("No models available"))
            }
            {...(option ? { description: option.providerLabel } : {})}
            disabled={pending || options.length === 0}
            onPress={() => navigation.navigate("NewBotModel")}
          />
        </ListSection>
        {homeOptions.length === 0 ? null : (
          <ListSection
            title={gt("Home project")}
            footer={
              (homeTools.data?.skills.length ?? 0) > 0
                ? gt(
                    "The Bot runs in this project's folder and reads its files. Skills from this project come along. Changes still go to workers.",
                  )
                : gt(
                    "Optional. The Bot runs in this project's folder and reads its files. Changes still go to workers.",
                  )
            }
          >
            {[null, ...homeOptions].map((project, index) => (
              <ListChoiceRow
                key={project?.id ?? "none"}
                label={project?.title ?? gt("None")}
                selected={(home?.id ?? null) === (project?.id ?? null)}
                separated={index > 0}
                disabled={pending}
                onPress={() =>
                  updateNewBotDraft((current) => ({
                    ...current,
                    homeProjectId: project?.id ?? null,
                  }))
                }
              />
            ))}
          </ListSection>
        )}
        {home === undefined || offered.length === 0 ? null : (
          <ListSection
            title={gt("Servers from {project}", { project: home.title })}
            footer={gt("Only the ones you add start for this Bot.")}
          >
            {offered.map((choice, index) => (
              <ListChoiceRow
                key={choice.name}
                label={gt("Add {name}", { name: choice.name })}
                selected={addedNames.includes(choice.name)}
                separated={index > 0}
                disabled={pending}
                onPress={() =>
                  setAdded({
                    home: home.id,
                    names: addedNames.includes(choice.name)
                      ? addedNames.filter((name) => name !== choice.name)
                      : [...addedNames, choice.name],
                  })
                }
              />
            ))}
          </ListSection>
        )}
        {error === null ? null : <ErrorBanner message={error} />}
      </View>
    </FitSheet>
  );
}

/** The model picker the New Bot sheet opens; a Bot has no runtime mode to pick. */
export function NewBotModelRouteScreen() {
  const navigation = useNavigation();
  const { draft, selection, options, option } = useNewBotModel();
  return (
    <ThreadSettingsPickerScreen
      environmentId={draft?.environmentId ?? null}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(options)}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => undefined}
      onSelectModel={(picked) => setModel(picked.selection)}
      optionDescriptors={resolveProviderOptionDescriptors({
        capabilities: option?.capabilities,
        selections: selection?.options,
      })}
      onUpdateOptionSelections={(selections) => {
        if (selection !== null) setModel({ ...selection, options: selections });
      }}
      runtimeMode={DEFAULT_RUNTIME_MODE}
      onClose={() => navigation.goBack()}
    />
  );
}
