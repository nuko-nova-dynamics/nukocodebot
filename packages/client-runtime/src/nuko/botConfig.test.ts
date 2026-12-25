import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { presentThreadShell } from "../state/models.ts";
import { v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";

it("presents legacy subagent children without their copied Bot config", () => {
  const environmentId = EnvironmentId.make("home");
  const botConfig = { enabled: true, muteChildren: false, chief: true } as const;
  const parent = { ...v2ThreadShell, botConfig };
  const child = {
    ...parent,
    id: ThreadId.make("thread:subagent:tool-task"),
    lineage: {
      rootThreadId: parent.id,
      parentThreadId: parent.id,
      relationshipToParent: "subagent" as const,
    },
  };

  expect(presentThreadShell(environmentId, parent).botConfig).toEqual(botConfig);
  const presentedChild = presentThreadShell(environmentId, child);
  expect(presentedChild.botConfig).toBeNull();
  expect(presentedChild.source.botConfig).toEqual(botConfig);
});
