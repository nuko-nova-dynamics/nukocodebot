import { ownerMessageWithholdsMerge, ownerSaid } from "./constitution/lineage.ts";

const TAKES_BACK = [
  /\b(?:don't|dont|do not|never|should not|shouldn't|must not|no longer)\b(?!\s+(?:know|think|care|mind|worry|forget|see|understand|believe)\b)/iu,
  /(?:^|[.!?,;:\n]|\b(?:please|actually|but|so|then|just|ok|okay))\s*(?:no|nope|nah|not\s+(?:now|yet)|stop|wait|hold(?:\s+(?:on|off))?|cancel|never\s*mind|forget\s+(?:it|that|this)|undo|leave\s+(?:it|that)|skip)\b(?!\s+(?:problem|worries)\b)/iu,
];

export const nukoTakesBack = ({ text }: { readonly text: string }) => {
  const said = ownerSaid(text.trim());
  return ownerMessageWithholdsMerge(text) || TAKES_BACK.some((words) => words.test(said));
};
