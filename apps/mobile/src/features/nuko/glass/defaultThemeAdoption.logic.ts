import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_IDS,
  type MobileThemeId,
} from "../../../lib/mobileTheme";

export interface MachineDefaultTheme {
  readonly environmentId: string;
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
}

export interface DefaultThemeAdoption {
  /** The theme to apply to both appearances, or null to only record what was seen. */
  readonly themeId: MobileThemeId | null;
  /** Each machine's generation, recorded so it applies once. */
  readonly applied: Readonly<Record<string, string>>;
}

/** Includes the set time so setting the same theme again applies again, as on web. */
const generationOf = (theme: MachineDefaultTheme) =>
  `${theme.defaultTheme}@${theme.defaultThemeSetAt}`;

function mobileThemeOf(defaultTheme: string): MobileThemeId | null {
  if (defaultTheme === "") return DEFAULT_MOBILE_THEME_ID;
  return (MOBILE_THEME_IDS as ReadonlyArray<string>).includes(defaultTheme)
    ? (defaultTheme as MobileThemeId)
    : null;
}

/**
 * The theme `t3 theme set` chose on the user's machines (Glass by name, `nuko_glass`), applied once
 * per set as web does; the newest set wins. A machine never recorded applies only a chosen theme,
 * so its stock default does not reset the phone's own pick.
 */
export function defaultThemeToAdopt(
  machines: ReadonlyArray<MachineDefaultTheme>,
  applied: Readonly<Record<string, string>> | undefined,
): DefaultThemeAdoption | null {
  const pending = machines.filter(
    (machine) =>
      machine.defaultThemeSetAt !== "" &&
      mobileThemeOf(machine.defaultTheme) !== null &&
      applied?.[machine.environmentId] !== generationOf(machine),
  );
  if (pending.length === 0) return null;
  // ISO timestamps from the servers compare as strings. A set older than one already seen, from a
  // machine that connected later, never replaces it.
  const seenThrough = Object.values(applied ?? {}).reduce((latest, generation) => {
    const setAt = generation.slice(generation.lastIndexOf("@") + 1);
    return setAt > latest ? setAt : latest;
  }, "");
  const next = { ...applied };
  for (const machine of pending) next[machine.environmentId] = generationOf(machine);
  const newest = pending
    .filter((machine) => machine.defaultThemeSetAt > seenThrough)
    .reduce<MachineDefaultTheme | undefined>(
      (latest, machine) =>
        latest === undefined || machine.defaultThemeSetAt > latest.defaultThemeSetAt
          ? machine
          : latest,
      undefined,
    );
  // A machine's stock default, the first time the phone sees that machine, is recorded only.
  const firstSightStock =
    newest !== undefined &&
    newest.defaultTheme === "" &&
    applied?.[newest.environmentId] === undefined;
  return {
    themeId: newest === undefined || firstSightStock ? null : mobileThemeOf(newest.defaultTheme),
    applied: next,
  };
}
