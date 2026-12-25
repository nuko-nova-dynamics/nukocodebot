import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const MAX_DEVICE_LABEL_LENGTH = 160;
const VIA_SEPARATOR = " · via ";

const GENERIC_CLIENT_LABELS = new Set([
  "nuko",
  "nuko desktop",
  "nuko web",
  "nuko mobile",
  "t3 code",
  "t3 code desktop",
  "t3 code web",
  "t3 code mobile",
  "t3 code client",
  "link",
  "desktop",
  "web",
  "mobile",
]);

export interface NukoSessionDeviceMeta {
  readonly label: string | null;
  readonly deviceType: string | null;
  readonly os: string | null;
  readonly browser: string | null;
}

export interface NukoSenderDeviceInput {
  readonly sessionSubject?: string | undefined;
  readonly sessionMeta?: NukoSessionDeviceMeta | null | undefined;
  readonly analyticsProps?: Readonly<Record<string, unknown>> | undefined;
  readonly environmentLabel?: string | null | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
}

function sanitizePart(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f[\]$]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned === "") return undefined;
  return cleaned.slice(0, 120);
}

function knownToken(value: unknown): string | undefined {
  const cleaned = sanitizePart(value);
  if (cleaned === undefined) return undefined;
  const lower = cleaned.toLowerCase();
  if (lower === "unknown" || lower === "other") return undefined;
  return cleaned;
}

function splitViaLabel(label: string | undefined): {
  readonly baseLabel: string | undefined;
  readonly via: string | undefined;
} {
  if (label === undefined) return { baseLabel: undefined, via: undefined };
  const idx = label.indexOf(VIA_SEPARATOR);
  if (idx === -1) return { baseLabel: label, via: undefined };
  return {
    baseLabel: sanitizePart(label.slice(0, idx)),
    via: sanitizePart(label.slice(idx + VIA_SEPARATOR.length)),
  };
}

function isGenericLabel(label: string | undefined): boolean {
  return label === undefined || GENERIC_CLIENT_LABELS.has(label.toLowerCase());
}

function desktopAppName(os: string | undefined, hostHint: string | undefined): string {
  const lowerOs = os?.toLowerCase();
  if (lowerOs === "macos" || lowerOs === "darwin") return "Mac app";
  if (lowerOs === "windows") return "Windows app";
  if (lowerOs === "linux") return "Linux app";
  if (hostHint !== undefined && /\bmac(?:book|os)?\b/iu.test(hostHint)) return "Mac app";
  return "Desktop app";
}

function clampDeviceLabel(value: string): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f[\]$]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned === "") return "unknown";
  return cleaned.slice(0, MAX_DEVICE_LABEL_LENGTH);
}

/**
 * Formats a human-readable device label from already-stored session metadata, live socket client
 * hints, and the server's environment label. Never uses unstored identifiers like IPs or locations.
 */
export function formatNukoSenderDevice(input: NukoSenderDeviceInput): string {
  const analytics = input.analyticsProps ?? {};
  const surface = knownToken(analytics.surface)?.toLowerCase();
  const os = knownToken(analytics.clientOs) ?? knownToken(input.sessionMeta?.os);
  const deviceType =
    knownToken(analytics.clientDeviceType)?.toLowerCase() ??
    knownToken(input.sessionMeta?.deviceType)?.toLowerCase();
  const browser = knownToken(analytics.clientBrowser) ?? knownToken(input.sessionMeta?.browser);
  const deviceModel = knownToken(analytics.clientDeviceModel);
  const envLabel = sanitizePart(input.environmentLabel);
  const rawLabel = sanitizePart(input.sessionMeta?.label);
  const { baseLabel, via } = splitViaLabel(rawLabel);
  const lowerBase = baseLabel?.toLowerCase();
  const customBase = isGenericLabel(baseLabel) ? undefined : baseLabel;

  const isMobile =
    surface === "mobile" ||
    input.creationSource === "mobile" ||
    lowerBase === "nuko mobile" ||
    lowerBase === "t3 code mobile" ||
    (surface === undefined && (os === "iOS" || os === "Android") && browser === undefined);

  if (isMobile) {
    let appName = "mobile app";
    if (os === "iOS") {
      const isTablet =
        deviceType === "tablet" || (deviceModel !== undefined && /ipad/iu.test(deviceModel));
      appName = isTablet ? "iPad app" : "iPhone app";
    } else if (os === "Android") {
      appName = deviceType === "tablet" ? "Android tablet app" : "Android app";
    }
    const qualifiers: Array<string> = [];
    if (customBase !== undefined) qualifiers.push(customBase);
    if (via !== undefined) qualifiers.push(`via ${via}`);
    return clampDeviceLabel(
      qualifiers.length > 0 ? `${appName} (${qualifiers.join(", ")})` : appName,
    );
  }

  const isDesktop =
    surface === "desktop" ||
    input.sessionSubject === "desktop-bootstrap" ||
    lowerBase === "nuko desktop" ||
    lowerBase === "t3 code desktop";

  if (isDesktop) {
    // Only use `on <host>` when the device itself is known (local desktop-bootstrap or explicit
    // custom paired-device label). `· via <env>` names the environment that arranged pairing.
    const knownHost =
      customBase ?? (input.sessionSubject === "desktop-bootstrap" ? envLabel : undefined);
    const appName = desktopAppName(os, knownHost);
    const base = knownHost !== undefined ? `${appName} on ${knownHost}` : appName;
    return clampDeviceLabel(via !== undefined ? `${base} (via ${via})` : base);
  }

  const isWeb =
    surface === "web" ||
    lowerBase === "nuko web" ||
    lowerBase === "t3 code web" ||
    browser !== undefined;

  if (isWeb) {
    const details: Array<string> = [];
    if (browser !== undefined && os !== undefined) {
      details.push(`${browser} on ${os}`);
    } else if (browser !== undefined) {
      details.push(browser);
    } else if (os !== undefined) {
      details.push(os);
    }
    if (customBase !== undefined) {
      details.push(customBase);
    } else if (via !== undefined) {
      details.push(`via ${via}`);
    }
    return clampDeviceLabel(
      details.length > 0 ? `web browser (${details.join(", ")})` : "web browser",
    );
  }

  if (customBase !== undefined) {
    return clampDeviceLabel(via !== undefined ? `${customBase} (via ${via})` : customBase);
  }
  if (via !== undefined) {
    return clampDeviceLabel(`linked machine (${via})`);
  }
  return "unknown";
}

/** Single-line context note appended to the owner's Bot turn prompts. */
export function nukoFormatSenderDeviceContext(device: string | undefined): string {
  const label = device === undefined ? "unknown" : clampDeviceLabel(device);
  return `[Message context: sent from: ${label}]`;
}

/**
 * Reads only non-sensitive stored client metadata (`client_label`, `client_device_type`,
 * `client_os`, `client_browser`) for `sessionId`. Never reads `client_ip_address` or user-agent.
 */
export const readNukoSessionDeviceMeta = (
  sql: SqlClient.SqlClient,
  sessionId: AuthSessionId,
): Effect.Effect<NukoSessionDeviceMeta | null> =>
  Effect.suspend(
    () =>
      sql<{
        readonly label: string | null;
        readonly deviceType: string | null;
        readonly os: string | null;
        readonly browser: string | null;
      }>`
      SELECT
        client_label AS "label",
        client_device_type AS "deviceType",
        client_os AS "os",
        client_browser AS "browser"
      FROM auth_sessions
      WHERE session_id = ${sessionId}
      LIMIT 1
    `,
  ).pipe(
    Effect.map((rows) => rows[0] ?? null),
    Effect.orElseSucceed(() => null),
    Effect.catchDefect(() => Effect.succeed(null)),
  );

/** Resolves a per-socket sender-device resolver once when a WebSocket RPC session opens. */
export const resolveNukoSessionDevice = Effect.fnUntraced(function* (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly session: Pick<EnvironmentAuth.AuthenticatedSession, "sessionId" | "subject">;
  readonly analyticsProps: Readonly<Record<string, unknown>>;
  readonly serverEnvironment: Pick<ServerEnvironment.ServerEnvironment["Service"], "getDescriptor">;
}) {
  const sessionMeta = yield* readNukoSessionDeviceMeta(deps.sql, deps.session.sessionId);
  const environmentLabel = yield* Effect.suspend(() => deps.serverEnvironment.getDescriptor).pipe(
    Effect.map((descriptor) => descriptor.label),
    Effect.orElseSucceed(() => null),
    Effect.catchDefect(() => Effect.succeed(null)),
  );
  return (creationSource?: OrchestrationV2CreationSource): string =>
    formatNukoSenderDevice({
      sessionSubject: deps.session.subject,
      sessionMeta,
      analyticsProps: deps.analyticsProps,
      environmentLabel,
      creationSource,
    });
});

/** Stamps `nukoSenderDevice` onto user `message.dispatch` commands after provenance stripping. */
export function nukoStampCommandSenderDevice<C extends OrchestrationV2Command>(
  command: C,
  resolveDevice: (creationSource?: OrchestrationV2CreationSource) => string,
): C {
  if (command.type !== "message.dispatch") return command;
  return {
    ...command,
    nukoSenderDevice: resolveDevice(command.creationSource),
  };
}
