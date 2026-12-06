// The theme derivation is shared with apps/mobile-nitro.
import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_OPTIONS as SHARED_MOBILE_THEME_OPTIONS,
} from "@t3tools/shared/mobileTheme";

export * from "@t3tools/shared/mobileTheme";

// nuko: the default theme is labeled Nuko. A local export takes precedence over `export *`.
export const MOBILE_THEME_OPTIONS: typeof SHARED_MOBILE_THEME_OPTIONS =
  SHARED_MOBILE_THEME_OPTIONS.map((option) =>
    option.id === DEFAULT_MOBILE_THEME_ID ? { ...option, label: "Nuko" } : option,
  );
