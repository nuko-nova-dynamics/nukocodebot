// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto does not import a private key for ES256.
import * as NodeCrypto from "node:crypto";
import * as Redacted from "effect/Redacted";

const REUSE_SECONDS = 45 * 60;

type Credentials = {
  readonly keyId: string;
  readonly teamId: string;
  readonly privateKey: Redacted.Redacted<string>;
};

export function parseApnsPrivateKey(privateKey: Credentials["privateKey"]) {
  const key = NodeCrypto.createPrivateKey(Redacted.value(privateKey));
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("APNs signing requires a P-256 private key.");
  }
  return key;
}

export function createApnsProviderTokenCache(credentials: Credentials) {
  const key = parseApnsPrivateKey(credentials.privateKey);
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: credentials.keyId })).toString(
    "base64url",
  );
  let cached: { jwt: string; issuedAt: number } | undefined;

  return {
    getJwt(now: number) {
      const issuedAt = Math.floor(now / 1_000);
      if (cached && issuedAt >= cached.issuedAt && issuedAt - cached.issuedAt < REUSE_SECONDS) {
        return cached.jwt;
      }
      const claims = Buffer.from(
        JSON.stringify({ iss: credentials.teamId, iat: issuedAt }),
      ).toString("base64url");
      const input = `${header}.${claims}`;
      const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
        key,
        dsaEncoding: "ieee-p1363",
      });
      const jwt = `${input}.${signature.toString("base64url")}`;
      cached = { jwt, issuedAt };
      return jwt;
    },
    clear() {
      cached = undefined;
    },
  };
}
