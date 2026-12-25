import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  registerConnectionInCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  type MobileConnectionCatalog,
  withDirectPushFields,
  withPushCatalogRetention,
} from "./registrationStore";

const environmentId = EnvironmentId.make("test-env");
const connectionId = "saved-route";
const sessionId = "old-session";
const cleanupId = `nuko-push-cleanup:${sessionId}`;
const catalog = withPushCatalogRetention();
const old = new BearerConnectionRegistration({
  target: new BearerConnectionTarget({ connectionId, environmentId, label: "Home" }),
  profile: new BearerConnectionProfile({
    connectionId,
    environmentId,
    label: "Home",
    httpBaseUrl: "https://home.example.test",
    wsBaseUrl: "wss://home.example.test",
  }),
  credential: new BearerConnectionCredential({ token: "old-test-credential" }),
});

const before: MobileConnectionCatalog = {
  ...registerConnectionInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, old),
  directPushPreferences: [
    { environmentId, enabled: true, registrations: [{ connectionId, sessionId }] },
  ],
};

describe("direct push removal persistence", () => {
  it("forgets an offline server while retaining only the old route credential for unregistration", () => {
    const result = catalog.removeConnectionFromCatalog(before, environmentId);
    const codec = Schema.fromJsonString(withDirectPushFields(ConnectionCatalogDocument));
    const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(result));
    expect(decoded.targets).toEqual([]);
    expect(decoded.directPushPreferences).toEqual([]);
    expect(decoded.pendingPushUnregisters).toEqual([
      {
        target: new BearerConnectionTarget({
          ...old.target,
          connectionId: cleanupId,
        }),
        httpBaseUrl: old.profile.httpBaseUrl,
        wsBaseUrl: old.profile.wsBaseUrl,
        sessionId,
      },
    ]);
    expect(decoded.credentials).toEqual([{ connectionId: cleanupId, credential: old.credential }]);
  });

  it("keeps the displaced session separate when the same address is paired again", () => {
    const replacement = new BearerConnectionRegistration({
      ...old,
      credential: new BearerConnectionCredential({ token: "new-test-credential" }),
    });
    const result = catalog.registerConnectionInCatalog(before, replacement, undefined);
    expect(result.credentials).toEqual([
      { connectionId, credential: replacement.credential },
      { connectionId: cleanupId, credential: old.credential },
    ]);
    expect(result.directPushPreferences).toEqual([
      { environmentId, enabled: true, registrations: [] },
    ]);
  });
});
