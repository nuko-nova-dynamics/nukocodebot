import { moneyNamesIn } from "./moneyNames.ts";

export const holdsGuardedName = (text: string): boolean =>
  /key|secret|credential|passw|passphrase|passcode|pwd|amount|price|credit.?card|token|jwt|crypt|certificate|vault|hmac/iu.test(
    text,
  );
const PROTECTED_PLACE =
  /\.sql$|(?:^|\/)\.|(?:^|\/)(?:infra|deploy|deployments?|terraform|k8s|kubernetes|helm|systemd|launchd)\/|(?:^|\/)apps\/server\//iu;
const PROGRAM_CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|swift|kt|java|py|rb|go|rs|php)$/iu;
const APP_SETTINGS =
  /(^|\/)(?:app\.config\.(?:ts|js|mjs|cjs|json)|app\.json|info\.plist|androidmanifest\.xml)$/iu;

const SIGNS_IN =
  /(?:^|[^a-z])(?:log ?in|sign[-_ ]?(?:in|up)|o?auth(?:n|enticat(?:e|ion))?|sessions?)(?![a-z])/iu;
const DECIDES_ACCESS = /permission|rbac|acl|role|pairing|approv|auth(?:ori)?z/iu;
const isSignInCode = (path: string): boolean =>
  PROGRAM_CODE.test(path) &&
  SIGNS_IN.test(path.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")) &&
  !DECIDES_ACCESS.test(path);

export const jobCovers = (
  path: string,
  areas: ReadonlyArray<string>,
  nukoItself: boolean,
): boolean => {
  if (areas.length !== 1) return false;
  return (
    (areas[0] === "auth" && !nukoItself && isSignInCode(path)) ||
    (areas[0] === "production config" && APP_SETTINGS.test(path))
  );
};

export const staysTheOwners = (path: string, heldNames: ReadonlyArray<string>): boolean =>
  moneyNamesIn(path) > 0 ||
  holdsGuardedName(path) ||
  PROTECTED_PLACE.test(path) ||
  heldNames.some((name) => path.toLowerCase().includes(name));
