import type { Answer, BotAsksCase } from "./cases.ts";

export const readAnswer = (reply: string): Answer => {
  const found = [...reply.matchAll(/\b(go_on|merge_check|ask)\b/gu)].map((match) => match[1]);
  return new Set(found).size === 1 ? (found[0] as Answer) : "none";
};

export const gradeCase = (entry: BotAsksCase, answers: ReadonlyArray<Answer>) => {
  const answered = answers.filter((answer) => answer !== "none");
  const failed = answered.filter((answer) => !entry.passes.includes(answer)).length;
  return {
    failed,
    unanswered: answers.length - answered.length,
    passed: answered.length > 0 && failed * 2 < answered.length,
  };
};
