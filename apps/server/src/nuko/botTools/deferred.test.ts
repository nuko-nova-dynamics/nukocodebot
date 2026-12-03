import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsAfter,
  ProjectId,
} from "@t3tools/contracts";
import { describe } from "vite-plus/test";

import { nukoCombineToolChanges } from "./deferred.ts";

const server = (name: string) => ({ name, from: { kind: "nuko" as const } });
const app = { environmentId: EnvironmentId.make("env:here"), projectId: ProjectId.make("app") };
const skill = (name: string) => ({ name, from: { kind: "project" as const, project: app } });

const inOrder = (saved: NukoBotTools, changes: ReadonlyArray<NukoBotToolsChange>) =>
  changes.reduce((tools, change) => nukoBotToolsAfter(tools, change), saved);
/** Order in the list does not change what a Bot has, so sets are compared by name. */
const names = (tools: NukoBotTools) => ({
  skills: (tools.skills ?? []).map((ref) => ref.name).toSorted(),
  mcpServers: (tools.mcpServers ?? []).map((ref) => ref.name).toSorted(),
  secrets: [...(tools.secrets ?? [])].toSorted(),
});

describe("nukoCombineToolChanges", () => {
  it("leaves every name as applying the changes one by one does", () => {
    const saved: NukoBotTools = {
      skills: [skill("land")],
      mcpServers: [server("linear"), server("sentry")],
      secrets: ["LINEAR_TOKEN"],
    };
    const sequences: ReadonlyArray<ReadonlyArray<NukoBotToolsChange>> = [
      [{ add: { mcpServers: [server("behest")] } }, { remove: { mcpServers: [server("behest")] } }],
      [{ remove: { mcpServers: [server("linear")] } }, { add: { mcpServers: [server("linear")] } }],
      [
        { remove: { skills: [skill("land")] }, add: { skills: [skill("land")] } },
        { add: { secrets: ["SENTRY_TOKEN"] }, remove: { secrets: ["LINEAR_TOKEN"] } },
        { add: { secrets: ["LINEAR_TOKEN"] }, remove: { mcpServers: [server("sentry")] } },
      ],
      [
        { add: { mcpServers: [server("behest")] } },
        { add: { mcpServers: [server("behest")] } },
        { remove: { skills: [skill("land")] } },
      ],
    ];
    for (const changes of sequences) {
      const combined = nukoCombineToolChanges(changes);
      assert.deepStrictEqual(
        names(nukoBotToolsAfter(saved, combined)),
        names(inOrder(saved, changes)),
      );
      // Applying it again changes nothing, so a save that landed and is sent again is harmless.
      assert.deepStrictEqual(
        names(nukoBotToolsAfter(nukoBotToolsAfter(saved, combined), combined)),
        names(inOrder(saved, changes)),
      );
    }
  });

  it("keeps the home a change was made for", () => {
    assert.deepStrictEqual(
      nukoCombineToolChanges([{ add: { secrets: ["A"] } }, { whenHome: app }]),
      { add: { secrets: ["A"] }, whenHome: app },
    );
  });
});
