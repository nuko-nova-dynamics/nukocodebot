import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "../auth.ts";

/**
 * Which optional services this server has configured, for Settings → Threads → Optional services.
 * Configured, not a live health check.
 */
export const NukoOptionalServices = Schema.Struct({
  /** A Bot can save to shared memory: an engine that saves, and Hindsight's banks if it is set. */
  sharedMemory: Schema.Boolean,
  /**
   * An engine is set but a Bot still can't save: Hindsight has no shared bank, bank prefix or Bot
   * bank map ("banks"), or only Honcho is set, which does not save ("saver").
   */
  sharedMemoryMissing: Schema.optionalKey(Schema.Literals(["banks", "saver"])),
  /** OP_SERVICE_ACCOUNT_TOKEN is set. */
  onePassword: Schema.Boolean,
  /** The instabox CLI is found and has an API key, or a sign-in for its server that has not expired. */
  instabox: Schema.Boolean,
  /** Agents reach models through a proxy: a provider `*_BASE_URL` or a CLIProxyAPI hub. */
  modelProxy: Schema.Boolean,
});
export type NukoOptionalServices = typeof NukoOptionalServices.Type;

export const NUKO_OPTIONAL_SERVICES_WS_METHODS = {
  get: "nuko.optionalServices.get",
} as const;

export const NUKO_OPTIONAL_SERVICES_RPCS = [
  Rpc.make(NUKO_OPTIONAL_SERVICES_WS_METHODS.get, {
    payload: Schema.Struct({}),
    success: NukoOptionalServices,
    error: EnvironmentAuthorizationError,
  }),
] as const;

export const NUKO_OPTIONAL_SERVICES_RPC_SCOPES = {
  [NUKO_OPTIONAL_SERVICES_WS_METHODS.get]: AuthOrchestrationReadScope,
} as const;

export const NUKO_OPTIONAL_SERVICES_RPC_AGGREGATES = {
  [NUKO_OPTIONAL_SERVICES_WS_METHODS.get]: "server",
} as const;
