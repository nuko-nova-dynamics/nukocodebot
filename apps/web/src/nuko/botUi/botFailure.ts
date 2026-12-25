import {
  AVAILABLE_CONNECTION_STATE,
  connectionRoutes,
  hasRelayRoute,
} from "@t3tools/client-runtime/connection";
import { type NukoBotFailure, nukoBotFailure } from "@t3tools/client-runtime/nuko/bot-failure";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readEnvironmentScopeDenied } from "~/state/session";

import { deniedByGuard } from "./guardDenial";

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

type Failure = Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>;

/** Why a Bot command failed, read from its error and its host's connection right now. */
export function nukoBotFailureOf(
  environmentId: EnvironmentId,
  result: Failure,
  m: MessageResolver,
): NukoBotFailure {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const state = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const relayOnly =
    entry !== undefined && connectionRoutes(entry).length === 1 && hasRelayRoute(entry);
  const error = squashAtomCommandFailure(result);
  return nukoBotFailure(
    {
      error,
      hostLabel: entry?.target.label ?? m(msg("The Bot's machine")),
      replyLost: isAtomCommandOutcomeUnknown(result),
      // The guard also refuses once the host has said it lacks the scope; that is a real "no".
      grantsUnread:
        deniedByGuard(error) &&
        isEnvironmentAuthorizationError(error) &&
        !readEnvironmentScopeDenied(environmentId, error.requiredScope),
      connection: entry === undefined ? null : { state, via: relayOnly ? "relay" : "direct" },
    },
    m,
  );
}

/** Asks the Bot's host to connect now; a host switched off in this app is switched back on. */
export function reconnectNukoBotHost(environmentId: EnvironmentId): void {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  void (entry?.enabled === false
    ? runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId,
        enabled: true,
      })
    : runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId));
}

/** The button a failure offers: Reconnect, Retry when the caller can resend safely, or none. */
export function nukoBotFailureAction(
  environmentId: EnvironmentId,
  failure: NukoBotFailure,
  resend: (() => void) | undefined,
  m: MessageResolver,
): { readonly label: string; readonly run: () => void } | null {
  if (failure.retry === "reconnect") {
    return { label: m(msg("Reconnect")), run: () => reconnectNukoBotHost(environmentId) };
  }
  if (failure.retry === "resend" && resend !== undefined) {
    return { label: m(msg("Retry")), run: resend };
  }
  return null;
}

/**
 * The error toast for a Bot change that failed: it names the cause and offers the fix that can
 * work from here. `resend` runs the same change again; pass it only when running it twice is safe.
 */
export function toastNukoBotFailure(input: {
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly result: AtomCommandResult<unknown, unknown>;
  readonly resend?: () => void;
}): void {
  const { result } = input;
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void getMessages().then((m) => {
    const failure = nukoBotFailureOf(input.environmentId, result, m);
    const action = nukoBotFailureAction(input.environmentId, failure, input.resend, m);
    toastManager.add({
      type: "error",
      title: input.title,
      description: failure.description,
      ...(action === null ? {} : { actionProps: { children: action.label, onClick: action.run } }),
    });
  });
}
