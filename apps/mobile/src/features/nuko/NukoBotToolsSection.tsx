import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  nukoBotToolFixButton,
  nukoBotToolSecretName,
  nukoBotToolsInspectionKey,
} from "@t3tools/client-runtime/nuko/bot-chain";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type NukoBotToolCheck,
  nukoBotToolCheckState,
  type NukoBotTools,
  type NukoBotToolSource,
  nukoBotToolsAfter,
  nukoBotToolsEmpty,
  nukoIsBot,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { msg, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { m } from "../../i18n/messages";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpSignInSheet } from "../threads/McpSignInSheet";
import { botChatEnvironment } from "./botChat/botChatState";

const sameSource = (left: NukoBotToolSource | undefined, right: NukoBotToolSource | undefined) =>
  left?.kind === right?.kind &&
  (left?.kind !== "project" ||
    (right?.kind === "project" &&
      left.project.environmentId === right.project.environmentId &&
      left.project.projectId === right.project.projectId));

/** The one button a row that needs the user gets: Sign in, Add, Try again or Remove. */
function NukoBotToolFix(props: {
  readonly threadRef: ScopedThreadRef;
  readonly check: NukoBotToolCheck;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly checkedInstanceId: ProviderInstanceId;
  readonly canRemove: boolean;
  readonly onRemove: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const canSignIn = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const canAddSecret = useAtomValue(botChatEnvironment.addToolSecret.permissionAtom(environmentId));
  const canTryAgain = useAtomValue(botChatEnvironment.tryToolAgain.permissionAtom(environmentId));
  const addSecret = useAtomCommand(botChatEnvironment.addToolSecret, {
    label: "add a Bot's secret",
    reportFailure: false,
  });
  const tryAgain = useAtomCommand(botChatEnvironment.tryToolAgain, {
    label: "try a Bot's tool again",
    reportFailure: false,
  });
  const [signingIn, setSigningIn] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { check } = props;
  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    );
  };
  const errorLine =
    error === null ? null : (
      <Text
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        className="font-sans text-sm text-danger-foreground"
      >
        {error}
      </Text>
    );

  const button = nukoBotToolFixButton(check, props.activeProviderThreadId);
  const secretName = nukoBotToolSecretName(check);
  if (button === "messageFirst")
    return canSignIn ? (
      <Text className="font-sans text-sm text-foreground-muted">
        {gt("Send the Bot a message first, then sign in.")}
      </Text>
    ) : null;
  if (button === "signIn" && props.activeProviderThreadId !== null) {
    if (!canSignIn) return null;
    const providerThreadId = props.activeProviderThreadId;
    return (
      <>
        <Button
          label={gt("Sign in")}
          accessibilityLabel={gt("Sign in to {server}", { server: check.name })}
          size="compact"
          onPress={() => setSigningIn(true)}
        />
        {signingIn ? (
          <McpSignInSheet
            environmentId={environmentId}
            target={{
              threadId,
              providerThreadId,
              server: check.name,
              checkedInstanceId: props.checkedInstanceId,
            }}
            onClose={() => {
              setSigningIn(false);
              props.onChanged();
            }}
          />
        ) : null}
      </>
    );
  }
  if (button === "addSecret" && secretName !== null) {
    if (!canAddSecret) return null;
    const submit = async () => {
      if (value === "" || busy) return;
      setBusy(true);
      setError(null);
      const result = await addSecret({
        environmentId,
        input: { threadId, name: secretName, value: Redacted.make(value) },
      });
      setBusy(false);
      if (result._tag === "Failure") {
        failed(result);
        return;
      }
      setValue("");
      props.onChanged();
    };
    return (
      <>
        <TextInput
          accessibilityLabel={gt("Value for {name}", { name: secretName })}
          placeholder={gt("Paste the value")}
          value={value}
          onChangeText={setValue}
          editable={!busy}
          secureTextEntry
          autoCorrect={false}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          textContentType="none"
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
        />
        <Button
          label={gt("Add")}
          size="compact"
          loading={busy}
          disabled={value === ""}
          onPress={() => void submit()}
        />
        {errorLine}
      </>
    );
  }
  if (button === "tryAgain") {
    if (!canTryAgain) return null;
    return (
      <>
        <Button
          label={gt("Try again")}
          size="compact"
          loading={busy}
          onPress={async () => {
            setBusy(true);
            setError(null);
            const result = await tryAgain({ environmentId, input: { threadId, name: check.name } });
            setBusy(false);
            if (result._tag === "Failure") failed(result);
            else props.onChanged();
          }}
        />
        {errorLine}
      </>
    );
  }
  if (button === "remove" && props.canRemove)
    return (
      <Button
        label={gt("Remove")}
        accessibilityLabel={gt("Remove {name}", { name: check.name })}
        tone="danger"
        size="compact"
        onPress={props.onRemove}
      />
    );
  return null;
}

/**
 * A Bot's own skills, MCP servers and secret names on the phone: each with whether its machine has
 * it, and the one button that fixes it. Picking new ones happens on desktop.
 */
export function NukoBotToolsSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const projects = useProjects();
  const bot = shells.find(
    (shell) =>
      shell.environmentId === props.threadRef.environmentId &&
      shell.id === props.threadRef.threadId,
  );
  // The names pick vault items and servers, so the server also asks for the settings grant.
  const canChangeSettings = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const canWrite = props.canWrite && canChangeSettings;
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const isBot = nukoIsBot(bot);
  const inspection = useEnvironmentQuery(
    isBot
      ? botChatEnvironment.inspectTools({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId },
        })
      : null,
  );
  const toolStatuses = nukoBotToolsInspectionKey(bot);
  const seenStatuses = useRef(toolStatuses);
  const refreshInspection = inspection.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Bot's saved tools or statuses changed, so the open section reads them again
  useEffect(() => {
    if (seenStatuses.current === toolStatuses) return;
    seenStatuses.current = toolStatuses;
    refreshInspection();
  }, [toolStatuses, refreshInspection, seenStatuses]);
  if (!isBot) return null;
  const tools = bot.botConfig.tools ?? {};
  const save = (next: NukoBotTools) =>
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: {
        threadId: props.threadRef.threadId,
        // The set this edit started from, so a save from another device is not undone.
        nukoBotChain: {
          tools: nukoBotToolsEmpty(next) ? null : next,
          toolsBase: bot.botConfig.tools ?? null,
        },
      },
    }).then((result) => {
      if (result._tag === "Success") {
        inspection.refresh();
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      Dialog.alert(
        gt("Failed to update Bot"),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    });
  const sourceLabel = (from: NukoBotToolSource | undefined) => {
    if (from === undefined) return gt("1Password, Agent Secrets");
    if (from.kind === "machine") return gt("This machine");
    if (from.kind === "nuko") return gt("Nuko MCP settings");
    return (
      projects.find(
        (project) =>
          project.environmentId === from.project.environmentId &&
          project.id === from.project.projectId,
      )?.title ?? gt("A project")
    );
  };
  const kindLabel = (kind: NukoBotToolCheck["kind"]) =>
    kind === "skill"
      ? gt("Skill", { $context: "a Bot's skill" })
      : kind === "mcpServer"
        ? gt("MCP server")
        : gt("Secret", { $context: "a named credential" });
  const provider =
    PROVIDER_DISPLAY_NAMES[(inspection.data?.driver ?? "") as ProviderDriverKind] ?? null;
  const stateLabel = (check: NukoBotToolCheck) => {
    const state = nukoBotToolCheckState(check);
    if (state === "ready") return gt("Ready");
    if (state === "missing") return gt("Missing");
    if (state === "needsSignIn") return gt("Needs sign-in");
    if (state === "needsSecret") return gt("Needs secret");
    if (state === "notSetUp") return gt("Not set up here");
    if (state === "programMissing") return gt("Program missing");
    if (state === "failing") return gt("Failing", { $context: "a Bot's tool status" });
    if (state === "notFound") return gt("Not found");
    return provider === null ? gt("Can't run here") : gt("Can't run on {provider}", { provider });
  };
  const arrivalLabel = (check: NukoBotToolCheck) =>
    check.arrives === "provider"
      ? provider === null
        ? gt("Loaded by its provider")
        : gt("Loaded by {provider}", { provider })
      : check.arrives === "session"
        ? gt("Added by Nuko")
        : check.arrives === "carried"
          ? gt("Through Nuko")
          : null;
  const rows = [
    ...(tools.skills ?? []).map((ref) => ({ kind: "skill" as const, ...ref })),
    ...(tools.mcpServers ?? []).map((ref) => ({ kind: "mcpServer" as const, ...ref })),
    ...(tools.secrets ?? []).map((name) => ({ kind: "secret" as const, name, from: undefined })),
  ].map((row) => ({
    ...row,
    check: inspection.data?.checks.find(
      (check) =>
        check.kind === row.kind && check.name === row.name && sameSource(check.from, row.from),
    ),
  }));

  return (
    <ListSection
      title={gt("Skills & tools")}
      footer={
        rows.length === 0
          ? gt(
              "Its own skills, MCP servers and secret names, on top of what every session on its machine gets. Pick them on desktop.",
            )
          : inspection.error !== null
            ? gt("Couldn't check its machine: {error}", { error: inspection.error })
            : gt("Checked on the Bot's machine. Add new ones on desktop.")
      }
    >
      {rows.map((row) => (
        <View key={`${row.kind}:${row.name}:${sourceLabel(row.from)}`} className="bg-grouped-card">
          <ListRowLayout
            icon={
              row.check?.status === "missing"
                ? "exclamationmark.triangle"
                : row.check?.status === "ready"
                  ? "checkmark.circle.fill"
                  : "wrench.and.screwdriver"
            }
            label={row.name}
            description={[
              kindLabel(row.kind),
              row.check === undefined ? null : stateLabel(row.check),
              row.kind === "secret" && row.check?.status === "missing"
                ? null
                : sourceLabel(row.from),
              row.check === undefined
                ? null
                : row.check.status === "missing"
                  ? row.check.detail
                  : arrivalLabel(row.check),
            ]
              .filter((part) => part)
              .join(" · ")}
          />
          {row.check === undefined ||
          nukoBotToolFixButton(row.check, bot.activeProviderThreadId) === null ? null : (
            <View className="items-start gap-2 px-4 pb-2">
              <NukoBotToolFix
                // A typed value never carries over to another machine, Bot or secret.
                key={[
                  props.threadRef.environmentId,
                  props.threadRef.threadId,
                  row.kind,
                  row.name,
                  nukoBotToolSecretName(row.check) ?? "",
                ].join("\n")}
                threadRef={props.threadRef}
                check={row.check}
                activeProviderThreadId={bot.activeProviderThreadId}
                checkedInstanceId={bot.modelSelection.instanceId}
                canRemove={canWrite}
                onRemove={() =>
                  save(
                    nukoBotToolsAfter(tools, {
                      remove:
                        row.kind === "secret"
                          ? { secrets: [row.name] }
                          : row.kind === "skill"
                            ? { skills: [{ name: row.name, from: row.from! }] }
                            : { mcpServers: [{ name: row.name, from: row.from! }] },
                    }),
                  )
                }
                onChanged={() => inspection.refresh()}
              />
            </View>
          )}
        </View>
      ))}
    </ListSection>
  );
}
