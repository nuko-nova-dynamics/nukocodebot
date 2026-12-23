import { moneyNamesIn } from "./moneyNames.ts";

const HOLDS_SECRETS =
  /(?:secret|credential|passw(?:or)?d|keychain|private[-_]?key|api[-_]?key|token)/iu;
const DECIDES_WHAT_BOTS_MAY_DO = /(^|\/)apps\/server\/src\//iu;
const APP_SETTINGS =
  /(^|\/)(?:app\.config\.(?:ts|js|mjs|cjs|json)|app\.json|eas\.json|info\.plist|androidmanifest\.xml|build\.gradle(?:\.kts)?)$/iu;

export const jobCovers = (path: string, areas: ReadonlyArray<string>): boolean => {
  if (areas.length !== 1 || moneyNamesIn(path) > 0) return false;
  if (areas[0] === "auth") return !HOLDS_SECRETS.test(path) && !DECIDES_WHAT_BOTS_MAY_DO.test(path);
  return areas[0] === "production config" && APP_SETTINGS.test(path);
};
