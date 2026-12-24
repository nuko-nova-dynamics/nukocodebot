import { inferMemoryPrivacy } from "./contextualIntegrity.ts";
import { detectIncognitoDirective } from "./controlRules.ts";
import { holdsSecret } from "./secrets.ts";

const ASKS_TO_KEEP_QUIET =
  /\b(?:(?:don['\u2019]?t|do\s+not|not\s+to|never|stop|avoid|without)\s+(?:\S+\s+){0,3}?(?:tell|shar(?:e|ing)|mention|disclos(?:e|ing))\w*|(?:don['\u2019]?t|do\s+not|never)\s+let\s+(?:\S+\s+){1,4}(?:know|find\s+out)|between\s+(?:us|you\s+and\s+me)|keep\s+(?:(?:it|this|that|these|them)\s+)?(?:private|confidential|secret|quiet|to\s+yourself)|(?:is|['\u2019]s|stays)\s+(?:a\s+)?(?:secret|private|confidential))\b/iu;

export const isKeptPrivate = (text: string): boolean =>
  detectIncognitoDirective(text) ||
  ASKS_TO_KEEP_QUIET.test(text) ||
  inferMemoryPrivacy(text).audience === "owner_only";

export const isPrivateText = (text: string): boolean => holdsSecret(text) || isKeptPrivate(text);
