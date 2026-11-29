import {
  createApnsProviderTokenCache,
  type ApnsJwtError,
  type ApnsJwtSigningInput,
} from "@t3tools/shared/apnsJwt";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export { APNS_JWT_REUSE_SECONDS } from "@t3tools/shared/apnsJwt";

export class ApnsProviderTokens extends Context.Service<
  ApnsProviderTokens,
  {
    readonly getJwt: (input: ApnsJwtSigningInput) => Effect.Effect<string, ApnsJwtError>;
  }
>()("t3code-relay/agentActivity/ApnsProviderTokens") {}

const isolateTokenCache = createApnsProviderTokenCache();

export function __resetApnsProviderTokenCacheForTest(): void {
  isolateTokenCache.clear();
}

export const layer = Layer.succeed(ApnsProviderTokens, { getJwt: isolateTokenCache.getJwt });
