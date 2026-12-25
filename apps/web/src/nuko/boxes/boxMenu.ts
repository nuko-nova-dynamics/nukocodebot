import {
  boxSwitchState,
  createBoxSwitchEnvironmentAtoms,
} from "@t3tools/client-runtime/nuko/box-switches";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { NukoBoxSwitch, NukoBoxSwitchScope } from "@t3tools/contracts/nuko/boxes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { readEnvironmentScope } from "~/state/session";
import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const boxSwitchEnvironment = createBoxSwitchEnvironmentAtoms(connectionAtomRuntime);

export type NukoBoxMenuId = "nuko-box:menu" | "nuko-box:on" | "nuko-box:off";

export function isNukoBoxMenuId(id: string): id is NukoBoxMenuId {
  return id.startsWith("nuko-box:");
}

interface BoxTarget {
  readonly environmentId: EnvironmentId;
  readonly scope: NukoBoxSwitchScope;
  readonly id: string;
}

// One subscription per machine keeps its switch list loaded between menus (an unwatched query
// is dropped, so a menu would never see the answer to its own read).
const watched = new Set<EnvironmentId>();

/** The machine's switches as last read, or undefined before its first answer. */
function knownSwitches(environmentId: EnvironmentId): ReadonlyArray<NukoBoxSwitch> | undefined {
  const atom = boxSwitchEnvironment.list({ environmentId, input: {} });
  if (!watched.has(environmentId)) {
    watched.add(environmentId);
    appAtomRegistry.subscribe(atom, () => {});
  }
  const result = appAtomRegistry.get(atom);
  return AsyncResult.isSuccess(result) ? result.value.switches : undefined;
}

/**
 * The Instabox submenu: keep using instaboxes for new threads and subagents from this thread (or
 * in this project), or stop. A check marks the current choice once the machine has answered.
 */
export function nukoBoxMenuItems<T extends string>(
  target: BoxTarget,
  items: ReadonlyArray<ContextMenuItem<T>>,
  canOperate: boolean,
  m: MessageResolver,
): ReadonlyArray<ContextMenuItem<T | NukoBoxMenuId>> {
  if (!canOperate) return items;
  const state = boxSwitchState(knownSwitches(target.environmentId), target.scope, target.id);
  return [
    ...items,
    {
      id: "nuko-box:menu" as const,
      label: m(msg("Instabox")),
      icon: "cloud",
      separatorBefore: true,
      children: [
        {
          id: "nuko-box:on" as const,
          label:
            target.scope === "thread"
              ? m(msg("Keep using instaboxes for its new work"))
              : m(msg("Keep using instaboxes in this project")),
          checked: state === "on",
        },
        {
          id: "nuko-box:off" as const,
          label: m(msg("Stop using instaboxes")),
          checked: state === "off",
        },
      ],
    },
  ];
}

/** A project's menu items for the switch, when this session may change it. */
export function nukoProjectBoxMenuItems(
  project: {
    readonly environmentId: EnvironmentId;
    readonly id: string;
  },
  m: MessageResolver,
): ReadonlyArray<ContextMenuItem<NukoBoxMenuId>> {
  return nukoBoxMenuItems(
    { environmentId: project.environmentId, scope: "project", id: project.id },
    [],
    readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope),
    m,
  );
}

/**
 * Saves a project menu's switch choice on every project the sidebar entry groups (one per machine),
 * so a thread started in any of them follows it; false when the click was something else.
 */
export function nukoProjectBoxMenuAction(
  project: {
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly memberProjectRefs?: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: string;
    }>;
  },
  clicked: string | null,
): boolean {
  if (clicked === null || !isNukoBoxMenuId(clicked)) return false;
  const members =
    project.memberProjectRefs === undefined || project.memberProjectRefs.length === 0
      ? [{ environmentId: project.environmentId, projectId: project.id }]
      : project.memberProjectRefs;
  for (const member of members)
    void nukoBoxMenuAction(
      { environmentId: member.environmentId, scope: "project", id: member.projectId },
      clicked,
    );
  return true;
}

/** Saves the switch the user picked. */
export async function nukoBoxMenuAction(target: BoxTarget, id: NukoBoxMenuId): Promise<void> {
  if (id === "nuko-box:menu") return;
  await runAtomCommand(
    appAtomRegistry,
    boxSwitchEnvironment.set,
    {
      environmentId: target.environmentId,
      input: { scope: target.scope, id: target.id, on: id === "nuko-box:on" },
    },
    { label: "instabox switch" },
  );
}
