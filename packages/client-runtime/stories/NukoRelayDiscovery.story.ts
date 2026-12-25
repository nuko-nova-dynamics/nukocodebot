// nuko: a Nuko host on the same T3 Connect account marks its relay health answer, so clients
// that list the account's environments leave it unsaved. See docs/nuko/t3-connect-mcp.md.
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { nukoRelayHealthDescriptor } from "@t3tools/contracts/nuko/relayHealth";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Nuko hosts in T3 Connect discovery", () => {
  it.effect("does not save an account environment whose health check is a Nuko host", () => {
    const nukoBox = Story.Host.define("env-nuko-host", {
      label: "Nuko Box",
      httpBaseUrl: "https://nuko-host.example.test",
      dpopEnabled: true,
    });
    const upstreamBox = Story.Host.define("env-upstream-host", {
      label: "Upstream Box",
      httpBaseUrl: "https://upstream-host.example.test",
      dpopEnabled: true,
    });

    return Story.make({
      name: "nuko-relay-health-skips-adoption",
      hosts: [nukoBox, upstreamBox],
    })(
      Story.advance("10 seconds"),
      Story.Relay.signIn("account-nuko"),
      // Upstream's own environment is listed after the Nuko one, so its save follows that skip.
      Story.Relay.linkHost(nukoBox, {
        status: "online",
        checkedAt: "2026-12-07T00:00:00.000Z",
        descriptor: nukoRelayHealthDescriptor({
          environmentId: nukoBox.environmentId,
          label: "Nuko Box",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Story.Relay.linkHost(upstreamBox, {
        status: "online",
        checkedAt: "2026-12-07T00:00:00.000Z",
      }),
      Story.Relay.refreshDiscovery(),
      Story.Client.awaitConnected(upstreamBox, { minGeneration: 1 }),
      Auth.expectRegistryState({ absent: [nukoBox], present: [upstreamBox] }),
    );
  });
});
