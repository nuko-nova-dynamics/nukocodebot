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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, type M, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";

type Failure = Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>;

/** Why a Bot command failed, read from its error and its host's connection right now. */
export function nukoBotFailureOf(
  environmentId: EnvironmentId,
  result: Failure,
  m: M,
): NukoBotFailure {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const state = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const relayOnly =
    entry !== undefined && connectionRoutes(entry).length === 1 && hasRelayRoute(entry);
  return nukoBotFailure(
    {
      error: squashAtomCommandFailure(result),
      hostLabel: entry?.target.label ?? m(msg("The Bot's machine")),
      replyLost: isAtomCommandOutcomeUnknown(result),
      connection: entry === undefined ? null : { state, via: relayOnly ? "relay" : "direct" },
    },
    m,
  );
}

/** Asks the Bot's host to connect now; a host switched off in this app is switched back on. */
function reconnectNukoBotHost(environmentId: EnvironmentId): void {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  void (entry?.enabled === false
    ? runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId,
        enabled: true,
      })
    : runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId));
}

/**
 * The alert for a Bot change that failed: it names the cause and offers the fix that can work
 * from here. `resend` runs the same change again; pass it only when running it twice is safe.
 */
export function alertNukoBotFailure(input: {
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly result: AtomCommandResult<unknown, unknown>;
  readonly resend?: () => void;
}): void {
  const { result } = input;
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void getMessages().then((m) => showNukoBotFailure(input, result, m));
}

function showNukoBotFailure(
  input: Parameters<typeof alertNukoBotFailure>[0],
  result: Failure,
  m: M,
): void {
  const { environmentId } = input;
  const failure = nukoBotFailureOf(environmentId, result, m);
  const action =
    failure.retry === "reconnect"
      ? { label: m(msg("Reconnect")), run: () => reconnectNukoBotHost(environmentId) }
      : failure.retry === "resend" && input.resend !== undefined
        ? { label: m(msg("Retry")), run: input.resend }
        : null;
  if (action === null) {
    Dialog.alert(input.title, failure.description);
    return;
  }
  Dialog.confirm({
    title: input.title,
    message: failure.description,
    cancelText: m(msg({ context: "dismiss an error alert" })`Not now`),
    confirmText: action.label,
    onConfirm: action.run,
  });
}
