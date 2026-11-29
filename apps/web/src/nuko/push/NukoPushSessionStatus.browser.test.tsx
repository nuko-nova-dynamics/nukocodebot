import { AuthOrchestrationReadScope, AuthSessionId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { PairingClientsList } from "~/components/settings/AuthorizedClientsSettings";
import type { ServerClientSessionRecord } from "~/environments/primary";
import { render } from "../../../test/render";

const phone = (
  label: string,
  nukoPush: ServerClientSessionRecord["nukoPush"],
): ServerClientSessionRecord => ({
  sessionId: AuthSessionId.make(label),
  subject: "one-time-token",
  scopes: [AuthOrchestrationReadScope],
  method: "dpop-access-token",
  client: { label, deviceType: "mobile", os: "iOS" },
  issuedAt: "2026-11-01T01:00:00.000Z",
  expiresAt: "2026-12-01T01:00:00.000Z",
  lastConnectedAt: null,
  connected: false,
  current: false,
  ...(nukoPush ? { nukoPush } : {}),
});

it("shows push status on its paired iPhone row", async () => {
  await using screen = await render(
    <PairingClientsList
      servedByEnvironment
      endpointUrl={null}
      endpoints={[]}
      defaultEndpointKey={null}
      isLoading={false}
      pairingLinks={[]}
      createdPairingCredentials={new Map()}
      sharedPairingLinkId={null}
      clientSessions={[
        phone("First iPhone", {
          registered: true,
          lastSucceededAt: "2026-11-02T01:00:00.000Z",
          lastAppleError: null,
        }),
        phone("Second iPhone", {
          registered: false,
          lastSucceededAt: null,
          lastAppleError: "Unregistered",
        }),
        phone("Phone on an older server", undefined),
      ]}
      revokingPairingLinkId={null}
      revokingClientSessionId={null}
      onRevokePairingLink={() => undefined}
      onRevokeClientSession={() => undefined}
      canRevoke
    />,
  );

  await expect.element(screen.getByText(/Push registered.*Last accepted by Apple/)).toBeVisible();
  await expect.element(screen.getByText(/Push not registered.*Unregistered/)).toBeVisible();
});
