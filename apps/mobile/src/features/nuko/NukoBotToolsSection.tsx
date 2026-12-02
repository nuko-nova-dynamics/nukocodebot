import { useAtomValue } from "@effect/atom-react";
import { nukoBotToolsInspectionKey } from "@t3tools/client-runtime/nuko/bot-chain";
import {
  type NukoBotToolCheck,
  nukoBotToolCheckState,
  type NukoBotToolSource,
  nukoIsBot,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { View } from "react-native";

import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadShells } from "../../state/threads";
import { botChatEnvironment } from "./botChat/botChatState";

const sameSource = (left: NukoBotToolSource | undefined, right: NukoBotToolSource | undefined) =>
  left?.kind === right?.kind &&
  (left?.kind !== "project" ||
    (right?.kind === "project" &&
      left.project.environmentId === right.project.environmentId &&
      left.project.projectId === right.project.projectId));

/**
 * A Bot's own skills, MCP servers and secret names, read-only on the phone: each with whether its
 * machine has it. Picking them happens on desktop.
 */
export function NukoBotToolsSection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const projects = useProjects();
  const bot = shells.find(
    (shell) =>
      shell.environmentId === props.threadRef.environmentId &&
      shell.id === props.threadRef.threadId,
  );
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
            : gt("Checked on the Bot's machine. Change them on desktop.")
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
        </View>
      ))}
    </ListSection>
  );
}
