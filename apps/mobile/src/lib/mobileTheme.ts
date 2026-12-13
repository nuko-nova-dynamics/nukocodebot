// The theme derivation is shared with apps/mobile-nitro.
import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_OPTIONS as SHARED_MOBILE_THEME_OPTIONS,
} from "@t3tools/shared/mobileTheme";
import { NUKO_GLASS_THEME_ID } from "@t3tools/shared/themePalettes";

export * from "@t3tools/shared/mobileTheme";

// nuko: the default theme is labeled Nuko, and Glass follows it, as on web and desktop. A local
// export takes precedence over `export *`.
const [, ...builtInOptions] = SHARED_MOBILE_THEME_OPTIONS;
export const MOBILE_THEME_OPTIONS: typeof SHARED_MOBILE_THEME_OPTIONS = [
  { id: DEFAULT_MOBILE_THEME_ID, label: "Nuko" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- theme name, untranslated like the built-ins
  { id: NUKO_GLASS_THEME_ID, label: "Glass" },
  ...builtInOptions,
];
