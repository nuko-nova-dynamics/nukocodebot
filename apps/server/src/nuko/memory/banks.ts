import type { ThreadBotConfig, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isBankId, type MemoryConfig } from "./config.ts";

export class BankDenied extends Schema.TaggedError<BankDenied>()("NukoMemoryBankDenied", {
  message: Schema.String,
}) {}

export const invalidBanks = new BankDenied({
  message: "Check the Nuko memory bank configuration.",
});

export function banksForBot(config: MemoryConfig, threadId: ThreadId) {
  if (!config.validBanks) return undefined;
  const assigned = config.bots.get(threadId);
  let own = assigned?.own;
  if (own === undefined && config.prefix !== undefined) {
    own = config.prefix + threadId.replace(/[^A-Za-z0-9_-]/gu, "-");
    if (!isBankId(own) || config.reservedBanks.has(own)) return undefined;
  }
  return { own, shared: config.shared, archives: assigned?.archives ?? [] };
}

/** The chief may recall any bot's own bank. */
export const isChiefBot = (config: ThreadBotConfig): boolean => config.chief === true;
