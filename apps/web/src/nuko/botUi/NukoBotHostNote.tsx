import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  connectionRoutes,
  hasRelayRoute,
} from "@t3tools/client-runtime/connection";
import { nukoBotHostUnreachable } from "@t3tools/client-runtime/nuko/bot-failure";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { InlineButton } from "~/components/ui/button";
import { environmentCatalog } from "~/connection/catalog";
import { useRelayEnvironmentDiscovery } from "~/state/environments";
import { reconnectNukoBotHost } from "./botFailure";

/**
 * An empty list's note: while the Bot's host can't be reached, why (with Reconnect when that can
 * help) instead of `children`, since the list may only look empty because nothing loaded.
 */
export function NukoBotHostNote(props: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(props.environmentId);
  const state = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(props.environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const relayStatus = useRelayEnvironmentDiscovery().environments.get(props.environmentId)?.status;
  const relayOnly =
    entry !== undefined && connectionRoutes(entry).length === 1 && hasRelayRoute(entry);
  const unreachable =
    entry === undefined
      ? null
      : nukoBotHostUnreachable(
          {
            hostLabel: entry.target.label,
            connection: {
              state,
              via: relayOnly ? "relay" : "direct",
              // With a direct route as well, the relay's health says nothing about the route in use.
              relayStatus: relayOnly ? Option.getOrNull(relayStatus ?? Option.none()) : null,
            },
          },
          messages,
        );
  if (unreachable === null) return props.children;
  return (
    <>
      {unreachable.description}
      {unreachable.retry === "reconnect" ? (
        <>
          {" "}
          <InlineButton tone="muted" onClick={() => reconnectNukoBotHost(props.environmentId)}>
            {gt`Reconnect`}
          </InlineButton>
        </>
      ) : null}
    </>
  );
}
