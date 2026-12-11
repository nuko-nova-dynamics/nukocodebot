import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { NukoBotProject, nukoSameProject } from "./botProjects.ts";

/**
 * A Bot's own skills, MCP servers and secrets, stored as names only. The machine that runs the
 * Bot's session looks each name up when the session starts; values never ride on the Bot.
 */

export const NUKO_BOT_TOOL_SKILLS_MAX = 32;
export const NUKO_BOT_TOOL_SERVERS_MAX = 20;
export const NUKO_BOT_TOOL_SECRETS_MAX = 16;

/**
 * Where a name is looked up. `machine`: the skills and MCP servers any provider's own config or
 * skill folders hold on the machine, whichever provider runs the session. `nuko`: an MCP server in Nuko's MCP settings.
 * `project`: a project's `.claude/skills`, `.agents/skills`, `.mcp.json` or MCP settings.
 */
export const NukoBotToolSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("machine") }),
  Schema.Struct({ kind: Schema.Literal("nuko") }),
  Schema.Struct({ kind: Schema.Literal("project"), project: NukoBotProject }),
]);
export type NukoBotToolSource = typeof NukoBotToolSource.Type;

const ToolName = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const NukoBotToolRef = Schema.Struct({ name: ToolName, from: NukoBotToolSource });
export type NukoBotToolRef = typeof NukoBotToolRef.Type;

/** An environment variable name, as the MCP config files spell `${NAME}`. */
export const NukoBotSecretName = Schema.String.check(
  Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u, {
    message: "A secret name is an uppercase environment variable name, such as LINEAR_API_KEY.",
  }),
);

export const NukoBotTools = Schema.Struct({
  skills: Schema.optional(
    Schema.Array(NukoBotToolRef).check(Schema.isMaxLength(NUKO_BOT_TOOL_SKILLS_MAX)),
  ),
  mcpServers: Schema.optional(
    Schema.Array(NukoBotToolRef).check(Schema.isMaxLength(NUKO_BOT_TOOL_SERVERS_MAX)),
  ),
  secrets: Schema.optional(
    Schema.Array(NukoBotSecretName).check(Schema.isMaxLength(NUKO_BOT_TOOL_SECRETS_MAX)),
  ),
});
export type NukoBotTools = typeof NukoBotTools.Type;

const nukoSameToolSource = (left: NukoBotToolSource, right: NukoBotToolSource): boolean =>
  left.kind === right.kind &&
  (left.kind !== "project" ||
    (right.kind === "project" && nukoSameProject(left.project, right.project)));

export const nukoSameToolRef = (left: NukoBotToolRef, right: NukoBotToolRef): boolean =>
  left.name === right.name && nukoSameToolSource(left.from, right.from);

/** Whether a Bot names nothing, so its sessions start exactly as before this setting. */
export const nukoBotToolsEmpty = (tools: NukoBotTools | undefined): boolean =>
  (tools?.skills?.length ?? 0) === 0 &&
  (tools?.mcpServers?.length ?? 0) === 0 &&
  (tools?.secrets?.length ?? 0) === 0;

/** Names to remove from a Bot's set and names to add to it. */
export const NukoBotToolsChange = Schema.Struct({
  add: Schema.optional(NukoBotTools),
  remove: Schema.optional(NukoBotTools),
  /**
   * Only the server sets it: the change left out skills this home project gives, so it is refused
   * unless the Bot's home project is still this one (null: none).
   */
  whenHome: Schema.optional(Schema.NullOr(NukoBotProject)),
  /**
   * Only the server sets it: managers that requested queued edits in this save, revalidated under
   * the chain lock so a former manager's queued edit cannot land after the Bot is moved.
   */
  requestedBy: Schema.optional(Schema.Array(ThreadId)),
});
export type NukoBotToolsChange = typeof NukoBotToolsChange.Type;

/** The set after removing `remove` and adding `add`; a name already there is not added twice. */
export function nukoBotToolsAfter(
  tools: NukoBotTools | undefined,
  change: NukoBotToolsChange,
): NukoBotTools {
  const refs = (
    current: ReadonlyArray<NukoBotToolRef> | undefined,
    add: ReadonlyArray<NukoBotToolRef> | undefined,
    remove: ReadonlyArray<NukoBotToolRef> | undefined,
  ) => {
    const kept = (current ?? []).filter(
      (ref) => !(remove ?? []).some((gone) => nukoSameToolRef(ref, gone)),
    );
    for (const ref of add ?? []) {
      if (!kept.some((listed) => nukoSameToolRef(listed, ref))) kept.push(ref);
    }
    return kept;
  };
  const skills = refs(tools?.skills, change.add?.skills, change.remove?.skills);
  const mcpServers = refs(tools?.mcpServers, change.add?.mcpServers, change.remove?.mcpServers);
  const secrets = [
    ...new Set([
      ...(tools?.secrets ?? []).filter((name) => !(change.remove?.secrets ?? []).includes(name)),
      ...(change.add?.secrets ?? []),
    ]),
  ];
  return {
    ...(skills.length === 0 ? {} : { skills }),
    ...(mcpServers.length === 0 ? {} : { mcpServers }),
    ...(secrets.length === 0 ? {} : { secrets }),
  };
}

/** Why a set breaks its limits, or null when it fits. */
export function nukoBotToolsRefusal(tools: NukoBotTools): string | null {
  if ((tools.skills?.length ?? 0) > NUKO_BOT_TOOL_SKILLS_MAX)
    return `A Bot names at most ${NUKO_BOT_TOOL_SKILLS_MAX} skills.`;
  if ((tools.mcpServers?.length ?? 0) > NUKO_BOT_TOOL_SERVERS_MAX)
    return `A Bot names at most ${NUKO_BOT_TOOL_SERVERS_MAX} MCP servers.`;
  if ((tools.secrets?.length ?? 0) > NUKO_BOT_TOOL_SECRETS_MAX)
    return `A Bot names at most ${NUKO_BOT_TOOL_SECRETS_MAX} secrets.`;
  return null;
}

export const NukoBotToolKind = Schema.Literals(["skill", "mcpServer", "secret"]);
export type NukoBotToolKind = typeof NukoBotToolKind.Type;

/**
 * The finer status behind `ready` and `missing`. `failing` and `needsSignIn` can also come from
 * the provider's own report after a session starts.
 */
export const NukoBotToolState = Schema.Literals([
  "ready",
  "needsSignIn",
  "needsSecret",
  "notSetUp",
  "programMissing",
  "failing",
  "notFound",
  "cantRun",
]);
export type NukoBotToolState = typeof NukoBotToolState.Type;

/** `provider`: the provider loads it itself. `session`: Nuko adds it. `carried`: through Nuko. */
export const NukoBotToolArrival = Schema.Literals(["provider", "session", "carried"]);
export type NukoBotToolArrival = typeof NukoBotToolArrival.Type;

export const NukoBotToolFix = Schema.Literals([
  "signIn",
  "addSecret",
  "setUp",
  "askBot",
  "tryAgain",
  "remove",
]);
export type NukoBotToolFix = typeof NukoBotToolFix.Type;

/**
 * One named item as a machine sees it. `status` stays two-valued for older clients and peers;
 * `state`, `arrives` and `fix` are absent from older servers.
 */
export const NukoBotToolCheck = Schema.Struct({
  kind: NukoBotToolKind,
  name: Schema.String,
  from: Schema.optional(NukoBotToolSource),
  status: Schema.Literals(["ready", "missing"]),
  detail: Schema.String,
  state: Schema.optional(NukoBotToolState),
  arrives: Schema.optional(NukoBotToolArrival),
  fix: Schema.optional(NukoBotToolFix),
  /** An MCP server's: the Bot secret it needs that Add can save here. */
  secret: Schema.optional(NukoBotSecretName),
  /**
   * A skill the Bot has because it is in its home project, not a name it picked. It follows the
   * project, so it has no fix and is not removed from the Bot. Absent from older servers.
   */
  homeProject: Schema.optional(Schema.Literal(true)),
});
export type NukoBotToolCheck = typeof NukoBotToolCheck.Type;

/** What a client shows for a check: the finer status, or the two-valued one from an older server. */
export const nukoBotToolCheckState = (check: NukoBotToolCheck): NukoBotToolState | "missing" =>
  check.state ?? check.status;

/** Set on a Bot's config by the server only: how many of its names need the user, and since when. */
export const NukoBotToolsNeedYou = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  since: IsoDateTime,
  /** Changes whenever a status that needs the user changes, even at the same count. */
  revision: Schema.optional(Schema.String),
});
export type NukoBotToolsNeedYou = typeof NukoBotToolsNeedYou.Type;

/** A skill or MCP server a Bot can pick on this machine. */
export const NukoBotToolChoice = Schema.Struct({
  name: Schema.String,
  from: NukoBotToolSource,
  description: Schema.optional(Schema.String),
});
export type NukoBotToolChoice = typeof NukoBotToolChoice.Type;

/**
 * `providerInstanceId`: check the Bot's saved names on that provider instance instead of its own,
 * as its next session there would get them, without changing anything (the preview before a
 * switch). An older server drops the field and checks the Bot's own provider.
 */
export const NukoBotToolsInspectInput = Schema.Struct({
  threadId: ThreadId,
  providerInstanceId: Schema.optional(ProviderInstanceId),
});
export type NukoBotToolsInspectInput = typeof NukoBotToolsInspectInput.Type;

/**
 * `botTools` on `t3_thread_launch` and `delegate_task`: which of the Bot's own names a worker may
 * get. `skill:`, `mcp:` or `secret:` before a name picks one kind when it is more than one.
 */
export const NukoBotWorkerToolNames = Schema.Array(ToolName)
  .check(
    Schema.isMaxLength(
      NUKO_BOT_TOOL_SKILLS_MAX + NUKO_BOT_TOOL_SERVERS_MAX + NUKO_BOT_TOOL_SECRETS_MAX,
    ),
  )
  .annotate({
    description:
      "Bots only: names from your own skills, MCP servers and secrets this task needs. The worker gets exactly these, none otherwise.",
  });

const NUKO_BOT_WORKER_TOOLS_ASK_MAX = 500;

/** `workerThreadIds`: the Bot's workers a client shows, so it asks again when the set changes. */
export const NukoBotWorkerToolsInput = Schema.Struct({
  threadId: ThreadId,
  workerThreadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(NUKO_BOT_WORKER_TOOLS_ASK_MAX)),
});

/** Rows split into runs short enough for one `workerTools` ask each. */
export const nukoWorkerToolsBatches = <T>(
  rows: ReadonlyArray<T>,
): ReadonlyArray<ReadonlyArray<T>> =>
  Array.from({ length: Math.ceil(rows.length / NUKO_BOT_WORKER_TOOLS_ASK_MAX) }, (_, index) =>
    rows.slice(index * NUKO_BOT_WORKER_TOOLS_ASK_MAX, (index + 1) * NUKO_BOT_WORKER_TOOLS_ASK_MAX),
  );
export type NukoBotWorkerToolsInput = typeof NukoBotWorkerToolsInput.Type;

/** What each worker was handed. Workers handed nothing are left out. */
export const NukoBotWorkerTools = Schema.Struct({
  workers: Schema.Array(Schema.Struct({ threadId: ThreadId, names: Schema.Array(Schema.String) })),
});
export type NukoBotWorkerTools = typeof NukoBotWorkerTools.Type;

/**
 * A value for one of the Bot's secret names, saved to its machine's vault. Redacted, so logs and
 * traces print a placeholder; the server checks the value with its own words, since a schema
 * failure can quote what it got.
 */
export const NukoBotSecretAddInput = Schema.Struct({
  threadId: ThreadId,
  name: NukoBotSecretName,
  value: Schema.RedactedFromValue(Schema.String),
});
export type NukoBotSecretAddInput = typeof NukoBotSecretAddInput.Type;

/** Start one of the Bot's tools again: a left-out server, or a lookup that failed. */
export const NukoBotToolTryAgainInput = Schema.Struct({ threadId: ThreadId, name: ToolName });
export type NukoBotToolTryAgainInput = typeof NukoBotToolTryAgainInput.Type;

/**
 * The peer call: a Bot's home asks its standby how the Bot's names look there. It names the Bot
 * and its current enrollment only; the standby checks the names in the copy of that enrollment it
 * accepted from that home, never names sent here.
 */
export const NukoBotToolsPeerRequest = Schema.Struct({
  home: EnvironmentId,
  bot: ThreadId,
  enrollmentId: Schema.String,
});
export type NukoBotToolsPeerRequest = typeof NukoBotToolsPeerRequest.Type;

/** A linked machine's answer: each name's status and detail, and the provider it checked with. */
export const NukoBotToolsPeerReply = Schema.Struct({
  checkedAt: IsoDateTime,
  driver: Schema.NullOr(Schema.String),
  checks: Schema.Array(NukoBotToolCheck),
});
export type NukoBotToolsPeerReply = typeof NukoBotToolsPeerReply.Type;

/** A machine other than its home where a Bot's tools are needed. This version knows its standby. */
export const NukoBotToolsMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  role: Schema.Literals(["standby"]),
});
export type NukoBotToolsMachine = typeof NukoBotToolsMachine.Type;

export const NukoBotToolsMachinesInput = Schema.Struct({ threadId: ThreadId });
export type NukoBotToolsMachinesInput = typeof NukoBotToolsMachinesInput.Type;

export const NukoBotToolsMachines = Schema.Struct({ machines: Schema.Array(NukoBotToolsMachine) });
export type NukoBotToolsMachines = typeof NukoBotToolsMachines.Type;

export const NukoBotToolsMachineInput = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
});
export type NukoBotToolsMachineInput = typeof NukoBotToolsMachineInput.Type;

/**
 * The Bot's names as another machine sees them. Not `reachable`: the last answer the home server
 * kept since it started, `checkedAt` saying when, or no checks and a null `checkedAt` when none.
 * `awaitingApproval`: the machine answered, but its owner has not approved the Bot's copy there.
 * `linksOff`: a managed policy turns links off on the home, so it did not ask; `reason` says why.
 */
export const NukoBotToolsMachineInspection = Schema.Struct({
  environmentId: EnvironmentId,
  reachable: Schema.Boolean,
  awaitingApproval: Schema.Boolean,
  linksOff: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(IsoDateTime),
  driver: Schema.NullOr(Schema.String),
  checks: Schema.Array(NukoBotToolCheck),
});
export type NukoBotToolsMachineInspection = typeof NukoBotToolsMachineInspection.Type;

export const NukoBotToolsInspection = Schema.Struct({
  environmentId: EnvironmentId,
  checkedAt: IsoDateTime,
  /** The provider the Bot's sessions run on, such as `claudeAgent` or `codex`. */
  driver: Schema.NullOr(Schema.String),
  /** The provider instance the checks were made for; absent from older servers. */
  providerInstanceId: Schema.optional(ProviderInstanceId),
  checks: Schema.Array(NukoBotToolCheck),
  /** Null when every named item is ready: what is missing and why, in one message. */
  refusal: Schema.NullOr(Schema.String),
  choices: Schema.Struct({
    skills: Schema.Array(NukoBotToolChoice),
    mcpServers: Schema.Array(NukoBotToolChoice),
  }),
  /**
   * The home project's MCP servers the Bot has not picked: offered, never added by themselves.
   * Absent from older servers.
   */
  offered: Schema.optional(Schema.Array(NukoBotToolChoice)),
});
export type NukoBotToolsInspection = typeof NukoBotToolsInspection.Type;

/** A project on the asked machine, before a Bot with it as home exists (the New Bot sheet). */
export const NukoBotProjectToolsInput = Schema.Struct({ projectId: ProjectId });
export type NukoBotProjectToolsInput = typeof NukoBotProjectToolsInput.Type;

/**
 * What a Bot with this home project gets and is offered: its skills come along by themselves,
 * its MCP servers only when the user adds them.
 */
export const NukoBotProjectTools = Schema.Struct({
  skills: Schema.Array(Schema.String),
  mcpServers: Schema.Array(NukoBotToolChoice),
});
export type NukoBotProjectTools = typeof NukoBotProjectTools.Type;
