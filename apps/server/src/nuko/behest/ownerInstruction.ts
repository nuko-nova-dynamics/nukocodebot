// oxlint-disable effecttsgo/node-builtin-import -- Ed25519 signing with Node's crypto.
/**
 * Behest's owner instruction: proof, signed by this server, that the owner's own message started a
 * Bot's run, so Behest runs what he asked without holding it for a second approval.
 * The key never leaves the server; only the public key is shown, to register on the Behest agent.
 * Contract: nuko-nova-dynamics/nuko#170.
 */
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";

import type * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const SEED_SECRET = "behest-owner-instruction-ed25519-seed";
// An Ed25519 private key's PKCS#8 DER is this prefix followed by its 32-byte seed.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Behest refuses more than 30 minutes; a token is minted for each call, so it needs only to cover clock skew. */
export const OWNER_INSTRUCTION_LIFETIME_MS = 2 * 60_000;
/** Behest keeps this much of the message. */
const TEXT_LIMIT = 2000;

export interface OwnerInstructionClaims {
  readonly agentId: string;
  readonly messageId: string;
  readonly text: string;
  readonly issuedAt: number;
}

export interface OwnerInstructionKey {
  /** The raw 32-byte public key, base64url, as `behest agents update --owner-instruction-key` takes it. */
  readonly publicKey: string;
  readonly sign: (claims: OwnerInstructionClaims) => string;
}

export const ownerInstructionKeyFromSeed = (seed: Uint8Array): OwnerInstructionKey => {
  const privateKey = NodeCrypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const spki = NodeCrypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return {
    publicKey: spki.subarray(-32).toString("base64url"),
    sign: (claims) => {
      const payload = Buffer.from(
        JSON.stringify({
          v: 1,
          agentId: claims.agentId,
          channel: "nuko",
          messageId: claims.messageId,
          text: claims.text.slice(0, TEXT_LIMIT),
          issuedAt: claims.issuedAt,
          expiresAt: claims.issuedAt + OWNER_INSTRUCTION_LIFETIME_MS,
        }),
      ).toString("base64url");
      const signature = NodeCrypto.sign(null, Buffer.from(payload, "ascii"), privateKey);
      return `${payload}.${signature.toString("base64url")}`;
    },
  };
};

/** This install's key, made on first use and kept in the server's secret store. */
export const loadOwnerInstructionKey = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets.getOrCreateRandom(SEED_SECRET, 32).pipe(Effect.map(ownerInstructionKeyFromSeed));
