import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClientError from "effect/http/HttpClientError";

export const isStandbyGatewayStatus = (status: number | undefined): boolean =>
  status === 502 || status === 503 || status === 504;

export const isStandbyGatewayFailure = (error: unknown): boolean =>
  HttpClientError.isHttpClientError(error) && isStandbyGatewayStatus(error.response?.status);

export function resolveStandbyRoute<Peer extends { readonly environmentId: EnvironmentId }>(
  route: string | undefined,
  urls: readonly string[],
  environmentId: EnvironmentId,
  probe: (url: string) => Effect.Effect<Peer, PeerLinkError>,
  notLinked: PeerLinkError,
  defaultRoutes: Effect.Effect<Option.Option<{ url: string; peer: Peer }>>,
) {
  if (route === undefined) return defaultRoutes;
  return Effect.gen(function* () {
    if (!urls.includes(route)) return yield* notLinked;
    const peer = yield* probe(route);
    if (peer.environmentId !== environmentId) {
      return yield* new PeerLinkError({
        reason: "not_a_t3_environment",
        message: "A saved route answered as a different environment.",
      });
    }
    return Option.some({ url: route, peer });
  });
}
