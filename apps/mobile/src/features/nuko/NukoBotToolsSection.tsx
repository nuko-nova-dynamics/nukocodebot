import { useAtomValue } from "@effect/atom-react";
import {
  type NukoBotToolCheck,
  type NukoBotToolSource,
  nukoIsBot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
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
            description={
              row.check?.status === "missing"
                ? row.kind === "secret"
                  ? `${kindLabel(row.kind)} · ${row.check.detail}`
                  : `${kindLabel(row.kind)} · ${sourceLabel(row.from)} · ${row.check.detail}`
                : `${kindLabel(row.kind)} · ${sourceLabel(row.from)}`
            }
          />
        </View>
      ))}
    </ListSection>
  );
}
