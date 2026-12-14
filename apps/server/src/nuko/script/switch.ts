/**
 * Bots whose routines run their NukoScript programs: `NUKO_SCRIPT_BOTS` in the server's
 * environment, a comma-separated list of Bot thread ids or `*`. Off by default.
 */
export const nukoScriptEnabled = (
  env: Readonly<Record<string, string | undefined>>,
  botThreadId: string,
): boolean => {
  const ids = (env.NUKO_SCRIPT_BOTS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  return ids.includes("*") || ids.includes(botThreadId);
};
