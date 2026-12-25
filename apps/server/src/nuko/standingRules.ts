import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { NUKO_BOT_RULES } from "./botRules.ts";
import { activeConstitutionStore } from "./constitution/store.ts";
import { readBotCopyFiles } from "./standby/botFiles.ts";

export const sharedStandingRules = () => {
  const shared = activeConstitutionStore()
    .listActiveSharedRules()
    .map((rule) => `- ${rule.text}`)
    .join("\n");
  return [shared, "Nuko Bot rules every Bot follows:", NUKO_BOT_RULES]
    .filter((part) => part !== "")
    .join("\n\n");
};

export const botInstructions = (
  baseDir: string,
  botThreadId: ThreadId,
  learned: ReadonlyArray<string>,
) =>
  readBotCopyFiles(baseDir, botThreadId).pipe(
    Effect.map(({ preferences }) =>
      [preferences.trim(), learned.map((rule) => `- ${rule}`).join("\n"), sharedStandingRules()]
        .filter((part) => part !== "")
        .join("\n\n"),
    ),
  );
