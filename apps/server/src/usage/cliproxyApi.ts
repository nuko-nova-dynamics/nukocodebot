import {
  ProviderDriverKind,
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthFile = Schema.Struct({
  id: Schema.String,
  auth_index: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
  // nuko: the quota headers of the account's last real response, which the hub records itself.
  // Read leniently so an unexpected shape costs only this shortcut, never the account list.
  quota: Schema.optional(Schema.Unknown),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({
  status_code: Schema.Number,
  body: Schema.String,
  // nuko: upstream response headers, read for Retry-After.
  header: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Extra CAs can fix untrusted chains; expiry/hostname failures report codes only.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// fetch wraps Node error codes in generic TypeErrors.
const nodeErrorCode = (cause: unknown) => {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
};

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
  /**
   * nuko: a fresh record stands in for the upstream read. Off when the read also fetches data the
   * headers lack (Codex reset credits), so the reader still reads on its interval.
   */
  readonly recordReplacesRead?: boolean;
  /** nuko: builds a reading from the quota headers the hub recorded, without an upstream call. */
  readonly passive?: (input: {
    readonly account: AuthFile;
    readonly signals: ReadonlyMap<string, string>;
    readonly checkedAt: string;
    readonly nowMs: number;
  }) => HubReading | undefined;
}

// nuko: Anthropic throttles its usage endpoint per account, and every environment polling it
// kept Julio's accounts at HTTP 429. One environment reads upstream, at most once per account per
// interval, and backs off on a 429; the others use the quota headers the hub saw on real traffic.
const UPSTREAM_READ_INTERVAL_MS = 30 * 60_000;
const RATE_LIMIT_BACKOFF_BASE_MS = 15 * 60_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 4 * 60 * 60_000;
const RETRY_AFTER_MAX_MS = 24 * 60 * 60_000;

/** nuko: the hub's record of the account's last real response: when, and its quota headers. */
function observedQuota(account: AuthFile) {
  const quota = account.quota;
  if (typeof quota !== "object" || quota === null) return undefined;
  const { observed_at: observedAt, signals } = quota as Record<string, unknown>;
  if (typeof observedAt !== "string" || typeof signals !== "object" || signals === null) {
    return undefined;
  }
  const observedAtMs = Date.parse(observedAt);
  if (!Number.isFinite(observedAtMs)) return undefined;
  const lower = new Map<string, string>();
  for (const [key, value] of Object.entries(signals)) {
    if (typeof value === "string" && value.trim()) lower.set(key.toLowerCase(), value.trim());
  }
  return lower.size > 0 ? { observedAtMs, signals: lower } : undefined;
}

function signalNumber(signals: ReadonlyMap<string, string>, key: string) {
  const value = signals.get(key);
  const parsed = value === undefined ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** nuko: Retry-After as delay seconds or an HTTP date; only a positive delay counts. */
function retryAfterMs(header: Readonly<Record<string, unknown>> | null | undefined, nowMs: number) {
  const entry = Object.entries(header ?? {}).find(([key]) => key.toLowerCase() === "retry-after");
  const raw = Array.isArray(entry?.[1]) ? entry[1][0] : entry?.[1];
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const value = raw.trim();
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - nowMs;
  return Number.isFinite(delay) && delay > 0 ? Math.min(delay, RETRY_AFTER_MAX_MS) : undefined;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [usage, available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(Effect.flatMap(decodeCodexUsage)),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt: window.reset_at ?? null,
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
  // nuko: the same windows from the X-Codex-* headers of the account's last response.
  passive: ({ account, signals, checkedAt, nowMs }) => {
    const toWindow = (slot: "primary" | "secondary") => {
      const usedPercent = signalNumber(signals, `x-codex-${slot}-used-percent`);
      if (usedPercent === undefined) return null;
      const resetAt = signalNumber(signals, `x-codex-${slot}-reset-at`);
      const windowDurationMins = signalNumber(signals, `x-codex-${slot}-window-minutes`);
      // A window that reset after the observation starts over.
      const elapsed = resetAt !== undefined && resetAt * 1000 <= nowMs;
      return {
        usedPercent: elapsed ? 0 : usedPercent,
        resetsAt: elapsed ? null : (resetAt ?? null),
        ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      };
    };
    const primary = toWindow("primary");
    const secondary = toWindow("secondary");
    if (!primary && !secondary) return undefined;
    const planType =
      signals.get("x-codex-plan-type") ??
      account.id_token?.plan_type ??
      account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: codexRateLimitsToLimits({
        checkedAt,
        snapshot: { planType: planType ?? null, primary, secondary },
      }),
    };
  },
};

const GROK_CLI_VERSION = "1.0.77";

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeClaudeUsage(
          yield* call("https://api.anthropic.com/api/oauth/usage"),
        );
        const model_scoped = (usage.limits ?? []).flatMap((limit) =>
          limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
            ? [
                {
                  display_name: limit.scope.model.display_name,
                  utilization: limit.percent,
                  resets_at: limit.resets_at ?? null,
                },
              ]
            : [],
        );
        const rateLimits = {
          five_hour: usage.five_hour ?? null,
          seven_day: usage.seven_day ?? null,
          model_scoped,
          spend: usage.spend,
          extra_usage: usage.extra_usage ?? null,
        };
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: { rate_limits_available: true, rate_limits: rateLimits },
          }).limits,
        };
      }),
      recordReplacesRead: true,
      // nuko: the session and weekly windows from the anthropic-ratelimit-unified-* headers of the
      // account's last response; utilization there is a fraction and the reset is epoch seconds.
      passive: ({ account, signals, checkedAt, nowMs }) => {
        const toWindow = (window: "5h" | "7d") => {
          const utilization = signalNumber(
            signals,
            `anthropic-ratelimit-unified-${window}-utilization`,
          );
          const reset = signalNumber(signals, `anthropic-ratelimit-unified-${window}-reset`);
          if (utilization === undefined || reset === undefined) return null;
          // A window that reset after the observation starts over.
          return reset * 1000 <= nowMs
            ? { utilization: 0, resets_at: null }
            : {
                utilization: utilization * 100,
                resets_at: DateTime.formatIso(DateTime.makeUnsafe(reset * 1000)),
              };
        };
        const fiveHour = toWindow("5h");
        const sevenDay = toWindow("7d");
        if (!fiveHour && !sevenDay) return undefined;
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: {
              rate_limits_available: true,
              rate_limits: { five_hour: fiveHour, seven_day: sevenDay },
            },
          }).limits,
        };
      },
    },
  ],
  [
    "xai",
    {
      driver: ProviderDriverKind.make("grok"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

/** nuko: how a read may reach the provider through the hub's api-call. */
export interface CliproxyReadOptions {
  /** Read usage from the provider; off leaves only the quota headers the hub recorded. */
  readonly upstream?: boolean;
  /** Reads this account from the provider now, past its interval and backoff (after a redemption). */
  readonly refreshAccountId?: string;
}

interface UpstreamGate {
  /** No upstream read before this time. */
  readonly nextReadAt: number;
  /** Consecutive 429s since the last successful read. */
  readonly rateLimited: number;
  /** When the last successful upstream read (or redemption) ran; older hub records are ignored. */
  readonly readAt: number;
  /** Reset credits from the last upstream read, kept on readings built from hub records. */
  readonly credits?: UsageLimitSourceAccount["usageLimits"]["resetCredits"];
}

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  // nuko: per hub and account; lives as long as the API, so a restart reads each account once.
  const gates = new Map<string, UpstreamGate>();
  const gateKey = (hub: CliproxyHub, account: AuthFile) =>
    JSON.stringify([hub.url, account.id, account.email ?? null]);

  const management = Effect.fn("CliproxyApi.management")(function* (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
  ) {
    const url = yield* Effect.try({
      try: () => {
        const base = new URL(hub.url);
        // Users often paste the hub's web panel URL, which ends in management.html.
        base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
        return new URL(`v0/management/${path}`, base).toString();
      },
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });
    const request = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    const response = yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (error) => new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
        ),
      );
    return response;
  });

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const response = yield* management(hub, "auth-files");
    return (yield* decodeAuthFiles(response)).files;
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: CliproxyHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `auth-files/models?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
    onRateLimited?: (respondedAtMs: number, retryAfterMs: number | undefined) => void,
  ) {
    const raw = yield* management(hub, "api-call", {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code === 429 && onRateLimited) {
      const respondedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      onRateLimited(respondedAtMs, retryAfterMs(response.header, respondedAtMs));
    }
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new UsageLimitSourceError({
        detail: `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    provider: HubProvider,
    options: CliproxyReadOptions,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const unread = (message: string) => ({
      id: account.id,
      driver: provider.driver,
      ...listedIdentity(account),
      // A probeFailed reading lets the caller keep this account's last good reading.
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message }),
    });
    const key = gateKey(hub, account);
    const gate = gates.get(key);
    // nuko: a reading from the hub's record is stamped with when the hub saw it, so its age shows
    // and a fresher upstream reading from another environment wins the client-side merge. A record
    // older than this environment's last upstream read or redemption is ignored.
    const observed = provider.passive ? observedQuota(account) : undefined;
    const recorded =
      observed && observed.observedAtMs > (gate?.readAt ?? 0)
        ? provider.passive?.({
            account,
            signals: observed.signals,
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(observed.observedAtMs)),
            nowMs,
          })
        : undefined;
    const passive =
      observed && recorded
        ? {
            at: observed.observedAtMs,
            account: {
              id: account.id,
              driver: provider.driver,
              ...recorded,
              ...(gate?.credits
                ? { usageLimits: { ...recorded.usageLimits, resetCredits: gate.credits } }
                : {}),
            },
          }
        : undefined;
    const refresh = options.refreshAccountId === account.id;
    if (
      !refresh &&
      provider.recordReplacesRead &&
      passive &&
      nowMs - passive.at < UPSTREAM_READ_INTERVAL_MS
    ) {
      return passive.account;
    }
    // Providers whose quota the hub does not record (Grok) keep reading on every environment.
    if (!refresh && options.upstream === false && provider.passive) {
      return (
        passive?.account ??
        unread(
          "Another environment reads this account's usage, and the hub has no newer quota recorded for it.",
        )
      );
    }
    if (!refresh && gate && nowMs < gate.nextReadAt) {
      return (
        passive?.account ??
        unread(
          gate.rateLimited > 0
            ? "The provider is rate limiting usage reads; this account is read again later."
            : "This account's usage was read recently.",
        )
      );
    }
    // Any attempt, failed or not, holds the next one back a full interval; a 429 can extend it.
    const rateLimitedBefore = gate?.rateLimited ?? 0;
    gates.set(key, {
      ...gate,
      nextReadAt: nowMs + UPSTREAM_READ_INTERVAL_MS,
      rateLimited: rateLimitedBefore,
      readAt: gate?.readAt ?? 0,
    });
    let limitedUntil: number | undefined;
    const call: HubCall = (url, data) =>
      apiCall(hub, account, provider.header(account), url, data, (respondedAtMs, retryAfter) => {
        const backoff = Math.min(
          RATE_LIMIT_BACKOFF_BASE_MS * 2 ** rateLimitedBefore,
          RATE_LIMIT_BACKOFF_MAX_MS,
        );
        limitedUntil = Math.max(limitedUntil ?? 0, respondedAtMs + (retryAfter ?? backoff));
      });
    const reading = yield* provider.read({ account, call, checkedAt }).pipe(Effect.result);
    if (reading._tag === "Success") {
      const credits = reading.success.usageLimits.resetCredits;
      gates.set(key, {
        nextReadAt: nowMs + UPSTREAM_READ_INTERVAL_MS,
        rateLimited: 0,
        readAt: nowMs,
        ...(credits ? { credits } : {}),
      });
      return { id: account.id, driver: provider.driver, ...reading.success };
    }
    if (limitedUntil !== undefined) {
      const current = gates.get(key);
      gates.set(key, {
        ...current,
        nextReadAt: limitedUntil,
        rateLimited: rateLimitedBefore + 1,
        readAt: current?.readAt ?? 0,
      });
    }
    if (passive) return passive.account;
    const error = reading.failure;
    // Source-error details are already credential-free (status codes only).
    return unread(
      isUsageLimitSourceError(error)
        ? error.detail
        : "The hub could not read this account's usage.",
    );
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
    options: CliproxyReadOptions = {},
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const accounts = yield* authFiles(hub).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const readable = accounts.flatMap((account) => {
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider && !account.disabled ? [{ account, provider }] : [];
    });
    const unreadProviders = [
      ...new Set(
        accounts.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const [readings, models] = yield* Effect.all(
      [
        Effect.forEach(
          readable,
          ({ account, provider }) => readAccount(hub, account, provider, options),
          {
            concurrency: 16,
          },
        ),
        Effect.forEach(
          readable,
          ({ account }) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 2 },
    );
    return {
      accounts: readings.map((reading, index) => {
        const listed = models[index];
        return listed && Option.isSome(listed) ? { ...reading, models: listed.value } : reading;
      }),
      unreadProviders,
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      // nuko: hub records from before the redemption no longer describe the account.
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      gates.set(gateKey(hub, account), { nextReadAt: 0, rateLimited: 0, readAt: now });
      const cleared = yield* management(hub, "reset-quota", {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  return { readAccounts, consume };
});
