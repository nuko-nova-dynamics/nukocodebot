import type { MenuAction } from "@react-native-menu/menu";
import type { NukoBoxBadgeState, NukoBoxSummary } from "@t3tools/contracts/nuko/boxes";
import { nukoBoxMemoryGib, nukoBoxUsd } from "@t3tools/shared/nuko/boxBadge";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";

/** The first owner's answer that names a box; null while none has, or when none owns it. */
export function firstBoxSummary(
  answers: ReadonlyArray<AsyncResult.AsyncResult<NukoBoxSummary | null, unknown>>,
): NukoBoxSummary | null {
  for (const answer of answers) {
    const summary = AsyncResult.getOrElse(answer, () => null);
    if (summary !== null) return summary;
  }
  return null;
}

/** A thread's instabox switch as its machine last answered, or null before it has. */
export type NukoBoxSwitchState = "on" | "off" | "unset";

/**
 * The Instabox submenu at the end of a thread's menu, as on web: keep using instaboxes for the
 * thread's new work, or stop. A check marks the current choice once the machine has answered.
 */
export function buildNukoBoxMenuItems(
  input: { readonly canSwitch: boolean; readonly state: NukoBoxSwitchState | null },
  resolve: MessageResolver = mSource,
): MenuAction[] {
  if (!input.canSwitch) return [];
  return [
    {
      id: "nuko-box:menu",
      title: resolve(msg("Instabox")),
      image: "cloud",
      subactions: [
        {
          id: "nuko-box:on",
          title: resolve(msg("Keep using instaboxes for its new work")),
          state: input.state === "on" ? "on" : "off",
        },
        {
          id: "nuko-box:off",
          title: resolve(msg("Stop using instaboxes")),
          state: input.state === "off" ? "on" : "off",
        },
      ],
    },
  ];
}

/** The switch a menu press asks for: true for on, false for off, null for another item. */
export function nukoBoxMenuSelection(event: string): boolean | null {
  if (event === "nuko-box:on") return true;
  if (event === "nuko-box:off") return false;
  return null;
}

export function nukoBoxStateLabel(state: NukoBoxBadgeState, resolve: MessageResolver): string {
  switch (state) {
    case "starting":
      return resolve(msg({ context: "instabox box state" })`starting`);
    case "running":
      return resolve(msg({ context: "instabox box state" })`running`);
    case "asleep":
      return resolve(msg({ context: "instabox box state" })`asleep`);
    case "deleting":
      return resolve(msg({ context: "instabox box state" })`deleting`);
    case "deleted":
      return resolve(msg({ context: "instabox box state" })`deleted`);
  }
}

/** The badge's line and its details, in web's wording. */
export function nukoBoxBadgeText(
  summary: NukoBoxSummary,
  resolve: MessageResolver = mSource,
): { readonly line: string; readonly details: string } {
  const state = nukoBoxStateLabel(summary.state, resolve);
  const cost = nukoBoxUsd(summary.costUsd);
  return {
    line: resolve(
      msg`${{ box: summary.box }} · ${{ vcpus: summary.vcpus }} vCPU · ${{ state }} · ${{ cost }}`,
    ),
    details: resolve(
      msg`Runs on instabox box ${{ box: summary.box }} (${{ vcpus: summary.vcpus }} vCPU, ${{ memory: nukoBoxMemoryGib(summary.memMib) }} GiB), ${{ state }}. Cost so far ${{ cost }}; now ${{ hourly: nukoBoxUsd(summary.hourlyUsd) }} an hour.`,
    ),
  };
}
