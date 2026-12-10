import { expect, it } from "@effect/vitest";

import { honchoOwnerPeer, readHonchoConfig } from "./config.ts";

it("takes the Honcho user peer from the owner's name unless NUKO_HONCHO_USER_PEER is set", () => {
  const url = { NUKO_HONCHO_URL: "http://127.0.0.1:8001" };
  expect(readHonchoConfig(url)?.userPeer).toBeUndefined();
  expect(readHonchoConfig({ ...url, NUKO_HONCHO_USER_PEER: "julio" })?.userPeer).toBe("julio");
  // Julio's installs get "Julio" from the owner migration, so his peer stays "julio".
  expect(honchoOwnerPeer("Julio")).toBe("julio");
  expect(honchoOwnerPeer("Ana María")).toBe("ana-mara");
  expect(honchoOwnerPeer("")).toBe("owner");
});
