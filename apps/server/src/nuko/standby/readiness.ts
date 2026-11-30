import * as Effect from "effect/Effect";

import { banksForBot } from "../memory/banks.ts";
import { configuredMemory } from "../memory/config.ts";
import { recallBanks } from "../memory/hindsight.ts";
import { standbyError } from "./peerCopy.ts";
import type { StandbySnapshot } from "./snapshot.ts";
import { standbyReplyModel } from "./standbyReply.ts";

export const checkStandbyReadiness = Effect.fn("StandbyCopy.checkReadiness")(function* (
  snapshot: StandbySnapshot,
) {
  yield* standbyReplyModel(snapshot);

  const config = configuredMemory;
  const expected = snapshot.banks;
  if (config === undefined || config.url.href !== expected.url) {
    return yield* standbyError("Point both machines at the same Hindsight memory service.");
  }
  const banks = banksForBot(config, snapshot.botThreadId);
  if (
    banks === undefined ||
    banks.own !== expected.own ||
    banks.shared !== expected.shared ||
    banks.archives.length !== expected.archives.length ||
    banks.archives.some((name) => !expected.archives.includes(name)) ||
    expected.chiefOwnBanks.some(
      ({ botThreadId, own }) => banksForBot(config, botThreadId)?.own !== own,
    )
  ) {
    return yield* standbyError("Configure the same Hindsight banks on both machines.");
  }

  const allBanks = [
    expected.own,
    expected.shared,
    ...expected.archives,
    ...expected.chiefOwnBanks.map(({ own }) => own),
  ];
  // A large bank answers a recall in 3 to 4 seconds; this only proves the standby can read it.
  const checked = yield* recallBanks(config, allBanks, "Nuko standby connection check", 1, 12_000);
  if (checked.unavailableBanks.length > 0) {
    return yield* standbyError("The standby could not read the configured Hindsight banks.");
  }
});
