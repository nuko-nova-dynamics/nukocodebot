import { inferMemoryPrivacy } from "./contextualIntegrity.ts";
import { detectIncognitoDirective } from "./controlRules.ts";
import { holdsSecret } from "./secrets.ts";

const COMPLAINT_ABOUT_TELLING_THE_OWNER =
  /\b(?:don['\u2019]?t|do\s+not|never|stop)\s+(?:tell|share|mention|disclose)(?:ing)?\s+(?:(?:it|this|that|these|those|them|things?|stuff)\s+)?(?:(?:to|with)\s+)?me\b/giu;

export const isKeptPrivate = (text: string): boolean =>
  detectIncognitoDirective(text) ||
  inferMemoryPrivacy(text.replace(COMPLAINT_ABOUT_TELLING_THE_OWNER, " ")).audience ===
    "owner_only";

export const isPrivateText = (text: string): boolean => holdsSecret(text) || isKeptPrivate(text);
