import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type NukoBotToolFixButton,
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
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type NukoBotToolCheck,
  nukoBotToolCheckState,
  type NukoBotToolChoice,
  type NukoBotTools,
  type NukoBotToolSource,
  type NukoBotToolsInspection,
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
import { T, useGT, useMessages } from "gt-react";
import {
  CircleCheckIcon,
  KeyRoundIcon,
  PlugIcon,
  PlusIcon,
  RotateCwIcon,
  TriangleAlertIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { McpSignInAction } from "~/components/chat/McpSignInAction";
import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSearchInput,
  MenuTrigger,
} from "~/components/ui/menu";
import { Button, InlineButton } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { botChatEnvironment } from "./botUi/state";

const PICKER_LIMIT = 40;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;

type Kind = NukoBotToolCheck["kind"];

const sameSource = (left: NukoBotToolSource | undefined, right: NukoBotToolSource | undefined) =>
  left?.kind === right?.kind &&
  (left?.kind !== "project" ||
    (right?.kind === "project" &&
      left.project.environmentId === right.project.environmentId &&
      left.project.projectId === right.project.projectId));

/** The Bot's names in its own order, each with what its machine last said about it. */
function rowsOf(tools: NukoBotTools, checks: ReadonlyArray<NukoBotToolCheck> | null) {
  const find = (kind: Kind, name: string, from?: NukoBotToolSource) =>
    checks?.find(
      (check) => check.kind === kind && check.name === name && sameSource(check.from, from),
    );
  return [
    ...(tools.skills ?? []).map((ref) => ({
      kind: "skill" as const,
      name: ref.name,
      from: ref.from,
      check: find("skill", ref.name, ref.from),
    })),
    ...(tools.mcpServers ?? []).map((ref) => ({
      kind: "mcpServer" as const,
      name: ref.name,
      from: ref.from,
      check: find("mcpServer", ref.name, ref.from),
    })),
    ...(tools.secrets ?? []).map((name) => ({
      kind: "secret" as const,
      name,
      from: undefined,
      check: find("secret", name),
    })),
  ];
}

const KIND_ICON = { skill: WrenchIcon, mcpServer: PlugIcon, secret: KeyRoundIcon } as const;

/**
 * The one button a row that needs the user gets: Sign in, Add, Try again or Remove. `button` is
 * already narrowed to what this user may do.
 */
function NukoBotToolFix(props: {
  readonly threadRef: ScopedThreadRef;
  readonly check: NukoBotToolCheck;
  readonly button: NukoBotToolFixButton;
  readonly inspection: NukoBotToolsInspection | null;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly checkedInstanceId: ProviderInstanceId;
  readonly onRemove: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const addSecret = useAtomCommand(botChatEnvironment.addToolSecret, { reportFailure: false });
  const tryAgain = useAtomCommand(botChatEnvironment.tryToolAgain, { reportFailure: false });
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { check } = props;
  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."));
  };

  const { button } = props;
  const secretName = nukoBotToolSecretName(check);
  if (button === "messageFirst")
    return (
      <span className="text-2xs text-muted-foreground">
        <T>Send the Bot a message first, then sign in.</T>
      </span>
    );
  if (button === "signIn" && props.activeProviderThreadId !== null)
    return (
      <span className="flex">
        <McpSignInAction
          environmentId={environmentId}
          threadId={threadId}
          providerThreadId={props.activeProviderThreadId}
          checkedInstanceId={props.checkedInstanceId}
          server={check.name}
          noticeAt={props.inspection === null ? 0 : Date.parse(props.inspection.checkedAt)}
          onSignedIn={props.onChanged}
        />
      </span>
    );
  if (button === "addSecret" && secretName !== null) {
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
      toastManager.add({
        type: "success",
        title: gt("Saved {name} to 1Password", { name: secretName }),
      });
      props.onChanged();
    };
    return (
      <form
        className="mt-1 flex flex-col gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <span className="flex items-center gap-1.5">
          <Input
            type="password"
            size="compact"
            autoComplete="off"
            spellCheck={false}
            aria-label={gt("Value for {name}", { name: secretName })}
            placeholder={gt("Paste the value")}
            value={value}
            disabled={busy}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" size="xs" variant="outline" disabled={value === "" || busy}>
            <T>Add</T>
          </Button>
        </span>
        {error !== null ? (
          <span role="alert" className="text-2xs text-destructive-foreground">
            {error}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground">
            <T>Saved to this machine's 1Password vault, never to the Bot or a chat.</T>
          </span>
        )}
      </form>
    );
  }
  if (button === "tryAgain")
    return (
      <span className="flex flex-col items-start gap-0.5">
        <InlineButton
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            const result = await tryAgain({ environmentId, input: { threadId, name: check.name } });
            setBusy(false);
            if (result._tag === "Failure") failed(result);
            else props.onChanged();
          }}
        >
          <T>Try again</T>
        </InlineButton>
        {error !== null ? (
          <span role="alert" className="text-2xs text-destructive-foreground">
            {error}
          </span>
        ) : null}
      </span>
    );
  if (button === "remove")
    return (
      <span className="flex">
        <InlineButton tone="destructive" onClick={props.onRemove}>
          <T>Remove</T>
        </InlineButton>
      </span>
    );
  return null;
}

/**
 * A Bot's own skills, MCP servers and secret names, on its page: pick them from what its machine
 * has, and see whether each is there. A missing one is left out of the Bot's sessions.
 */
export function NukoBotToolsSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const bot = useQuietThreadShell(props.threadRef);
  // The names pick vault items and servers, so the server also asks for the settings grant.
  const canOperate = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const canChangeSettings = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const canWrite = canOperate && canChangeSettings;
  // A secret name picks a 1Password item, which the server leaves to the providers grant.
  const canNameSecrets = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthProvidersManageScope,
  );
  const canSignIn = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(props.threadRef.environmentId),
  );
  const canAddSecret = useAtomValue(
    botChatEnvironment.addToolSecret.permissionAtom(props.threadRef.environmentId),
  );
  const canTryAgain = useAtomValue(
    botChatEnvironment.tryToolAgain.permissionAtom(props.threadRef.environmentId),
  );
  const projects = useProjects();
  const { environments } = useEnvironments();
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
  const isBot = nukoIsBot(bot);
  const inspection = useEnvironmentQuery(
    isBot
      ? botChatEnvironment.inspectTools({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId },
        })
      : null,
    messages,
  );
  const toolStatuses = nukoBotToolsInspectionKey(bot);
  const seenStatuses = useRef(toolStatuses);
  const refreshInspection = inspection.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Bot's saved tools or statuses changed, so the open section reads them again
  useEffect(() => {
    if (seenStatuses.current === toolStatuses) return;
    seenStatuses.current = toolStatuses;
    refreshInspection();
  }, [toolStatuses, refreshInspection]);
  const [query, setQuery] = useState("");
  if (!isBot) return null;
  const tools = bot.botConfig.tools ?? {};
  const machine =
    environments.find((entry) => entry.environmentId === props.threadRef.environmentId)?.label ??
    gt("this machine");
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
      toastManager.add({
        type: "error",
        title: gt("Failed to update Bot"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
    });

  const picked = (kind: "skill" | "mcpServer", choice: NukoBotToolChoice) =>
    ((kind === "skill" ? tools.skills : tools.mcpServers) ?? []).some(
      (ref) => ref.name === choice.name && sameSource(ref.from, choice.from),
    );
  const search = query.trim().toLowerCase();
  const filter = (kind: "skill" | "mcpServer", list: ReadonlyArray<NukoBotToolChoice>) =>
    list.filter(
      (choice) =>
        !picked(kind, choice) &&
        (search === "" ||
          choice.name.toLowerCase().includes(search) ||
          sourceLabel(choice.from).toLowerCase().includes(search)),
    );
  const skillChoices = filter("skill", inspection.data?.choices.skills ?? []);
  const serverChoices = filter("mcpServer", inspection.data?.choices.mcpServers ?? []);
  const secretCandidate = query.trim().toUpperCase();
  const offerSecret =
    canNameSecrets &&
    SECRET_NAME.test(secretCandidate) &&
    !(tools.secrets ?? []).includes(secretCandidate);
  const shownSkills = skillChoices.slice(0, PICKER_LIMIT);
  const shownServers = serverChoices.slice(0, Math.max(0, PICKER_LIMIT - shownSkills.length));
  const hidden =
    skillChoices.length - shownSkills.length + serverChoices.length - shownServers.length;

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
  const rows = rowsOf(tools, inspection.data?.checks ?? null);
  const allowed = {
    signIn: canSignIn,
    messageFirst: canSignIn,
    addSecret: canAddSecret,
    tryAgain: canTryAgain,
    remove: canWrite,
  } satisfies Record<NukoBotToolFixButton, boolean>;
  const fixOf = (check: NukoBotToolCheck | undefined) => {
    const button = check && nukoBotToolFixButton(check, bot.activeProviderThreadId);
    return button && allowed[button] ? button : null;
  };
  const missing = rows.filter((row) => row.check?.status === "missing").length;

  return (
    <ThreadDetailsSection
      headingId="bot-board-tools"
      title={gt("Skills & tools")}
      actions={
        <div className="flex items-center gap-0.5">
          {rows.length > 0 ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt("Check again")}
                  disabled={inspection.isPending}
                  onClick={() => inspection.refresh()}
                >
                  <RotateCwIcon className={cn("size-3.5", inspection.isPending && "opacity-50")} />
                </ThreadDetailsControl>
              }
              label={<T>Check again on this machine</T>}
            />
          ) : null}
          {canWrite ? (
            <Menu
              // Its projects may have changed since the last check, so opening asks again.
              onOpenChange={(open) => (open ? inspection.refresh() : setQuery(""))}
            >
              <SharedTooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <ThreadDetailsControl
                        size="icon-xs"
                        variant="ghost"
                        part="icon"
                        aria-label={gt("Add a skill, MCP server or secret")}
                      />
                    }
                  />
                }
                label={<T>Add a skill, MCP server or secret</T>}
              >
                <PlusIcon className="size-3.5" />
              </SharedTooltipTrigger>
              <MenuPopup side="bottom" align="end" className="max-h-96 w-80">
                <MenuSearchInput
                  autoFocus
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  placeholder={gt("Search, or type a secret's name")}
                  aria-label={gt("Search skills and MCP servers")}
                />
                {offerSecret ? (
                  <MenuGroup>
                    <MenuItem
                      onClick={() =>
                        save(nukoBotToolsAfter(tools, { add: { secrets: [secretCandidate] } }))
                      }
                    >
                      <KeyRoundIcon className="size-3.5" />
                      <MenuItemLabel>
                        {gt("Add secret {name}", { name: secretCandidate })}
                      </MenuItemLabel>
                    </MenuItem>
                  </MenuGroup>
                ) : null}
                {shownSkills.length > 0 ? (
                  <MenuGroup>
                    <MenuGroupLabel>
                      <T>Skills</T>
                    </MenuGroupLabel>
                    {shownSkills.map((choice) => (
                      <MenuItem
                        key={`skill:${choice.name}:${sourceLabel(choice.from)}`}
                        onClick={() =>
                          save(
                            nukoBotToolsAfter(tools, {
                              add: { skills: [{ name: choice.name, from: choice.from }] },
                            }),
                          )
                        }
                      >
                        <span className="flex min-w-0 items-baseline gap-2">
                          <MenuItemLabel>{choice.name}</MenuItemLabel>
                          <MenuItemDetail>{sourceLabel(choice.from)}</MenuItemDetail>
                        </span>
                      </MenuItem>
                    ))}
                  </MenuGroup>
                ) : null}
                {shownServers.length > 0 ? (
                  <MenuGroup>
                    <MenuGroupLabel>
                      <T>MCP servers</T>
                    </MenuGroupLabel>
                    {shownServers.map((choice) => (
                      <MenuItem
                        key={`server:${choice.name}:${sourceLabel(choice.from)}`}
                        onClick={() =>
                          save(
                            nukoBotToolsAfter(tools, {
                              add: { mcpServers: [{ name: choice.name, from: choice.from }] },
                            }),
                          )
                        }
                      >
                        <span className="flex min-w-0 items-baseline gap-2">
                          <MenuItemLabel>{choice.name}</MenuItemLabel>
                          <MenuItemDetail>{sourceLabel(choice.from)}</MenuItemDetail>
                        </span>
                      </MenuItem>
                    ))}
                  </MenuGroup>
                ) : null}
                {shownSkills.length === 0 && shownServers.length === 0 && !offerSecret ? (
                  <MenuGroup>
                    <MenuItem disabled>
                      {inspection.data === null ? <T>Loading…</T> : <T>Nothing matches</T>}
                    </MenuItem>
                  </MenuGroup>
                ) : null}
                {hidden > 0 ? (
                  <MenuGroup>
                    <MenuItem disabled>
                      {gt("{count} more: type to narrow", { count: hidden })}
                    </MenuItem>
                  </MenuGroup>
                ) : null}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      }
    >
      {rows.length === 0 ? (
        <p className="px-2.5 text-xs text-muted-foreground">
          <T>
            Its own skills, MCP servers and secret names, on top of what every session on its
            machine gets. Each machine fills them in from its own setup.
          </T>
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          {missing > 0 ? (
            <p className="mx-2.5 rounded-md bg-destructive/8 px-2 py-1.5 text-xs text-destructive-foreground">
              {gt(
                "{count, plural, one {{count} name is} other {{count} names are}} missing on {machine}. The Bot works without them and says so when a task needs one.",
                {
                  count: missing,
                  machine,
                },
              )}
            </p>
          ) : null}
          <ul aria-label={gt("Skills & tools")} className="m-0 list-none p-0">
            {rows.map((row) => {
              const Icon = KIND_ICON[row.kind];
              const status = row.check?.status;
              const fix = fixOf(row.check);
              const remove = () =>
                save(
                  nukoBotToolsAfter(tools, {
                    remove:
                      row.kind === "secret"
                        ? { secrets: [row.name] }
                        : row.kind === "skill"
                          ? { skills: [{ name: row.name, from: row.from! }] }
                          : { mcpServers: [{ name: row.name, from: row.from! }] },
                  }),
                );
              return (
                <li
                  key={`${row.kind}:${row.name}:${sourceLabel(row.from)}`}
                  className={cn(
                    "flex items-start gap-1.5 rounded-lg py-1.5",
                    THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
                  )}
                >
                  <Icon className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, "mt-0.5")} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-xs font-medium text-foreground/80">
                        {row.name}
                      </span>
                      {status === "ready" ? (
                        <CircleCheckIcon
                          aria-label={stateLabel(row.check!)}
                          className="size-3 shrink-0 text-success"
                        />
                      ) : status === "missing" ? (
                        <span className="flex shrink-0 items-center gap-1 text-2xs text-destructive-foreground">
                          <TriangleAlertIcon aria-hidden className="size-3 text-destructive" />
                          {stateLabel(row.check!)}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {[
                        row.kind === "secret" && status === "missing"
                          ? null
                          : sourceLabel(row.from),
                        status === "missing"
                          ? row.check!.detail
                          : row.check && arrivalLabel(row.check),
                      ]
                        .filter((part) => part)
                        .join(" · ")}
                    </span>
                    {row.check === undefined || fix === null ? null : (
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
                        button={fix}
                        inspection={inspection.data}
                        activeProviderThreadId={bot.activeProviderThreadId}
                        checkedInstanceId={bot.modelSelection.instanceId}
                        onRemove={remove}
                        onChanged={() => inspection.refresh()}
                      />
                    )}
                  </div>
                  {canWrite && (fix === null || fix === "messageFirst") ? (
                    <SharedTooltipTrigger
                      render={
                        <ThreadDetailsControl
                          size="icon-xs"
                          variant="ghost"
                          part="icon"
                          aria-label={gt("Remove {name}", { name: row.name })}
                          onClick={remove}
                        >
                          <XIcon className="size-3.5" />
                        </ThreadDetailsControl>
                      }
                      label={<T>Remove from this Bot</T>}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="px-2.5 text-2xs text-muted-foreground">
            {inspection.error !== null
              ? gt("Couldn't check {machine}: {error}", { machine, error: inspection.error })
              : inspection.data === null
                ? gt("Checking {machine}…", { machine })
                : gt("Checked on {machine}.", { machine })}
          </p>
        </div>
      )}
    </ThreadDetailsSection>
  );
}
