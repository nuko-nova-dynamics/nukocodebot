// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createPrivateKey.
import * as NodeCrypto from "node:crypto";

import { p256 } from "@noble/curves/nist";
import { sha256 } from "@noble/hashes/sha2";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export class ApnsJwtEncodingError extends Schema.TaggedError<ApnsJwtEncodingError>()(
  "ApnsJwtEncodingError",
  {
    component: Schema.Literals(["header", "payload"]),
    teamId: Schema.String,
    keyId: Schema.String,
    issuedAtUnixSeconds: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to encode APNs JWT ${this.component} for key ${this.keyId}.`;
  }
}

export class ApnsJwtSigningError extends Schema.TaggedError<ApnsJwtSigningError>()(
  "ApnsJwtSigningError",
  {
    teamId: Schema.String,
    keyId: Schema.String,
    issuedAtUnixSeconds: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sign APNs JWT for key ${this.keyId}.`;
  }
}

export type ApnsJwtError = ApnsJwtEncodingError | ApnsJwtSigningError;

const encodeApnsJwtHeaderJson = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      alg: Schema.Literal("ES256"),
      kid: Schema.String,
    }),
  ),
);
const encodeApnsJwtPayloadJson = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      iss: Schema.String,
      iat: Schema.Number,
    }),
  ),
);

export interface ApnsJwtSigningInput {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly issuedAtUnixSeconds: number;
}

const makeApnsJwt = Effect.fnUntraced(function* (input: ApnsJwtSigningInput) {
  const headerJson = yield* encodeApnsJwtHeaderJson({ alg: "ES256", kid: input.keyId }).pipe(
    Effect.mapError(
      (cause) =>
        new ApnsJwtEncodingError({
          component: "header",
          teamId: input.teamId,
          keyId: input.keyId,
          issuedAtUnixSeconds: input.issuedAtUnixSeconds,
          cause,
        }),
    ),
  );
  const payloadJson = yield* encodeApnsJwtPayloadJson({
    iss: input.teamId,
    iat: input.issuedAtUnixSeconds,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ApnsJwtEncodingError({
          component: "payload",
          teamId: input.teamId,
          keyId: input.keyId,
          issuedAtUnixSeconds: input.issuedAtUnixSeconds,
          cause,
        }),
    ),
  );

  const header = Base64Url.encode(headerJson);
  const payload = Base64Url.encode(payloadJson);
  const signingInput = `${header}.${payload}`;

  return yield* Effect.try({
    try: () => {
      // RFC 6979 ES256 gives isolates identical JWTs at the same iat; Node crypto only extracts the scalar.
      const scalar = apnsSigningScalar(input.privateKey);
      const signature = p256
        .sign(sha256(new TextEncoder().encode(signingInput)), scalar, { prehash: false })
        .toCompactRawBytes();
      return `${signingInput}.${Base64Url.encode(signature)}`;
    },
    catch: () =>
      new ApnsJwtSigningError({
        teamId: input.teamId,
        keyId: input.keyId,
        issuedAtUnixSeconds: input.issuedAtUnixSeconds,
        cause: new Error("APNs ES256 signing failed."),
      }),
  });
});

const signingScalarCache = new WeakMap<Redacted.Redacted<string>, Uint8Array>();

function apnsSigningScalar(privateKey: Redacted.Redacted<string>): Uint8Array {
  const cached = signingScalarCache.get(privateKey);
  if (cached) {
    return cached;
  }
  const jwk = NodeCrypto.createPrivateKey(Redacted.value(privateKey).replace(/\\n/g, "\n")).export({
    format: "jwk",
  });
  if (jwk.crv !== "P-256" || typeof jwk.d !== "string") {
    throw new Error("APNs signing key is not a P-256 private key.");
  }
  const scalar = Result.getOrThrowWith(
    Base64Url.decode(jwk.d),
    () => new Error("APNs signing key scalar is not valid base64url."),
  );
  signingScalarCache.set(privateKey, scalar);
  return scalar;
}

export function validateApnsPrivateKey(privateKey: Redacted.Redacted<string>): void {
  apnsSigningScalar(privateKey);
}

function apnsProviderTokenCacheKey(input: ApnsJwtSigningInput): string {
  const keyFingerprint = NodeCrypto.createHash("sha256")
    .update(Redacted.value(input.privateKey))
    .digest("hex")
    .slice(0, 16);
  return `${input.teamId}:${input.keyId}:${keyFingerprint}`;
}

// Apple requires provider tokens to rotate between every 20 and 60 minutes.
export const APNS_JWT_REUSE_SECONDS = 45 * 60;

export function createApnsProviderTokenCache() {
  const tokens = new Map<string, { jwt: string; issuedAtUnixSeconds: number }>();

  const getJwt = Effect.fnUntraced(function* (input: ApnsJwtSigningInput) {
    // The fixed window and deterministic signature let relay isolates share a token.
    const issuedAtUnixSeconds =
      Math.floor(input.issuedAtUnixSeconds / APNS_JWT_REUSE_SECONDS) * APNS_JWT_REUSE_SECONDS;
    const cacheKey = apnsProviderTokenCacheKey(input);
    const cached = tokens.get(cacheKey);
    if (cached && cached.issuedAtUnixSeconds === issuedAtUnixSeconds) {
      return cached.jwt;
    }
    const jwt = yield* makeApnsJwt({ ...input, issuedAtUnixSeconds });
    tokens.set(cacheKey, { jwt, issuedAtUnixSeconds });
    return jwt;
  });

  return { getJwt, clear: () => tokens.clear() };
}
