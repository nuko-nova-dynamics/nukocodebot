import {
  type NukoBotToolCheck,
  nukoBotToolCheckState,
  type NukoBotToolChoice,
  type NukoBotTools,
  type NukoBotToolsChange,
  type NukoBotToolSource,
  nukoBotToolsAfter,
  nukoBotToolsEmpty,
  nukoBotToolsRefusal,
} from "@t3tools/contracts";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { type NukoBotToolFixButton, nukoBotToolFixButton } from "./botChain.ts";

/** What a Bot's Skills & tools list shows on web and iPhone alike. */

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;

const sameSource = (left: NukoBotToolSource | undefined, right: NukoBotToolSource | undefined) =>
  left?.kind === right?.kind &&
  (left?.kind !== "project" ||
    (right?.kind === "project" &&
      left.project.environmentId === right.project.environmentId &&
      left.project.projectId === right.project.projectId));

export type NukoBotToolRow =
  | {
      readonly kind: "skill" | "mcpServer";
      readonly name: string;
      readonly from: NukoBotToolSource;
      readonly check: NukoBotToolCheck | undefined;
    }
  | {
      readonly kind: "secret";
      readonly name: string;
      readonly from: undefined;
      readonly check: NukoBotToolCheck | undefined;
    };

/** The Bot's names in its own order (skills, servers, secrets), each with its machine's check. */
export function nukoBotToolRows(
  tools: NukoBotTools,
  checks: ReadonlyArray<NukoBotToolCheck> | null | undefined,
): ReadonlyArray<NukoBotToolRow> {
  const find = (kind: NukoBotToolCheck["kind"], name: string, from?: NukoBotToolSource) =>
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

/**
 * The rows of a machine's own answer, in its order: what it checked, even after home renamed or
 * replaced a name it has not seen yet.
 */
export function nukoBotToolRowsOf(
  checks: ReadonlyArray<NukoBotToolCheck>,
): ReadonlyArray<NukoBotToolRow> {
  return checks.flatMap((check): ReadonlyArray<NukoBotToolRow> => {
    if (check.kind === "secret")
      return [{ kind: "secret", name: check.name, from: undefined, check }];
    return check.from === undefined
      ? []
      : [{ kind: check.kind, name: check.name, from: check.from, check }];
  });
}

/**
 * The skills the Bot has from its home project without picking them, shown as their own group.
 * They follow the project, so none is removed from the Bot.
 */
export function nukoBotToolHomeRows(
  checks: ReadonlyArray<NukoBotToolCheck> | null | undefined,
): ReadonlyArray<NukoBotToolRow> {
  return (checks ?? []).flatMap((check) =>
    check.homeProject === true && check.kind === "skill" && check.from !== undefined
      ? [{ kind: "skill" as const, name: check.name, from: check.from, check }]
      : [],
  );
}

/**
 * Whether the section shows only its intro: on the Bot's home, with no rows, no home skills, and
 * no home servers offered to someone who can add them. A standby that checked none keeps its chips.
 */
export function nukoBotToolsShowsIntro(input: {
  readonly onStandby: boolean;
  readonly rows: ReadonlyArray<unknown>;
  readonly homeRows: ReadonlyArray<unknown>;
  readonly offered: ReadonlyArray<unknown>;
  readonly canWrite: boolean;
}): boolean {
  return (
    !input.onStandby &&
    input.rows.length === 0 &&
    input.homeRows.length === 0 &&
    (!input.canWrite || input.offered.length === 0)
  );
}

/**
 * The standby whose tools the section shows, or null for the Bot's home. A Bot with neither names
 * nor a home project shows no machine chips, as when another device removes its last name, so it
 * is back on the home, where names are added.
 */
export function nukoBotToolsShownStandby<T extends { readonly environmentId: string }>(
  botConfig:
    | { readonly tools?: NukoBotTools | null | undefined; readonly homeProject?: unknown }
    | null
    | undefined,
  machines: ReadonlyArray<T>,
  chosen: string | null,
): T | null {
  if (nukoBotToolsEmpty(botConfig?.tools ?? undefined) && botConfig?.homeProject === undefined)
    return null;
  return machines.find((entry) => entry.environmentId === chosen) ?? null;
}

/**
 * The names a new Bot starts with from the New Bot sheet: the home project's servers the user
 * added from its offer, and nothing else. Undefined when none was added.
 */
export function nukoNewBotOfferedTools(
  offered: ReadonlyArray<NukoBotToolChoice>,
  added: ReadonlyArray<string>,
): NukoBotTools | undefined {
  const mcpServers = offered
    .filter((choice) => added.includes(choice.name))
    .map((choice) => ({ name: choice.name, from: choice.from }));
  return mcpServers.length === 0 ? undefined : { mcpServers };
}

/**
 * What a row shows: at most one fix button this user may press, and a small remove control on
 * every row they can edit, since removing is editing, not fixing. A row whose fix is Remove gets
 * no second one.
 */
export function nukoBotToolRowActions(
  row: NukoBotToolRow,
  options: {
    readonly activeProviderThreadId: string | null;
    readonly allowed: Readonly<Record<NukoBotToolFixButton, boolean>>;
    readonly canEdit: boolean;
  },
): { readonly fix: NukoBotToolFixButton | null; readonly remove: boolean } {
  const button =
    row.check === undefined
      ? null
      : nukoBotToolFixButton(row.check, options.activeProviderThreadId);
  const fix = button !== null && options.allowed[button] ? button : null;
  return { fix, remove: options.canEdit && fix !== "remove" };
}

/** The change that takes one row off the Bot. */
export const nukoBotToolRowRemoval = (row: NukoBotToolRow): NukoBotToolsChange => ({
  remove:
    row.kind === "secret"
      ? { secrets: [row.name] }
      : row.kind === "skill"
        ? { skills: [{ name: row.name, from: row.from }] }
        : { mcpServers: [{ name: row.name, from: row.from }] },
});

/** The change that adds a skill or server choice, or a secret by name. */
export const nukoBotToolAddition = (
  pick:
    | { readonly kind: "skill" | "mcpServer"; readonly choice: NukoBotToolChoice }
    | { readonly kind: "secret"; readonly name: string },
): NukoBotToolsChange => ({
  add:
    pick.kind === "secret"
      ? { secrets: [pick.name] }
      : pick.kind === "skill"
        ? { skills: [{ name: pick.choice.name, from: pick.choice.from }] }
        : { mcpServers: [{ name: pick.choice.name, from: pick.choice.from }] },
});

/**
 * The `nukoBotChain` a Skills & tools edit saves: the names it adds or removes, which the server
 * applies to the set saved by then, so a save from another device or a Bot is kept. The new set
 * and the set the edit started from are for an older server, which refuses it if that set changed.
 * A set over a limit is left out: it would fail the command's schema, while the names may fit.
 */
export function nukoBotToolsEdit(current: NukoBotTools | undefined, change: NukoBotToolsChange) {
  const next = nukoBotToolsAfter(current, change);
  if (nukoBotToolsRefusal(next) !== null) return { toolsChange: change };
  return {
    toolsChange: change,
    tools: nukoBotToolsEmpty(next) ? null : next,
    toolsBase: current ?? null,
  };
}

/** The choices of one kind the Bot has not picked yet, in the inspection's order. */
export function nukoBotToolPickable(
  tools: NukoBotTools,
  kind: "skill" | "mcpServer",
  choices: ReadonlyArray<NukoBotToolChoice>,
): ReadonlyArray<NukoBotToolChoice> {
  const picked = (kind === "skill" ? tools.skills : tools.mcpServers) ?? [];
  return choices.filter(
    (choice) =>
      !picked.some((ref) => ref.name === choice.name && sameSource(ref.from, choice.from)),
  );
}

/** A typed search as a secret name the Bot does not have yet, or null. */
export function nukoBotToolSecretCandidate(query: string, tools: NukoBotTools): string | null {
  const name = query.trim().toUpperCase();
  return SECRET_NAME.test(name) && !(tools.secrets ?? []).includes(name) ? name : null;
}

/**
 * The line a Bot's model picker shows before a switch to another provider: whether every tool is
 * ready there, and if not, how many work and the first that needs the user. Null for a Bot with
 * no tools.
 */
export function nukoBotToolsSwitchLine(
  checks: ReadonlyArray<NukoBotToolCheck>,
  provider: string,
  resolve: M = mFallback,
): { readonly allReady: boolean; readonly text: string } | null {
  if (checks.length === 0) return null;
  const blocked = checks.filter((check) => check.status !== "ready");
  const first = blocked[0];
  if (first === undefined)
    return {
      allReady: true,
      text: resolve(
        msg`${plural({ count: checks.length }, { "=1": part`Its one tool works on ${{ provider }}`, other: part`All ${{ count: checks.length }} tools work on ${{ provider }}` })}`,
      ),
    };
  const ready = checks.length - blocked.length;
  const name = first.name;
  const more = blocked.length - 1;
  const text = (() => {
    switch (nukoBotToolCheckState(first)) {
      case "needsSignIn":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} needs a sign-in on ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      case "needsSecret":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} needs a secret on ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      case "notSetUp":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} is not set up for ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      case "programMissing":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} needs a program installed for ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      case "failing":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} is failing on ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      case "notFound":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} is not found for ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      case "cantRun":
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} can't run on ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
      default:
        return msg`${plural({ ready }, { one: part`${{ ready }} works`, other: part`${{ ready }} work` })}, ${{ name }} is missing on ${{ provider }}${plural({ more }, { "=0": part``, other: part`, and ${{ more }} more` })}`;
    }
  })();
  return { allReady: false, text: resolve(text) };
}
