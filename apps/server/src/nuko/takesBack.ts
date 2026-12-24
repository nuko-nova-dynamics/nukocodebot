import { nukoIsQuestionAnswerMessage } from "./botChat/answerMessage.ts";
import { ownerMessageWithholdsMerge } from "./constitution/lineage.ts";

const TAKES_BACK = [
  /\b(?:don't|dont|do not|never|should not|shouldn't|must not|no longer)\b(?!\s+(?:know|think|care|mind|worry|forget|see|understand|believe)\b)/iu,
  /(?:^|[.!?,;:\n]|\b(?:please|actually|but|so|then|just|ok|okay))\s*(?:no|nope|nah|not\s+(?:now|yet)|stop|wait|hold(?:\s+(?:on|off))?|cancel|never\s*mind|forget\s+(?:it|that|this)|undo|leave\s+(?:it|that)|skip)\b(?!\s+(?:problem|worries)\b)/iu,
];

export const nukoTakesBack = (message: { readonly id: string; readonly text: string }) => {
  const plain = message.text.replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'").trim();
  return (
    ownerMessageWithholdsMerge(plain) ||
    (!nukoIsQuestionAnswerMessage(message.id) && TAKES_BACK.some((words) => words.test(plain)))
  );
};
