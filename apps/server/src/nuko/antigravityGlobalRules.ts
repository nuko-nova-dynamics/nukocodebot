/**
 * Global rule sources agy reads besides `~/.gemini/AGENTS.md` and `GEMINI.md`
 * (https://antigravity.google/docs/rules/). The private GEMINI_HOME links or copies them
 * from the user's real `~/.gemini`, like upstream's rule files.
 */
export const nukoAntigravityUserRuleFiles = [
  ["config", "AGENTS.md"],
  ["config", "GEMINI.md"],
] as const;
