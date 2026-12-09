import { EnvironmentAuthorizationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  type ConnectionDiagnosisInput,
  presentConnectionDiagnosis,
} from "../connection/diagnosis.ts";
import { isHostCredentialRefusal } from "../connection/errors.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentNotRegisteredError } from "../connection/registry.ts";
import { UNRESPONSIVE_HOST_HINT } from "../errors/network.ts";
import { errorDisplayMessage, errorI18nMessage } from "../errors/translatable.ts";
import { isTransportConnectionErrorMessage } from "../errors/transport.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";

/** Why a change to a Bot did not go through, as far as the client can tell. */
export type NukoBotFailureCause =
  | "device-offline"
  | "sign-in-expired"
  | "access-revoked"
  | "sign-in-refused"
  | "awaiting-approval"
  | "host-unresponsive"
  | "disconnected"
  | "reply-lost"
  | "not-permitted"
  | "host-removed"
  | "unknown";

/**
 * What can fix it from where the message shows: `reconnect` asks the connection to try again now,
 * `resend` runs the same change again, and null means trying again would fail the same way.
 */
export type NukoBotFailureRetry = "reconnect" | "resend" | null;

export interface NukoBotFailure {
  readonly cause: NukoBotFailureCause;
  /** What went wrong, then what to do, in the active language. */
  readonly description: string;
  readonly retry: NukoBotFailureRetry;
}

export interface NukoBotFailureInput {
  /** The squashed failure (`squashAtomCommandFailure`). */
  readonly error: unknown;
  /** The Bot's host, as the app names it. */
  readonly hostLabel: string;
  /** `isAtomCommandOutcomeUnknown`: the socket dropped before the host answered. */
  readonly replyLost?: boolean;
  /**
   * The client refused the write itself because it had not read the host's grants, so the host
   * never said no. Only then can a permission error mean the connection is what failed.
   */
  readonly grantsUnread?: boolean;
  /** The host's connection when the change failed, or null when the app has none for it. */
  readonly connection?: {
    readonly state: SupervisorConnectionState;
    readonly via: ConnectionDiagnosisInput["via"];
    readonly relayStatus?: ConnectionDiagnosisInput["relayStatus"];
  } | null;
}

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isNotRegistered = Schema.is(EnvironmentNotRegisteredError);
const isRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isConnectionAttemptError = Schema.is(
  Schema.Union([ConnectionTransientError, ConnectionBlockedError]),
);

function isConnectionError(error: unknown): boolean {
  if (isRpcUnavailable(error) || isRpcClientError(error) || isConnectionAttemptError(error)) {
    return true;
  }
  return error instanceof Error && isTransportConnectionErrorMessage(error.message);
}

/**
 * Names why a change to a Bot failed, from the error and the host's connection state only. A cause
 * the data does not show is never guessed: an unknown error keeps its own text.
 */
export function nukoBotFailure(input: NukoBotFailureInput, resolve: M = mFallback): NukoBotFailure {
  const { error, hostLabel: host } = input;
  const state = input.connection?.state ?? null;
  const connected = state === null || state.phase === "connected";
  // The client denies a write while it cannot read the host's grants, which a lost connection
  // also causes; then the connection is what failed, not the permission.
  const connectionFailed =
    isConnectionError(error) ||
    input.replyLost === true ||
    (isAuthorizationError(error) && input.grantsUnread === true && !connected);

  if (isNotRegistered(error)) {
    return {
      cause: "host-removed",
      description: resolve(msg("This Bot's machine is no longer in this app's connections.")),
      retry: null,
    };
  }
  if (!connectionFailed) {
    if (isAuthorizationError(error)) {
      return {
        cause: "not-permitted",
        description: resolve(
          msg`This device's access to ${{ host }} does not allow this change. Pair it again with a link that grants it.`,
        ),
        retry: null,
      };
    }
    return {
      cause: "unknown",
      description:
        errorDisplayMessage(error, resolve) ?? resolve(msg("Nuko on the host did not say why.")),
      retry: null,
    };
  }

  return connectionFailure(input, resolve);
}

/**
 * Why the Bot's host can't be reached now, for a list that would otherwise look empty, or null
 * while it is connected or still making its first attempt.
 */
export function nukoBotHostUnreachable(
  input: Pick<NukoBotFailureInput, "hostLabel" | "connection">,
  resolve: M = mFallback,
): NukoBotFailure | null {
  const state = input.connection?.state;
  if (state === undefined || state.phase === "connected") return null;
  if (state.phase === "connecting" && state.lastFailure === null) return null;
  return connectionFailure({ ...input, error: undefined }, resolve);
}

function connectionFailure(input: NukoBotFailureInput, resolve: M): NukoBotFailure {
  const { error, hostLabel: host } = input;
  const state = input.connection?.state ?? null;
  const connected = state === null || state.phase === "connected";
  // Offline, the last failure is stale: the host may have approved this device since.
  const offline = state !== null && (state.network === "offline" || state.phase === "offline");
  if (offline && input.replyLost !== true) {
    return {
      cause: "device-offline",
      description: resolve(msg("This device is offline. Try again once it's back online.")),
      retry: null,
    };
  }
  // A connected host's last failure is history, not why this change failed.
  const failure = offline
    ? null
    : ((connected ? null : state?.lastFailure) ?? (isConnectionAttemptError(error) ? error : null));
  const signIn = ((): NukoBotFailure | null => {
    if (failure?.failureCause === "session_expired") {
      return {
        cause: "sign-in-expired",
        description: resolve(
          msg`Your sign-in on ${{ host }} expired. Sign in again, or pair this device with a new link from ${{ host }}.`,
        ),
        retry: null,
      };
    }
    if (failure?.failureCause === "session_revoked") {
      return {
        cause: "access-revoked",
        description: resolve(
          msg`This device's access to ${{ host }} was revoked. Approve or pair it again on ${{ host }}.`,
        ),
        retry: null,
      };
    }
    if (failure?.reason === "approval-pending") {
      return {
        cause: "awaiting-approval",
        description: resolve(
          msg`${{ host }} has not approved this device yet. Approve it in Settings > Sharing & access on ${{ host }}.`,
        ),
        retry: null,
      };
    }
    if (failure !== null && isHostCredentialRefusal(failure)) {
      return {
        cause: "sign-in-refused",
        description: resolve(
          msg`${{ host }} no longer accepts this device's sign-in. Pair it again with a new link from ${{ host }}.`,
        ),
        retry: null,
      };
    }
    return null;
  })();
  if (signIn !== null) {
    // The fix is the same either way; the note tells the user to check before redoing it.
    return input.replyLost === true
      ? {
          ...signIn,
          description: resolve(
            msg`${{ cause: signIn.description }} The change may not have saved.`,
          ),
        }
      : signIn;
  }
  // Otherwise whether the change landed matters most: sending it again blind could apply it twice.
  if (input.replyLost === true) {
    return {
      cause: "reply-lost",
      description: resolve(
        msg`The connection to ${{ host }} dropped before it answered. The change may not have saved.`,
      ),
      retry: connected ? "resend" : "reconnect",
    };
  }
  if (!connected && errorI18nMessage(failure)?.includes(UNRESPONSIVE_HOST_HINT) === true) {
    return {
      cause: "host-unresponsive",
      description: resolve(
        msg`${{ host }} stopped responding. It may be asleep or off the network.`,
      ),
      retry: "reconnect",
    };
  }
  const diagnosis =
    input.connection == null || connected
      ? null
      : presentConnectionDiagnosis(
          {
            hostLabel: host,
            state: input.connection.state,
            via: input.connection.via,
            relayStatus: input.connection.relayStatus ?? null,
          },
          resolve,
        );
  const step = diagnosis?.steps[0];
  return {
    cause: "disconnected",
    description:
      diagnosis === null
        ? resolve(msg`${{ host }} is not connected.`)
        : step === undefined
          ? resolve(msg`${{ headline: diagnosis.headline }}.`)
          : resolve(msg`${{ headline: diagnosis.headline }}. ${{ step }}`),
    // A blocked connection does not retry on its own, and a nudge would not change its answer.
    retry: state?.phase === "blocked" ? null : "reconnect",
  };
}
