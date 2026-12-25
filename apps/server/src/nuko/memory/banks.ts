import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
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

/** A thread no bank map names, standing for every Bot outside the map. */
const UNMAPPED_BOT = ThreadId.make("nuko-unmapped-bot");

/**
 * Whether Bots get Hindsight banks to save to, as banksForBot decides: the bank settings are
 * valid, a bank prefix makes a bank BotMemory accepts, and some Bot has a bank (a mapped one, the
 * shared bank, or its own under the prefix).
 */
export function hindsightBanksReady(config: MemoryConfig): boolean {
  const unmapped = banksForBot(config, UNMAPPED_BOT);
  if (unmapped === undefined) return false;
  return config.bots.size > 0 || unmapped.own !== undefined || unmapped.shared !== undefined;
}

/** The chief may recall any bot's own bank. */
export const isChiefBot = (config: ThreadBotConfig): boolean => config.chief === true;
