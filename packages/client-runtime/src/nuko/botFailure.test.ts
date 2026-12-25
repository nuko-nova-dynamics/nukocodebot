import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { describe, expect, it } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentNotRegisteredError } from "../connection/registry.ts";
import { UNRESPONSIVE_HOST_HINT } from "../errors/network.ts";
import { translatableDetail } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { nukoBotFailure, nukoBotHostUnreachable } from "./botFailure.ts";

const host = "Mac mini";
const environmentId = EnvironmentId.make("env-mac-mini");

const state = (patch: Partial<SupervisorConnectionState>): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  ...patch,
});
const connection = (patch: Partial<SupervisorConnectionState>) => ({
  state: state(patch),
  via: "relay" as const,
});
const notConnected = new EnvironmentRpcUnavailableError({
  environmentId,
  message: `${host} is not connected.`,
});
const denied = new EnvironmentAuthorizationError({
  requiredScope: AuthOrchestrationOperateScope,
  message: "This connection cannot change threads or projects.",
});

describe("nukoBotFailure", () => {
  it("keeps an unknown error's own text and offers no retry", () => {
    expect(
      nukoBotFailure({
        error: new Error("Routine names must be unique."),
        hostLabel: host,
        connection: connection({ phase: "connected" }),
      }),
    ).toEqual({ cause: "unknown", description: "Routine names must be unique.", retry: null });
    expect(nukoBotFailure({ error: undefined, hostLabel: host })).toMatchObject({
      cause: "unknown",
      description: "Nuko on the host did not say why.",
    });
  });

  it("names a device that is offline", () => {
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: connection({ phase: "backoff", network: "offline" }),
      }),
    ).toMatchObject({ cause: "device-offline", retry: null });
    // An approval asked for before going offline may have been given since.
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: connection({
          phase: "backoff",
          network: "offline",
          lastFailure: new ConnectionTransientError({
            reason: "approval-pending",
            detail: "Waiting for approval.",
          }),
        }),
      }),
    ).toMatchObject({ cause: "device-offline" });
  });

  it("names an expired or revoked sign-in without a retry", () => {
    const blocked = (failureCause: "session_expired" | "session_revoked") =>
      connection({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "authentication",
          detail: "Session expired.",
          hop: "relay",
          failureCause,
        }),
      });
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: blocked("session_expired"),
      }),
    ).toEqual({
      cause: "sign-in-expired",
      description:
        "Your sign-in on Mac mini expired. Sign in again, or pair this device with a new link from Mac mini.",
      retry: null,
    });
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: blocked("session_revoked"),
      }).cause,
    ).toBe("access-revoked");
  });

  it("names a host that stopped responding and offers a reconnect", () => {
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: connection({
          phase: "backoff",
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            // The hint the client adds after a ping timeout on an open connection.
            ...translatableDetail(UNRESPONSIVE_HOST_HINT),
          }),
        }),
      }),
    ).toEqual({
      cause: "host-unresponsive",
      description: "Mac mini stopped responding. It may be asleep or off the network.",
      retry: "reconnect",
    });
  });

  it("names the failed hop of a disconnected host from its diagnosis", () => {
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: {
          state: state({ phase: "backoff" }),
          via: "relay",
          relayStatus: { status: "offline", endpointFailure: "tunnel_down" },
        },
      }),
    ).toEqual({
      cause: "disconnected",
      description:
        "Mac mini's tunnel is offline. Make sure Mac mini is awake and Nuko is running on it.",
      retry: "reconnect",
    });
  });

  it("does not offer a reconnect for a blocked connection", () => {
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        connection: connection({
          phase: "blocked",
          lastFailure: new ConnectionBlockedError({
            reason: "configuration",
            detail: "Connection profile is unavailable.",
            hop: "device",
          }),
        }),
      }),
    ).toMatchObject({ cause: "disconnected", retry: null });
  });

  it("blames the connection only when the client denied the write without the host's grants", () => {
    expect(
      nukoBotFailure({
        error: denied,
        hostLabel: host,
        grantsUnread: true,
        connection: connection({ phase: "backoff" }),
      }),
    ).toMatchObject({ cause: "disconnected", retry: "reconnect" });
    // The host said no before the socket closed: that answer still stands.
    expect(
      nukoBotFailure({
        error: denied,
        hostLabel: host,
        connection: connection({ phase: "backoff" }),
      }),
    ).toMatchObject({ cause: "not-permitted", retry: null });
  });

  it("keeps the re-pair step when access was revoked during a lost write", () => {
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        replyLost: true,
        connection: connection({
          phase: "blocked",
          lastFailure: new ConnectionBlockedError({
            reason: "authentication",
            detail: "Session revoked.",
            hop: "relay",
            failureCause: "session_revoked",
          }),
        }),
      }),
    ).toEqual({
      cause: "access-revoked",
      description:
        "This device's access to Mac mini was revoked. Approve or pair it again on Mac mini. The change may not have saved.",
      retry: null,
    });
  });

  it("offers a resend when the reply was lost on a live connection", () => {
    expect(
      nukoBotFailure({
        error: new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "socket closed",
            cause: new Error("socket closed"),
          }),
        }),
        hostLabel: host,
        replyLost: true,
        connection: connection({ phase: "connected" }),
      }),
    ).toMatchObject({ cause: "reply-lost", retry: "resend" });
  });

  it("keeps a lost reply's unknown outcome while the host reconnects", () => {
    expect(
      nukoBotFailure({
        error: notConnected,
        hostLabel: host,
        replyLost: true,
        connection: connection({ phase: "backoff" }),
      }),
    ).toEqual({
      cause: "reply-lost",
      description:
        "The connection to Mac mini dropped before it answered. The change may not have saved.",
      retry: "reconnect",
    });
  });

  it("names a host this app no longer has", () => {
    expect(
      nukoBotFailure({
        error: new EnvironmentNotRegisteredError({ environmentId }),
        hostLabel: host,
      }),
    ).toMatchObject({ cause: "host-removed", retry: null });
  });
});

describe("nukoBotHostUnreachable", () => {
  it("says nothing while the host is connected or still on its first attempt", () => {
    expect(
      nukoBotHostUnreachable({ hostLabel: host, connection: connection({ phase: "connected" }) }),
    ).toBeNull();
    expect(
      nukoBotHostUnreachable({ hostLabel: host, connection: connection({ phase: "connecting" }) }),
    ).toBeNull();
  });

  it("names why a host that keeps failing can't be reached", () => {
    expect(
      nukoBotHostUnreachable({
        hostLabel: host,
        connection: connection({ phase: "backoff", network: "offline" }),
      }),
    ).toMatchObject({ cause: "device-offline" });
  });
});
