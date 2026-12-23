import { inferMemoryPrivacy } from "./contextualIntegrity.ts";
import { detectIncognitoDirective } from "./controlRules.ts";
import { holdsSecret } from "./secrets.ts";

const COMPLAINT_ABOUT_TELLING_THE_OWNER =
  /\b(?:don['\u2019]?t|do\s+not|never|stop)\s+(?:tell(?:ing)?\s+(?:(?:it|this|that|these|those|them|things?|stuff)\s+(?:to\s+)?)?|(?:shar(?:e|ing)|mention(?:ing)?|disclos(?:e|ing))\s+(?:(?:it|this|that|these|those|them|things?|stuff)\s+)?(?:to|with)\s+)me(?=\s*(?:[.!?]|$)|\s+(?:about|again|any\s?more|anything|every|each|how|if|it|that|the|this|twice|unless|until|what|when|which|while|why)\b)/giu;
const NAMES_SOMEONE_ELSE =
  /\b(?:any(?:one|body)|some(?:one|body)|every(?:one|body)|no\s?(?:one|body)|others?|else)\b/iu;

const ASKS_TO_KEEP_QUIET =
  /\b(?:(?:do\s+not|never)\s+(?:tell|share|mention|disclose)|(?:don['\u2019]?t|do\s+not|never)\s+let\s+(?:\S+\s+){1,4}(?:know|find\s+out)|between\s+(?:us|you\s+and\s+me)|keep\s+(?:(?:it|this|that|these|them)\s+)?(?:private|confidential|secret|quiet|to\s+yourself)|(?:is|['\u2019]s|stays)\s+(?:a\s+)?(?:secret|private|confidential)|dont\s+(?:tell|share|mention|disclose))\b/iu;

export const isKeptPrivate = (text: string): boolean =>
  detectIncognitoDirective(text) ||
  ASKS_TO_KEEP_QUIET.test(text) ||
  inferMemoryPrivacy(text).audience === "owner_only";

export const isPrivateText = (text: string): boolean => holdsSecret(text) || isKeptPrivate(text);

export const isKeptFromReaders = (text: string): boolean =>
  detectIncognitoDirective(text) ||
  isKeptPrivate(
    NAMES_SOMEONE_ELSE.test(text) ? text : text.replace(COMPLAINT_ABOUT_TELLING_THE_OWNER, " "),
  );
