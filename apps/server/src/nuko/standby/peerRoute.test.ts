import { expect, it } from "@effect/vitest";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import { applyProbe, canAnswerFromStandby, initialContact } from "./homeContact.ts";
import { isStandbyGatewayFailure } from "./peerRoute.ts";

it.each([
  [502, true],
  [503, true],
  [504, true],
  [401, false],
  [403, false],
  [404, false],
  [409, false],
] as const)("classifies descriptor HTTP %i for standby admission", (status, unavailable) => {
  const request = HttpClientRequest.get("https://home.example/.well-known/t3/environment");
  const response = HttpClientResponse.fromWeb(request, new Response(null, { status }));
  const failure = new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({ request, response }),
  });
  const contact = applyProbe(
    initialContact(0),
    0,
    isStandbyGatewayFailure(failure)
      ? { state: "unreachable" }
      : { state: "rejected", reason: "Home rejected the probe" },
    5_000,
  );
  expect(canAnswerFromStandby(contact, 29_999)).toBe(false);
  expect(canAnswerFromStandby(contact, 30_000)).toBe(unavailable);
});
