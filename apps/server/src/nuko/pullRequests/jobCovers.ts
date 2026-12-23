import { moneyNamesIn } from "./moneyNames.ts";

export const holdsSecretName = (text: string): boolean =>
  /secret|credential|passw|passphrase|keychain|token|jwt|crypt|certificate|vault|hmac/iu.test(
    text,
  ) ||
  /(?:^|[^a-z])keys?(?![a-z])/iu.test(text) ||
  /[a-z]Keys?(?![a-z])/u.test(text);
const PROTECTED_PLACE =
  /\.sql$|(?:^|\/)\.|(?:^|\/)(?:infra|deploy|deployments?|terraform|k8s|kubernetes|helm|systemd|launchd)\/|(?:^|\/)apps\/server\//iu;
const APP_SETTINGS =
  /(^|\/)(?:app\.config\.(?:ts|js|mjs|cjs|json)|app\.json|eas\.json|info\.plist|androidmanifest\.xml|build\.gradle(?:\.kts)?)$/iu;

export const jobCovers = (path: string, areas: ReadonlyArray<string>): boolean => {
  if (areas.length !== 1) return false;
  return areas[0] === "auth" || (areas[0] === "production config" && APP_SETTINGS.test(path));
};

export const staysTheOwners = (path: string, heldNames: ReadonlyArray<string>): boolean =>
  moneyNamesIn(path) > 0 ||
  holdsSecretName(path) ||
  PROTECTED_PLACE.test(path) ||
  heldNames.some((name) => path.toLowerCase().includes(name));
