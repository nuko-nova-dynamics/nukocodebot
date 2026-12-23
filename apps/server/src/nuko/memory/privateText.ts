import { inferMemoryPrivacy } from "./contextualIntegrity.ts";
import { detectIncognitoDirective } from "./controlRules.ts";
import { holdsSecret } from "./secrets.ts";

export const isKeptPrivate = (text: string): boolean =>
  detectIncognitoDirective(text) || inferMemoryPrivacy(text).audience === "owner_only";

export const isPrivateText = (text: string): boolean => holdsSecret(text) || isKeptPrivate(text);
