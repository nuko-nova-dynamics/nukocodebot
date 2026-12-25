import * as NodeFS from "node:fs";

import { BotAvatarShape } from "@t3tools/contracts/bots";
import { expect, it } from "vite-plus/test";

it("bundles both avatar layers for every shape a Bot can wear", () => {
  const files = NodeFS.readdirSync(new URL("./nuko-bot-notifications/avatars", import.meta.url));
  const expected = BotAvatarShape.literals.flatMap((shape) => [
    `${shape}-body.png`,
    `${shape}-eyes.png`,
  ]);
  // Regenerate with `vp run --filter @t3tools/mobile sync:bot-notification-avatars`.
  expect(files.toSorted()).toEqual(expected.toSorted());
});
