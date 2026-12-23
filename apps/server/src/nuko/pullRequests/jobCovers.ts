import { moneyNamesIn } from "./moneyNames.ts";

export const holdsGuardedName = (text: string): boolean =>
  /key|secret|credential|passw|passphrase|passcode|pwd|amount|price|credit.?card|token|jwt|crypt|certificate|vault|hmac/iu.test(
    text,
  );
const PROTECTED_PLACE =
  /\.sql$|(?:^|\/)\.|(?:^|\/)(?:infra|deploy|deployments?|terraform|k8s|kubernetes|helm|systemd|launchd)\/|(?:^|\/)apps\/server\//iu;
const PROGRAM_CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|swift|kt|java|py|rb|go|rs|php)$/iu;
const APP_SETTINGS =
  /(^|\/)(?:app\.config\.(?:ts|js|mjs|cjs|json)|app\.json|eas\.json|info\.plist|androidmanifest\.xml|build\.gradle(?:\.kts)?)$/iu;

export const jobCovers = (path: string, areas: ReadonlyArray<string>): boolean => {
  if (areas.length !== 1) return false;
  return (
    (areas[0] === "auth" && PROGRAM_CODE.test(path)) ||
    (areas[0] === "production config" && APP_SETTINGS.test(path))
  );
};

export const staysTheOwners = (path: string, heldNames: ReadonlyArray<string>): boolean =>
  moneyNamesIn(path) > 0 ||
  holdsGuardedName(path) ||
  PROTECTED_PLACE.test(path) ||
  heldNames.some((name) => path.toLowerCase().includes(name));
