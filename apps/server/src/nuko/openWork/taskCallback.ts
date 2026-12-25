import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { loadUndici } from "../../outboundHttp.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";

export const OPEN_WORK_TASK_CALLBACK_PATH = "/api/nuko/open-work/task-callback";
export const OPEN_WORK_TASK_CALLBACK_HEADER = "x-nuko-open-work-callback";
export const OPEN_WORK_TASK_BRIDGE_PATH = "/api/nuko/open-work/task-bridge";
export const OPEN_WORK_TASK_BRIDGE_REPLY_PATH = "/api/nuko/open-work/task-bridge/reply";

export const OPEN_WORK_TASK_RETURN_TOOLS = new Set([
  "t3_bot_open_work_task_claim",
  "t3_bot_open_work_task_claim_update",
  "t3_bot_open_work_task_manage",
]);

const OPEN_WORK_TASK_CALLBACK_CARRIER_TOOLS = new Set([
  "t3_thread_launch",
  "delegate_task",
  "t3_thread_send",
]);

const CALLBACK_SIGNING_SECRET_NAME = "nuko-open-work-task-callback-secret";
const CALLBACK_STORED_SECRET_PREFIX = "nuko-ow-cb-";
const CALLBACK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CALLBACK_MAX_URLS = 4;
const CALLBACK_HEADER_MAX_LENGTH = 4_096;
const ORIGIN_IDENTITY_CACHE_TTL_MS = 5 * 60 * 1000;
const ORIGIN_IDENTITY_CACHE_MAX_ENTRIES = 256;
const ORIGIN_CONNECTION_KEEP_ALIVE_MS = 90_000;
const BRIDGE_DEFAULT_POLL_MS = 10_000;
const BRIDGE_MAX_POLL_MS = 12_000;
const BRIDGE_LEAD_ACTIVE_WINDOW_MS = 30_000;
const BRIDGE_PICKUP_GRACE_MS = 1_500;
const BRIDGE_REQUEST_TIMEOUT_MS = 20_000;
// Exceeds the maximum 60-minute task lease so an active worker never loses the bridge mid-lease.
export const BRIDGE_PUMP_IDLE_MS = 70 * 60 * 1000;
const BRIDGE_PUMP_MAX_ERRORS = 3;
const BRIDGE_PUMP_MAX_BACKOFF_SECONDS = 30;

const noRedirects = Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" });
const withCallbackRequestInit = (dispatcher?: unknown) =>
  dispatcher === undefined
    ? noRedirects
    : Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "manual",
        dispatcher,
      } as RequestInit);

const ReturnToolNameSchema = Schema.Literals([
  "t3_bot_open_work_task_claim",
  "t3_bot_open_work_task_claim_update",
  "t3_bot_open_work_task_manage",
]);
export type OpenWorkTaskReturnToolName = typeof ReturnToolNameSchema.Type;

const CallbackTokenPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  originEnv: EnvironmentId,
  workerEnv: EnvironmentId,
  label: Schema.String.check(Schema.isMaxLength(200)),
  gen: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  exp: Schema.Int,
});
export type CallbackTokenPayload = typeof CallbackTokenPayloadSchema.Type;
const encodeTokenPayloadJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(CallbackTokenPayloadSchema),
);
const decodeTokenPayloadJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(CallbackTokenPayloadSchema),
);

const StoredCallbackSchema = Schema.Struct({
  urls: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CALLBACK_MAX_URLS),
  ),
  token: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
});
type StoredCallback = typeof StoredCallbackSchema.Type;
const encodeStoredCallbackJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(StoredCallbackSchema),
);
const decodeStoredCallbackJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredCallbackSchema),
);

const CallbackSenderSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String.check(Schema.isMaxLength(256)),
});

export const CallbackRequestBodySchema = Schema.Struct({
  tool: ReturnToolNameSchema,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
  sender: CallbackSenderSchema,
});
export type CallbackRequestBody = typeof CallbackRequestBodySchema.Type;
const encodeCallbackRequestJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(CallbackRequestBodySchema),
);
const decodeCallbackRequestBody = Schema.decodeUnknownOption(CallbackRequestBodySchema);

const CallbackFailureSchema = Schema.Struct({
  code: OrchestratorMcpFailure.fields.code,
  message: Schema.String,
});

const CallbackResponseBodySchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    failure: CallbackFailureSchema,
  }),
]);
type CallbackResponseBody = typeof CallbackResponseBodySchema.Type;
const decodeCallbackResponseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(CallbackResponseBodySchema),
);

const BridgeQueuedRequestSchema = Schema.Struct({
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  tool: ReturnToolNameSchema,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
  sender: CallbackSenderSchema,
});
export type OpenWorkTaskBridgeRequest = typeof BridgeQueuedRequestSchema.Type;

const BridgePollResponseSchema = Schema.Struct({
  requests: Schema.Array(BridgeQueuedRequestSchema),
});
const decodeBridgePollResponseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(BridgePollResponseSchema),
);

export const BridgeReplyBodySchema = Schema.Union([
  Schema.Struct({
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    ok: Schema.Literal(false),
    failure: CallbackFailureSchema,
  }),
]);
export type OpenWorkTaskBridgeReply = typeof BridgeReplyBodySchema.Type;
const encodeBridgeReplyJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(BridgeReplyBodySchema),
);
export const decodeBridgeReplyBody = Schema.decodeUnknownOption(BridgeReplyBodySchema);

const EnvironmentDescriptorProbeSchema = Schema.Struct({
  environmentId: EnvironmentId,
});
const decodeEnvironmentProbe = Schema.decodeUnknownOption(
  Schema.fromJsonString(EnvironmentDescriptorProbeSchema),
);

const cachedSuccessDecoders = new WeakMap<
  Schema.Decoder<unknown>,
  (value: unknown) => Effect.Effect<unknown, Schema.SchemaError>
>();

const decodeCallbackSuccess = <A>(
  schema: Schema.Decoder<A>,
  value: unknown,
): Effect.Effect<A, Schema.SchemaError> => {
  let decode = cachedSuccessDecoders.get(schema);
  if (decode === undefined) {
    decode = Schema.decodeUnknownEffect(schema);
    cachedSuccessDecoders.set(schema, decode);
  }
  return decode(value) as Effect.Effect<A, Schema.SchemaError>;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Executes local open-work task return tools on the origin lead without importing `tool.ts`. */
export class OpenWorkTaskReturnExecutor extends Context.Service<
  OpenWorkTaskReturnExecutor,
  {
    readonly execute: (input: {
      readonly callerId: string;
      readonly machine: string | null;
      readonly tool: OpenWorkTaskReturnToolName;
      readonly arguments: Record<string, unknown>;
    }) => Effect.Effect<unknown, OrchestratorMcpFailure>;
    readonly hasActiveTasks?: () => Effect.Effect<boolean>;
  }
>()("t3/nuko/openWork/taskCallback/OpenWorkTaskReturnExecutor") {}

/** Enforces PeerLinks transport policy: plain HTTP is allowed only on loopback or tailnet hosts. */
export const normalizeCallbackOrigin = (raw: string): string | undefined => {
  const parsed = URL.parse(raw.trim());
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return undefined;
  }
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return undefined;
  }
  return parsed.origin;
};

const importHmacKey = (secret: Uint8Array, usage: "sign" | "verify") =>
  Effect.promise(() =>
    globalThis.crypto.subtle.importKey(
      "raw",
      Uint8Array.from(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      [usage],
    ),
  );

const signCallbackToken = Effect.fn("Nuko.signOpenWorkTaskCallbackToken")(function* (
  secret: Uint8Array,
  payload: CallbackTokenPayload,
) {
  const payloadB64 = Base64Url.encode(textEncoder.encode(encodeTokenPayloadJson(payload)));
  const key = yield* importHmacKey(secret, "sign");
  const sig = yield* Effect.promise(() =>
    globalThis.crypto.subtle.sign("HMAC", key, textEncoder.encode(payloadB64)),
  );
  return `${payloadB64}.${Base64Url.encode(new Uint8Array(sig))}`;
});

const verifyCallbackToken = Effect.fn("Nuko.verifyOpenWorkTaskCallbackToken")(function* (
  secret: Uint8Array,
  token: string,
): Effect.fn.Return<CallbackTokenPayload | undefined> {
  const parts = token.split(".");
  if (parts.length !== 2) return undefined;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return undefined;
  const sigDecoded = Base64Url.decode(sigB64);
  const payloadDecoded = Base64Url.decode(payloadB64);
  if (Result.isFailure(sigDecoded) || Result.isFailure(payloadDecoded)) return undefined;
  const sigBytes = sigDecoded.success;
  const payloadText = textDecoder.decode(payloadDecoded.success);
  const key = yield* importHmacKey(secret, "verify");
  const valid = yield* Effect.promise(() =>
    globalThis.crypto.subtle.verify(
      "HMAC",
      key,
      Uint8Array.from(sigBytes),
      textEncoder.encode(payloadB64),
    ),
  );
  if (!valid) return undefined;
  return Option.getOrUndefined(decodeTokenPayloadJson(payloadText));
});

const callbackSecretName = Effect.fn("Nuko.openWorkTaskCallbackSecretName")(function* (
  originEnvironmentId: EnvironmentId,
  sessionId: string,
) {
  const digest = yield* Effect.promise(() =>
    globalThis.crypto.subtle.digest(
      "SHA-256",
      textEncoder.encode(`${originEnvironmentId}\n${sessionId}`),
    ),
  );
  return `${CALLBACK_STORED_SECRET_PREFIX}${Hex.encode(new Uint8Array(digest)).slice(0, 32)}`;
});

const collectOriginUrls = Effect.fn("Nuko.collectOpenWorkCallbackUrls")(function* (
  directEndpoints: DirectEndpoints.DirectEndpoints["Service"] | undefined,
  requestOrigin: string | undefined,
) {
  const direct =
    directEndpoints !== undefined
      ? yield* directEndpoints.resolveAvailable().pipe(Effect.orElseSucceed(() => []))
      : [];
  const ranked: Array<{ readonly rank: number; readonly origin: string }> = [];
  for (const endpoint of direct) {
    const origin = normalizeCallbackOrigin(endpoint.httpBaseUrl);
    if (origin === undefined) continue;
    const rank =
      endpoint.kind === "tailnet"
        ? origin.startsWith("https://")
          ? 0
          : 1
        : endpoint.kind === "lan"
          ? 3
          : 4;
    ranked.push({ rank, origin });
  }
  if (requestOrigin !== undefined) {
    const origin = normalizeCallbackOrigin(requestOrigin);
    if (origin !== undefined) ranked.push({ rank: 2, origin });
  }
  ranked.sort((left, right) => left.rank - right.rank);
  const seen = new Set<string>();
  const urls: Array<string> = [];
  for (const entry of ranked) {
    if (seen.has(entry.origin)) continue;
    seen.add(entry.origin);
    urls.push(entry.origin);
    if (urls.length >= CALLBACK_MAX_URLS) break;
  }
  return urls;
});

/** Mints a scoped, origin-only task callback header bound to the current link generation. */
export const mintOpenWorkTaskCallbackHeader = Effect.fn("Nuko.mintOpenWorkTaskCallbackHeader")(
  function* (input: {
    readonly tool: string;
    readonly link: PeerLink;
    readonly linkGeneration?: string | undefined;
    readonly originEnvironmentId: EnvironmentId;
    readonly requestOrigin?: string | undefined;
    readonly secrets?: ServerSecretStore.ServerSecretStore["Service"] | undefined;
    readonly directEndpoints?: DirectEndpoints.DirectEndpoints["Service"] | undefined;
  }): Effect.fn.Return<Readonly<Record<string, string>>> {
    if (
      !OPEN_WORK_TASK_CALLBACK_CARRIER_TOOLS.has(input.tool) ||
      input.link.access === "read-only" ||
      input.secrets === undefined
    ) {
      return {};
    }
    const urls = yield* collectOriginUrls(input.directEndpoints, input.requestOrigin);
    if (urls.length === 0) return {};
    const nowMs = yield* Clock.currentTimeMillis;
    const exp = Math.min(nowMs + CALLBACK_TTL_MS, DateTime.toEpochMillis(input.link.expiresAt));
    if (exp <= nowMs) return {};
    const secret = yield* input.secrets
      .getOrCreateRandom(CALLBACK_SIGNING_SECRET_NAME, 32)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (secret === undefined) return {};
    const gen = input.linkGeneration ?? DateTime.formatIso(input.link.linkedAt);
    const token = yield* signCallbackToken(secret, {
      v: 1,
      originEnv: input.originEnvironmentId,
      workerEnv: input.link.environmentId,
      label: input.link.label.slice(0, 200),
      gen,
      exp,
    });
    const encoded = Base64Url.encode(textEncoder.encode(encodeStoredCallbackJson({ urls, token })));
    return { [OPEN_WORK_TASK_CALLBACK_HEADER]: encoded };
  },
);

/** Persists a lead's scoped task callback credential on the worker server (never in thread state). */
export const recordIncomingOpenWorkTaskCallback = Effect.fn(
  "Nuko.recordIncomingOpenWorkTaskCallback",
)(function* (input: {
  readonly header: string | undefined;
  readonly originEnvironmentId: EnvironmentId;
  readonly sessionId: string;
  readonly secrets?: ServerSecretStore.ServerSecretStore["Service"] | undefined;
}) {
  if (input.header === undefined || input.secrets === undefined) return;
  const trimmed = input.header.trim();
  if (trimmed.length === 0 || trimmed.length > CALLBACK_HEADER_MAX_LENGTH) return;
  const decodedBytes = Base64Url.decode(trimmed);
  if (Result.isFailure(decodedBytes)) return;
  const parsed = decodeStoredCallbackJson(textDecoder.decode(decodedBytes.success));
  if (Option.isNone(parsed)) return;
  const urls = Array.from(
    new Set(
      parsed.value.urls
        .map(normalizeCallbackOrigin)
        .filter((origin): origin is string => origin !== undefined),
    ),
  ).slice(0, CALLBACK_MAX_URLS);
  if (urls.length === 0) return;
  const name = yield* callbackSecretName(input.originEnvironmentId, input.sessionId);
  const payload = textEncoder.encode(encodeStoredCallbackJson({ urls, token: parsed.value.token }));
  yield* input.secrets.set(name, payload).pipe(Effect.ignore);
});

const readStoredCallback = Effect.fn("Nuko.readStoredOpenWorkTaskCallback")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"] | undefined,
  originEnvironmentId: EnvironmentId,
  sessionId: string,
): Effect.fn.Return<StoredCallback | undefined> {
  if (secrets === undefined) return undefined;
  const name = yield* callbackSecretName(originEnvironmentId, sessionId);
  const raw = yield* secrets.get(name).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
  if (Option.isNone(raw)) return undefined;
  return Option.getOrUndefined(decodeStoredCallbackJson(textDecoder.decode(raw.value)));
});

const probeOriginIdentity = Effect.fn("Nuko.probeOpenWorkCallbackOrigin")(function* (
  httpClient: HttpClient.HttpClient,
  url: string,
  expectedEnvironmentId: EnvironmentId,
  dispatcher?: unknown,
) {
  return yield* httpClient
    .execute(
      HttpClientRequest.get(`${url}/.well-known/t3/environment`).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
      ),
    )
    .pipe(
      withCallbackRequestInit(dispatcher),
      Effect.flatMap((response) => (response.status === 200 ? response.text : Effect.succeed(""))),
      Effect.map((text) => {
        const descriptor = decodeEnvironmentProbe(text);
        return (
          Option.isSome(descriptor) && descriptor.value.environmentId === expectedEnvironmentId
        );
      }),
      Effect.timeoutOption(PeerLinks.probeTimeout(url)),
      Effect.map((result) => Option.isSome(result) && result.value),
      Effect.orElseSucceed(() => false),
    );
});

const randomRequestId = (): string => {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `owb:${Base64Url.encode(bytes)}`;
};

interface BridgePendingEntry {
  readonly request: OpenWorkTaskBridgeRequest;
  readonly pickedUp: Deferred.Deferred<void>;
  readonly reply: Deferred.Deferred<CallbackResponseBody>;
}

interface BridgeState {
  readonly queuedByKey: ReadonlyMap<string, ReadonlyArray<OpenWorkTaskBridgeRequest>>;
  readonly pendingByKey: ReadonlyMap<string, ReadonlyMap<string, BridgePendingEntry>>;
  readonly waiterByKey: ReadonlyMap<string, Deferred.Deferred<void>>;
  readonly lastSeenByKey: ReadonlyMap<string, number>;
}

const emptyBridgeState: BridgeState = {
  queuedByKey: new Map(),
  pendingByKey: new Map(),
  waiterByKey: new Map(),
  lastSeenByKey: new Map(),
};

const bridgeKey = (originEnvironmentId: EnvironmentId, sessionId: string) =>
  `${originEnvironmentId}\n${sessionId}`;

interface BridgeRequestInput<A> {
  readonly originEnvironmentId: EnvironmentId;
  readonly sessionId: string;
  readonly tool: OpenWorkTaskReturnToolName;
  readonly arguments: Record<string, unknown>;
  readonly sender: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  };
  readonly success: Schema.Decoder<A>;
}

interface PendingBridgeRequestHandle<A> {
  readonly pickedUp: Deferred.Deferred<void>;
  readonly cancelIfUnpicked: Effect.Effect<boolean>;
  readonly awaitReply: Effect.Effect<A, OrchestratorMcpFailure>;
  readonly cleanup: Effect.Effect<void>;
}

/** Worker-side reverse callback bridge allowing a tailnet-only lead to serve one-way workers. */
export class OpenWorkTaskBridge extends Context.Service<
  OpenWorkTaskBridge,
  {
    readonly isLeadActive: (
      originEnvironmentId: EnvironmentId,
      sessionId: string,
    ) => Effect.Effect<boolean>;
    readonly request: <A>(input: BridgeRequestInput<A>) => Effect.Effect<A, OrchestratorMcpFailure>;
    readonly beginRequest?: <A>(
      input: BridgeRequestInput<A>,
    ) => Effect.Effect<PendingBridgeRequestHandle<A>>;
    readonly poll: (input: {
      readonly originEnvironmentId: EnvironmentId;
      readonly sessionId: string;
      readonly waitMs?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<OpenWorkTaskBridgeRequest>>;
    readonly deliverReply: (input: {
      readonly originEnvironmentId: EnvironmentId;
      readonly sessionId: string;
      readonly reply: OpenWorkTaskBridgeReply;
    }) => Effect.Effect<boolean>;
  }
>()("t3/nuko/openWork/taskCallback/OpenWorkTaskBridge") {}

const makeBridge = Effect.gen(function* () {
  const stateRef = yield* Ref.make<BridgeState>(emptyBridgeState);

  const isLeadActive: OpenWorkTaskBridge["Service"]["isLeadActive"] = Effect.fn(
    "Nuko.OpenWorkTaskBridge.isLeadActive",
  )(function* (originEnvironmentId, sessionId) {
    const key = bridgeKey(originEnvironmentId, sessionId);
    const state = yield* Ref.get(stateRef);
    if (state.waiterByKey.has(key)) return true;
    const lastSeen = state.lastSeenByKey.get(key);
    if (lastSeen === undefined) return false;
    return (yield* Clock.currentTimeMillis) - lastSeen <= BRIDGE_LEAD_ACTIVE_WINDOW_MS;
  });

  const poll: OpenWorkTaskBridge["Service"]["poll"] = Effect.fn("Nuko.OpenWorkTaskBridge.poll")(
    function* (input) {
      const key = bridgeKey(input.originEnvironmentId, input.sessionId);
      const waitMs = Math.max(
        0,
        Math.min(BRIDGE_MAX_POLL_MS, Math.floor(input.waitMs ?? BRIDGE_DEFAULT_POLL_MS)),
      );
      const takeQueued = Effect.fn("Nuko.OpenWorkTaskBridge.takeQueued")(function* (
        clearWhenEmpty: boolean,
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        const [taken, pickedEntries] = yield* Ref.modify(stateRef, (state) => {
          const lastSeenByKey = new Map(state.lastSeenByKey);
          const queued = state.queuedByKey.get(key);
          if (queued !== undefined && queued.length > 0) {
            lastSeenByKey.set(key, nowMs);
            const queuedByKey = new Map(state.queuedByKey);
            queuedByKey.delete(key);
            const pending = state.pendingByKey.get(key);
            const entries = queued
              .map((item) => pending?.get(item.requestId))
              .filter((entry): entry is BridgePendingEntry => entry !== undefined);
            return [[queued, entries] as const, { ...state, queuedByKey, lastSeenByKey }] as const;
          }
          if (clearWhenEmpty) {
            if (!state.waiterByKey.has(key)) lastSeenByKey.delete(key);
          } else {
            lastSeenByKey.set(key, nowMs);
          }
          return [
            [
              [] as ReadonlyArray<OpenWorkTaskBridgeRequest>,
              [] as ReadonlyArray<BridgePendingEntry>,
            ] as const,
            { ...state, lastSeenByKey },
          ] as const;
        });
        for (const entry of pickedEntries) {
          yield* Deferred.succeed(entry.pickedUp, undefined);
        }
        return taken;
      });
      const immediate = yield* takeQueued(waitMs === 0);
      if (immediate.length > 0 || waitMs === 0) return immediate;

      const waiter = yield* Deferred.make<void>();
      type PollRegistration =
        | { readonly kind: "queued" }
        | { readonly kind: "waiting"; readonly existing: Deferred.Deferred<void> | undefined };
      const priorWaiter = yield* Ref.modify(
        stateRef,
        (state): readonly [PollRegistration, BridgeState] => {
          const queued = state.queuedByKey.get(key);
          if (queued !== undefined && queued.length > 0) {
            return [{ kind: "queued" }, state];
          }
          const waiterByKey = new Map(state.waiterByKey);
          const existing = waiterByKey.get(key);
          waiterByKey.set(key, waiter);
          return [
            { kind: "waiting", existing },
            { ...state, waiterByKey },
          ];
        },
      );
      if (priorWaiter.kind === "queued") return yield* takeQueued(false);
      if (priorWaiter.existing !== undefined) {
        yield* Deferred.succeed(priorWaiter.existing, undefined);
      }

      yield* Deferred.await(waiter).pipe(
        Effect.timeoutOption(Duration.millis(waitMs)),
        Effect.ensuring(
          Ref.update(stateRef, (state) => {
            if (state.waiterByKey.get(key) !== waiter) return state;
            const waiterByKey = new Map(state.waiterByKey);
            waiterByKey.delete(key);
            return { ...state, waiterByKey };
          }),
        ),
      );
      return yield* takeQueued(false);
    },
  );

  const deliverReply: OpenWorkTaskBridge["Service"]["deliverReply"] = Effect.fn(
    "Nuko.OpenWorkTaskBridge.deliverReply",
  )(function* (input) {
    const key = bridgeKey(input.originEnvironmentId, input.sessionId);
    const nowMs = yield* Clock.currentTimeMillis;
    const entry = yield* Ref.modify(stateRef, (state) => {
      const lastSeenByKey = new Map(state.lastSeenByKey);
      lastSeenByKey.set(key, nowMs);
      const pending = state.pendingByKey.get(key);
      const found = pending?.get(input.reply.requestId);
      if (found === undefined) return [undefined, { ...state, lastSeenByKey }] as const;
      const nextPending = new Map(pending);
      nextPending.delete(input.reply.requestId);
      const pendingByKey = new Map(state.pendingByKey);
      if (nextPending.size === 0) pendingByKey.delete(key);
      else pendingByKey.set(key, nextPending);
      return [found, { ...state, pendingByKey, lastSeenByKey }] as const;
    });
    if (entry === undefined) return false;
    const response: CallbackResponseBody = input.reply.ok
      ? { ok: true, result: input.reply.result }
      : { ok: false, failure: input.reply.failure };
    yield* Deferred.succeed(entry.pickedUp, undefined);
    yield* Deferred.succeed(entry.reply, response);
    return true;
  });

  const beginRequest: NonNullable<OpenWorkTaskBridge["Service"]["beginRequest"]> = Effect.fn(
    "Nuko.OpenWorkTaskBridge.beginRequest",
  )(function* <A>(input: BridgeRequestInput<A>): Effect.fn.Return<PendingBridgeRequestHandle<A>> {
    const key = bridgeKey(input.originEnvironmentId, input.sessionId);
    const requestId = randomRequestId();
    const pickedUp = yield* Deferred.make<void>();
    const reply = yield* Deferred.make<CallbackResponseBody>();
    const queuedRequest: OpenWorkTaskBridgeRequest = {
      requestId,
      tool: input.tool,
      arguments: input.arguments,
      sender: {
        environmentId: input.sender.environmentId,
        threadId: input.sender.threadId,
        title: input.sender.title.slice(0, 256),
      },
    };
    const waiter = yield* Ref.modify(stateRef, (state) => {
      const queuedByKey = new Map(state.queuedByKey);
      queuedByKey.set(key, [...(queuedByKey.get(key) ?? []), queuedRequest]);
      const pendingByKey = new Map(state.pendingByKey);
      const pending = new Map(pendingByKey.get(key) ?? []);
      pending.set(requestId, { request: queuedRequest, pickedUp, reply });
      pendingByKey.set(key, pending);
      const waiterByKey = new Map(state.waiterByKey);
      const existing = waiterByKey.get(key);
      if (existing !== undefined) waiterByKey.delete(key);
      return [existing, { ...state, queuedByKey, pendingByKey, waiterByKey }] as const;
    });
    if (waiter !== undefined) {
      yield* Deferred.succeed(waiter, undefined);
    }
    const cleanup = Ref.update(stateRef, (state) => {
      const queuedByKey = new Map(state.queuedByKey);
      const remaining = (queuedByKey.get(key) ?? []).filter((item) => item.requestId !== requestId);
      if (remaining.length === 0) queuedByKey.delete(key);
      else queuedByKey.set(key, remaining);
      const pendingByKey = new Map(state.pendingByKey);
      const pending = pendingByKey.get(key);
      if (pending?.has(requestId)) {
        const nextPending = new Map(pending);
        nextPending.delete(requestId);
        if (nextPending.size === 0) pendingByKey.delete(key);
        else pendingByKey.set(key, nextPending);
      }
      return { ...state, queuedByKey, pendingByKey };
    });
    const cancelIfUnpicked = Ref.modify(stateRef, (state) => {
      const queued = state.queuedByKey.get(key) ?? [];
      if (!queued.some((item) => item.requestId === requestId)) {
        return [false, state] as const;
      }
      const queuedByKey = new Map(state.queuedByKey);
      const remaining = queued.filter((item) => item.requestId !== requestId);
      if (remaining.length === 0) queuedByKey.delete(key);
      else queuedByKey.set(key, remaining);
      const pendingByKey = new Map(state.pendingByKey);
      const pending = pendingByKey.get(key);
      if (pending?.has(requestId)) {
        const nextPending = new Map(pending);
        nextPending.delete(requestId);
        if (nextPending.size === 0) pendingByKey.delete(key);
        else pendingByKey.set(key, nextPending);
      }
      const lastSeenByKey = new Map(state.lastSeenByKey);
      if (!state.waiterByKey.has(key)) lastSeenByKey.delete(key);
      return [true, { ...state, queuedByKey, pendingByKey, lastSeenByKey }] as const;
    });
    const awaitReply = Effect.gen(function* () {
      const answered = yield* Deferred.await(reply).pipe(
        Effect.timeoutOption(Duration.millis(BRIDGE_REQUEST_TIMEOUT_MS)),
      );
      if (Option.isNone(answered)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Origin environment ${input.originEnvironmentId} did not answer the bridged task callback in time.`,
        });
      }
      if (!answered.value.ok) {
        return yield* new OrchestratorMcpFailure({
          code: answered.value.failure.code,
          message: answered.value.failure.message,
        });
      }
      return yield* decodeCallbackSuccess(input.success, answered.value.result).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the result decode detail is not shown to the agent
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The origin task callback result did not match this version.",
            }),
        ),
      );
    });
    return { pickedUp, cancelIfUnpicked, awaitReply, cleanup };
  });

  const request: OpenWorkTaskBridge["Service"]["request"] = Effect.fn(
    "Nuko.OpenWorkTaskBridge.request",
  )(function* <A>(input: BridgeRequestInput<A>) {
    const handle = yield* beginRequest(input);
    return yield* handle.awaitReply.pipe(Effect.ensuring(handle.cleanup));
  });

  return OpenWorkTaskBridge.of({ isLeadActive, request, beginRequest, poll, deliverReply });
});

export const layerOpenWorkTaskBridge = Layer.effect(OpenWorkTaskBridge, makeBridge);

type UndiciModule = ReturnType<typeof loadUndici>;

let loadedUndici: UndiciModule | null | undefined;
const getUndici = (): UndiciModule | undefined => {
  if (loadedUndici !== undefined) return loadedUndici ?? undefined;
  try {
    loadedUndici = loadUndici();
    return loadedUndici;
  } catch {
    loadedUndici = null;
    return undefined;
  }
};

interface VerifiedOriginConnection {
  readonly url: string;
  readonly client: InstanceType<UndiciModule["Client"]>;
  verifiedAtMs: number;
  usedSocket: boolean;
  blockedReconnect: boolean;
  onIdleDisconnect: (() => void) | undefined;
  readonly isAlive: () => boolean;
  readonly markVerified: (verifiedAtMs: number) => void;
  readonly destroy: () => void;
}

const createVerifiedOriginConnection = (url: string): VerifiedOriginConnection | undefined => {
  const undici = getUndici();
  if (undici === undefined) return undefined;
  const parsed = URL.parse(url);
  if (parsed === null) return undefined;
  if (
    undici.getGlobalDispatcher().constructor.name === "EnvHttpProxyAgent" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return undefined;
  }
  const defaultConnect = undici.buildConnector({ allowH2: false });
  let allowConnect = true;
  let disconnected = false;
  let destroyed = false;
  let activeSocket:
    | {
        readonly destroyed?: boolean;
        readonly readableEnded?: boolean;
        readonly writable?: boolean;
        unref?: () => void;
      }
    | undefined;

  const conn: VerifiedOriginConnection = {
    url,
    client: undefined as unknown as InstanceType<UndiciModule["Client"]>,
    verifiedAtMs: 0,
    usedSocket: false,
    blockedReconnect: false,
    onIdleDisconnect: undefined,
    isAlive: () =>
      !destroyed &&
      !disconnected &&
      !conn.client.closed &&
      !conn.client.destroyed &&
      activeSocket !== undefined &&
      activeSocket.destroyed !== true &&
      activeSocket.readableEnded !== true &&
      activeSocket.writable !== false,
    markVerified: (verifiedAtMs) => {
      allowConnect = false;
      conn.verifiedAtMs = verifiedAtMs;
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      conn.onIdleDisconnect = undefined;
      void conn.client.destroy().catch(() => {});
    },
  };

  const client = new undici.Client(url, {
    pipelining: 1,
    allowH2: false,
    keepAliveTimeout: ORIGIN_CONNECTION_KEEP_ALIVE_MS,
    keepAliveMaxTimeout: ORIGIN_CONNECTION_KEEP_ALIVE_MS,
    connect: (options, callback) => {
      if (!allowConnect) {
        conn.blockedReconnect = true;
        callback(new Error("CACHED_ORIGIN_CONNECTION_CLOSED"), null);
        return;
      }
      defaultConnect(options, (error, socket) => {
        if (error !== null || socket === null) {
          callback(error ?? new Error("Origin connection failed"), null);
          return;
        }
        conn.usedSocket = true;
        activeSocket = socket;
        if (typeof socket.unref === "function") socket.unref();
        callback(null, socket);
      });
    },
  });
  (conn as { client: InstanceType<UndiciModule["Client"]> }).client = client;
  client.on("disconnect", () => {
    disconnected = true;
    activeSocket = undefined;
    const notify = conn.onIdleDisconnect;
    conn.onIdleDisconnect = undefined;
    notify?.();
  });
  client.on("connectionError", () => {
    disconnected = true;
    activeSocket = undefined;
  });
  return conn;
};

const cachedOriginConnections = new WeakMap<
  HttpClient.HttpClient,
  Map<EnvironmentId, VerifiedOriginConnection>
>();

const takeCachedOriginConnection = (
  httpClient: HttpClient.HttpClient,
  originEnvironmentId: EnvironmentId,
  safeUrls: ReadonlyArray<string>,
  nowMs: number,
): VerifiedOriginConnection | undefined => {
  const byOrigin = cachedOriginConnections.get(httpClient);
  const conn = byOrigin?.get(originEnvironmentId);
  if (conn === undefined) return undefined;
  byOrigin!.delete(originEnvironmentId);
  conn.onIdleDisconnect = undefined;
  if (
    !conn.isAlive() ||
    nowMs < conn.verifiedAtMs ||
    nowMs - conn.verifiedAtMs >= ORIGIN_IDENTITY_CACHE_TTL_MS ||
    !safeUrls.includes(conn.url)
  ) {
    conn.destroy();
    return undefined;
  }
  return conn;
};

const putCachedOriginConnection = (
  httpClient: HttpClient.HttpClient,
  originEnvironmentId: EnvironmentId,
  conn: VerifiedOriginConnection,
): void => {
  if (!conn.isAlive()) {
    conn.destroy();
    return;
  }
  let byOrigin = cachedOriginConnections.get(httpClient);
  if (byOrigin === undefined) {
    byOrigin = new Map();
    cachedOriginConnections.set(httpClient, byOrigin);
  }
  const previous = byOrigin.get(originEnvironmentId);
  if (previous !== undefined && previous !== conn) {
    byOrigin.delete(originEnvironmentId);
    previous.destroy();
  }
  if (byOrigin.size >= ORIGIN_IDENTITY_CACHE_MAX_ENTRIES) {
    const oldest = byOrigin.keys().next().value;
    if (oldest !== undefined) {
      const evicted = byOrigin.get(oldest);
      byOrigin.delete(oldest);
      evicted?.destroy();
    }
  }
  const cacheMap = byOrigin;
  conn.onIdleDisconnect = () => {
    if (cacheMap.get(originEnvironmentId) === conn) {
      cacheMap.delete(originEnvironmentId);
    }
    conn.destroy();
  };
  byOrigin.set(originEnvironmentId, conn);
};

type DirectCallbackPostResult<A> =
  | { readonly ok: true; readonly value: A }
  | {
      readonly ok: false;
      readonly requestSent: boolean;
      readonly keepConnection: boolean;
      readonly failure: OrchestratorMcpFailure;
    };

const postDirectOpenWorkTaskCallback = Effect.fn("Nuko.postDirectOpenWorkTaskCallback")(function* <
  A,
>(input: {
  readonly url: string;
  readonly token: string;
  readonly bodyJson: string;
  readonly success: Schema.Decoder<A>;
  readonly httpClient: HttpClient.HttpClient;
  readonly dispatcher?: unknown;
}): Effect.fn.Return<DirectCallbackPostResult<A>> {
  const responseRes = yield* input.httpClient
    .execute(
      HttpClientRequest.post(`${input.url}${OPEN_WORK_TASK_CALLBACK_PATH}`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json",
          authorization: `Bearer ${input.token}`,
        }),
        HttpClientRequest.setBody(HttpBody.text(input.bodyJson, "application/json")),
      ),
    )
    .pipe(withCallbackRequestInit(input.dispatcher), Effect.result);
  if (Result.isFailure(responseRes)) {
    // Request left the worker: never fall back to the bridge or a pull-claim could double-claim.
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The connection to the origin task callback dropped before its reply arrived.",
      }),
    };
  }
  const response = responseRes.success;
  if (response.status === 401) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: false,
      failure: new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "The origin environment no longer accepts this task callback. The link may have been revoked or expired.",
      }),
    };
  }
  if (response.status === 403) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          "The origin environment refused the task callback (Linked environments may be turned off there).",
      }),
    };
  }
  if (response.status !== 200) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `The origin task callback answered HTTP ${response.status}.`,
      }),
    };
  }
  const textRes = yield* response.text.pipe(Effect.result);
  if (Result.isFailure(textRes)) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Could not read the origin task callback response.",
      }),
    };
  }
  const decoded = decodeCallbackResponseJson(textRes.success);
  if (Option.isNone(decoded)) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The origin task callback answered in an unexpected shape.",
      }),
    };
  }
  if (!decoded.value.ok) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: true,
      failure: new OrchestratorMcpFailure({
        code: decoded.value.failure.code,
        message: decoded.value.failure.message,
      }),
    };
  }
  const valueRes = yield* decodeCallbackSuccess(input.success, decoded.value.result).pipe(
    Effect.result,
  );
  if (Result.isFailure(valueRes)) {
    return {
      ok: false as const,
      requestSent: true,
      keepConnection: true,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The origin task callback result did not match this version.",
      }),
    };
  }
  return { ok: true as const, value: valueRes.success };
});

interface ResolvedDirectOrigin {
  readonly url: string;
  readonly conn: VerifiedOriginConnection | undefined;
  readonly fromCache: boolean;
}

const resolveDirectOriginTarget = Effect.fn("Nuko.resolveDirectOpenWorkCallbackOrigin")(function* (
  httpClient: HttpClient.HttpClient,
  originEnvironmentId: EnvironmentId,
  safeUrls: ReadonlyArray<string>,
): Effect.fn.Return<ResolvedDirectOrigin | undefined> {
  const nowMs = yield* Clock.currentTimeMillis;
  const cachedConn = takeCachedOriginConnection(httpClient, originEnvironmentId, safeUrls, nowMs);
  if (cachedConn !== undefined) {
    return { url: cachedConn.url, conn: cachedConn, fromCache: true };
  }
  for (const url of safeUrls) {
    const conn = createVerifiedOriginConnection(url);
    const matched = yield* probeOriginIdentity(
      httpClient,
      url,
      originEnvironmentId,
      conn?.client,
    ).pipe(Effect.onInterrupt(() => Effect.sync(() => conn?.destroy())));
    if (matched) {
      if (conn !== undefined && conn.usedSocket && !conn.isAlive()) {
        conn.destroy();
        continue;
      }
      const verifiedAtMs = yield* Clock.currentTimeMillis;
      if (conn !== undefined && conn.usedSocket) {
        conn.markVerified(verifiedAtMs);
        return { url, conn, fromCache: false };
      }
      conn?.destroy();
      return { url, conn: undefined, fromCache: false };
    }
    conn?.destroy();
  }
  return undefined;
});

const callDirectOpenWorkTaskCallback = Effect.fn("Nuko.callDirectOpenWorkTaskCallback")(function* <
  A,
>(input: {
  readonly originEnvironmentId: EnvironmentId;
  readonly stored: StoredCallback;
  readonly tool: OpenWorkTaskReturnToolName;
  readonly arguments: Record<string, unknown>;
  readonly sender: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  };
  readonly success: Schema.Decoder<A>;
  readonly httpClient: HttpClient.HttpClient;
  readonly preResolved?: ResolvedDirectOrigin | undefined;
}): Effect.fn.Return<
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly requestSent: boolean; readonly failure: OrchestratorMcpFailure }
> {
  const safeUrls = input.stored.urls
    .map(normalizeCallbackOrigin)
    .filter((origin): origin is string => origin !== undefined);
  const bodyJson = encodeCallbackRequestJson({
    tool: input.tool,
    arguments: input.arguments,
    sender: {
      environmentId: input.sender.environmentId,
      threadId: input.sender.threadId,
      title: input.sender.title.slice(0, 256),
    },
  });
  let target =
    input.preResolved ??
    (yield* resolveDirectOriginTarget(input.httpClient, input.originEnvironmentId, safeUrls));
  if (target === undefined) {
    return {
      ok: false as const,
      requestSent: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Origin environment ${input.originEnvironmentId} did not answer at ${safeUrls.join(", ") || "any allowed address"}.`,
      }),
    };
  }
  if (target.fromCache && target.conn !== undefined) {
    const cachedAttempt = yield* postDirectOpenWorkTaskCallback({
      url: target.url,
      token: input.stored.token,
      bodyJson,
      success: input.success,
      httpClient: input.httpClient,
      dispatcher: target.conn.client,
    });
    if (cachedAttempt.ok) {
      putCachedOriginConnection(input.httpClient, input.originEnvironmentId, target.conn);
      return cachedAttempt;
    }
    if (target.conn.blockedReconnect) {
      target.conn.destroy();
      target = yield* resolveDirectOriginTarget(
        input.httpClient,
        input.originEnvironmentId,
        safeUrls,
      );
      if (target === undefined) {
        return {
          ok: false as const,
          requestSent: false,
          failure: new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Origin environment ${input.originEnvironmentId} did not answer at ${safeUrls.join(", ") || "any allowed address"}.`,
          }),
        };
      }
    } else {
      if (cachedAttempt.keepConnection && target.conn.isAlive()) {
        putCachedOriginConnection(input.httpClient, input.originEnvironmentId, target.conn);
      } else {
        target.conn.destroy();
      }
      return {
        ok: false as const,
        requestSent: cachedAttempt.requestSent,
        failure: cachedAttempt.failure,
      };
    }
  }
  const freshAttempt = yield* postDirectOpenWorkTaskCallback({
    url: target.url,
    token: input.stored.token,
    bodyJson,
    success: input.success,
    httpClient: input.httpClient,
    dispatcher: target.conn?.client,
  });
  if (freshAttempt.ok) {
    if (target.conn !== undefined && target.conn.isAlive()) {
      putCachedOriginConnection(input.httpClient, input.originEnvironmentId, target.conn);
    } else {
      target.conn?.destroy();
    }
    return freshAttempt;
  }
  if (target.conn !== undefined && target.conn.blockedReconnect) {
    target.conn.destroy();
    return {
      ok: false as const,
      requestSent: false,
      failure: new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Origin environment ${input.originEnvironmentId} closed the connection before receiving the task callback.`,
      }),
    };
  }
  if (target.conn !== undefined && freshAttempt.keepConnection && target.conn.isAlive()) {
    putCachedOriginConnection(input.httpClient, input.originEnvironmentId, target.conn);
  } else {
    target.conn?.destroy();
  }
  return {
    ok: false as const,
    requestSent: freshAttempt.requestSent,
    failure: freshAttempt.failure,
  };
});

/** Calls a lead over the reverse bridge (when active) or direct HTTPS/tailnet/loopback callback. */
export const callOpenWorkTaskCallback = Effect.fn("Nuko.callOpenWorkTaskCallback")(function* <
  A,
>(input: {
  readonly originEnvironmentId: EnvironmentId;
  readonly sessionId: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly sender: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  };
  readonly success: Schema.Decoder<A>;
  readonly secrets?: ServerSecretStore.ServerSecretStore["Service"] | undefined;
  readonly httpClient?: HttpClient.HttpClient | undefined;
  readonly bridge?: OpenWorkTaskBridge["Service"] | undefined;
}): Effect.fn.Return<Option.Option<A>, OrchestratorMcpFailure> {
  if (!OPEN_WORK_TASK_RETURN_TOOLS.has(input.tool)) return Option.none();
  const tool = input.tool as OpenWorkTaskReturnToolName;
  const bridgeInput: BridgeRequestInput<A> = {
    originEnvironmentId: input.originEnvironmentId,
    sessionId: input.sessionId,
    tool,
    arguments: input.arguments,
    sender: input.sender,
    success: input.success,
  };
  const stored = yield* readStoredCallback(
    input.secrets,
    input.originEnvironmentId,
    input.sessionId,
  );
  if (
    input.bridge !== undefined &&
    (yield* input.bridge.isLeadActive(input.originEnvironmentId, input.sessionId))
  ) {
    if (
      stored !== undefined &&
      input.httpClient !== undefined &&
      input.bridge.beginRequest !== undefined
    ) {
      const safeUrls = stored.urls
        .map(normalizeCallbackOrigin)
        .filter((origin): origin is string => origin !== undefined);
      const handle = yield* input.bridge.beginRequest(bridgeInput);
      return Option.some(
        yield* Effect.gen(function* () {
          const picked = yield* Deferred.await(handle.pickedUp).pipe(
            Effect.timeoutOption(Duration.millis(BRIDGE_PICKUP_GRACE_MS)),
          );
          if (Option.isSome(picked)) return yield* handle.awaitReply;
          const directOrPicked = yield* Effect.raceFirst(
            Deferred.await(handle.pickedUp).pipe(Effect.as({ kind: "picked" as const })),
            resolveDirectOriginTarget(input.httpClient!, input.originEnvironmentId, safeUrls).pipe(
              Effect.map((target) => ({ kind: "direct" as const, target })),
            ),
          );
          if (directOrPicked.kind === "picked" || directOrPicked.target === undefined) {
            return yield* handle.awaitReply;
          }
          const cancelled = yield* handle.cancelIfUnpicked;
          if (!cancelled) {
            directOrPicked.target.conn?.destroy();
            return yield* handle.awaitReply;
          }
          const direct = yield* callDirectOpenWorkTaskCallback({
            originEnvironmentId: input.originEnvironmentId,
            stored,
            tool,
            arguments: input.arguments,
            sender: input.sender,
            success: input.success,
            httpClient: input.httpClient!,
            preResolved: directOrPicked.target,
          });
          if (direct.ok) return direct.value;
          if (!direct.requestSent) return yield* input.bridge!.request(bridgeInput);
          return yield* direct.failure;
        }).pipe(Effect.ensuring(handle.cleanup)),
      );
    }
    return Option.some(yield* input.bridge.request(bridgeInput));
  }
  if (stored === undefined) {
    if (input.bridge === undefined) return Option.none();
    return Option.some(yield* input.bridge.request(bridgeInput));
  }
  if (input.httpClient === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "HTTP client is not available to call the origin task callback.",
    });
  }
  const direct = yield* callDirectOpenWorkTaskCallback({
    originEnvironmentId: input.originEnvironmentId,
    stored,
    tool,
    arguments: input.arguments,
    sender: input.sender,
    success: input.success,
    httpClient: input.httpClient,
  });
  if (direct.ok) return Option.some(direct.value);
  if (!direct.requestSent && input.bridge !== undefined) {
    return Option.some(
      yield* input.bridge.request({
        originEnvironmentId: input.originEnvironmentId,
        sessionId: input.sessionId,
        tool,
        arguments: input.arguments,
        sender: input.sender,
        success: input.success,
      }),
    );
  }
  return yield* direct.failure;
});

interface ActivePumpEntry {
  readonly pumpId: number;
  readonly generation: string | undefined;
  readonly deadlineMs: number;
  readonly seq: number;
  readonly fiber?: Fiber.Fiber<void> | undefined;
}

/** Lead-side reverse bridge pump serving one-way workers (e.g. instabox) over the existing link. */
export const createOpenWorkTaskBridgePump = Effect.fn("Nuko.createOpenWorkTaskBridgePump")(
  function* (input: {
    readonly links: PeerLinks.PeerLinks["Service"];
    readonly httpClient: HttpClient.HttpClient;
    readonly executor: OpenWorkTaskReturnExecutor["Service"] | undefined;
    readonly scope: Scope.Scope;
  }) {
    const active = yield* Ref.make<ReadonlyMap<EnvironmentId, ActivePumpEntry>>(new Map());
    const nextPumpId = yield* Ref.make(0);

    const readLiveGeneration = Effect.fn("Nuko.OpenWorkTaskBridgePump.readLiveGeneration")(
      function* (workerEnv: EnvironmentId, link: PeerLink) {
        if (input.links.generation === undefined) return DateTime.formatIso(link.linkedAt);
        const genOpt = yield* input.links
          .generation(workerEnv)
          .pipe(Effect.catchCause(() => Effect.succeed(Option.none<string>())));
        return Option.getOrUndefined(genOpt);
      },
    );

    const runPump = Effect.fn("Nuko.OpenWorkTaskBridgePump.runPump")(
      function* (workerEnv: EnvironmentId, pumpId: number, expectedGeneration: string | undefined) {
        const executor = input.executor;
        if (executor === undefined) return;
        const hasActiveTasks = () =>
          executor.hasActiveTasks !== undefined
            ? executor.hasActiveTasks().pipe(Effect.orElseSucceed(() => false))
            : Effect.succeed(false);
        const tryExit = (observedSeq: number) =>
          Ref.modify(active, (map) => {
            const current = map.get(workerEnv);
            if (current === undefined || current.pumpId !== pumpId) {
              return [true, map] as const;
            }
            if (current.seq !== observedSeq) {
              return [false, map] as const;
            }
            const next = new Map(map);
            next.delete(workerEnv);
            return [true, next] as const;
          });
        let consecutiveErrors = 0;
        let resolved: PeerLinks.ResolvedPeerLink | undefined;
        const drainBeforeExit = Effect.fn("Nuko.OpenWorkTaskBridgePump.drainBeforeExit")(function* (
          observedSeq: number,
        ) {
          const currentEntry = (yield* Ref.get(active)).get(workerEnv);
          if (currentEntry === undefined || currentEntry.pumpId !== pumpId) {
            return { kind: "exit" as const };
          }
          if (currentEntry.seq !== observedSeq) return { kind: "continue" as const };
          if (resolved !== undefined) {
            const closeRes = yield* input.httpClient
              .execute(
                HttpClientRequest.get(`${resolved.url}${OPEN_WORK_TASK_BRIDGE_PATH}?waitMs=0`).pipe(
                  HttpClientRequest.setHeaders({
                    accept: "application/json",
                    authorization: `Bearer ${resolved.token}`,
                  }),
                ),
              )
              .pipe(noRedirects, Effect.timeoutOption(Duration.millis(5_000)), Effect.result);
            if (
              Result.isSuccess(closeRes) &&
              Option.isSome(closeRes.success) &&
              closeRes.success.value.status === 200
            ) {
              const closeText = yield* closeRes.success.value.text.pipe(
                Effect.orElseSucceed(() => ""),
              );
              const closeParsed = decodeBridgePollResponseJson(closeText);
              if (Option.isSome(closeParsed) && closeParsed.value.requests.length > 0) {
                return { kind: "requests" as const, requests: closeParsed.value.requests };
              }
            }
          }
          if (yield* tryExit(observedSeq)) return { kind: "exit" as const };
          return { kind: "continue" as const };
        });
        while (true) {
          const nowMs = yield* Clock.currentTimeMillis;
          const entry = (yield* Ref.get(active)).get(workerEnv);
          if (entry === undefined || entry.pumpId !== pumpId) return;
          const observedSeq = entry.seq;
          if (input.links.disabled !== undefined) {
            if (yield* tryExit(observedSeq)) return;
            continue;
          }
          const linkOpt = yield* input.links
            .get(workerEnv)
            .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
          if (
            Option.isNone(linkOpt) ||
            linkOpt.value.access === "read-only" ||
            DateTime.toEpochMillis(linkOpt.value.expiresAt) <= nowMs
          ) {
            if (yield* tryExit(observedSeq)) return;
            resolved = undefined;
            consecutiveErrors = 0;
            continue;
          }
          const liveGen = yield* readLiveGeneration(workerEnv, linkOpt.value);
          if (expectedGeneration !== undefined && liveGen !== expectedGeneration) return;
          if (
            resolved !== undefined &&
            resolved.generation !== undefined &&
            resolved.generation !== liveGen
          ) {
            return;
          }
          if (resolved === undefined) {
            const next = yield* input.links.resolve(workerEnv).pipe(Effect.result);
            if (Result.isFailure(next)) {
              consecutiveErrors++;
              if (consecutiveErrors >= BRIDGE_PUMP_MAX_ERRORS && !(yield* hasActiveTasks())) {
                if (yield* tryExit(observedSeq)) return;
                consecutiveErrors = 0;
                continue;
              }
              yield* Effect.sleep(
                Duration.seconds(Math.min(BRIDGE_PUMP_MAX_BACKOFF_SECONDS, consecutiveErrors * 2)),
              );
              continue;
            }
            if (
              expectedGeneration !== undefined &&
              next.success.generation !== undefined &&
              next.success.generation !== expectedGeneration
            ) {
              return;
            }
            resolved = next.success;
          }
          const pollRes = yield* input.httpClient
            .execute(
              HttpClientRequest.get(
                `${resolved.url}${OPEN_WORK_TASK_BRIDGE_PATH}?waitMs=${BRIDGE_DEFAULT_POLL_MS}`,
              ).pipe(
                HttpClientRequest.setHeaders({
                  accept: "application/json",
                  authorization: `Bearer ${resolved.token}`,
                }),
              ),
            )
            .pipe(
              noRedirects,
              Effect.timeoutOption(Duration.millis(BRIDGE_DEFAULT_POLL_MS + 5_000)),
              Effect.result,
            );
          if (Result.isFailure(pollRes) || Option.isNone(pollRes.success)) {
            resolved = undefined;
            consecutiveErrors++;
            if (consecutiveErrors >= BRIDGE_PUMP_MAX_ERRORS && !(yield* hasActiveTasks())) {
              if (yield* tryExit(observedSeq)) return;
              consecutiveErrors = 0;
              continue;
            }
            yield* Effect.sleep(
              Duration.seconds(Math.min(BRIDGE_PUMP_MAX_BACKOFF_SECONDS, consecutiveErrors * 2)),
            );
            continue;
          }
          const response = pollRes.success.value;
          let requests: ReadonlyArray<OpenWorkTaskBridgeRequest> = [];
          if (response.status === 204) {
            consecutiveErrors = 0;
            const idleExit =
              executor.hasActiveTasks !== undefined
                ? !(yield* hasActiveTasks())
                : (yield* Clock.currentTimeMillis) >= entry.deadlineMs;
            if (!idleExit) continue;
            const drained = yield* drainBeforeExit(observedSeq);
            if (drained.kind === "exit") return;
            if (drained.kind !== "requests") continue;
            requests = drained.requests;
          } else if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404
          ) {
            resolved = undefined;
            if (yield* tryExit(observedSeq)) return;
            consecutiveErrors = 0;
            continue;
          } else if (response.status !== 200) {
            resolved = undefined;
            consecutiveErrors++;
            if (consecutiveErrors >= BRIDGE_PUMP_MAX_ERRORS && !(yield* hasActiveTasks())) {
              if (yield* tryExit(observedSeq)) return;
              consecutiveErrors = 0;
              continue;
            }
            yield* Effect.sleep(
              Duration.seconds(Math.min(BRIDGE_PUMP_MAX_BACKOFF_SECONDS, consecutiveErrors * 2)),
            );
            continue;
          } else {
            consecutiveErrors = 0;
            const bodyText = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
            const parsed = decodeBridgePollResponseJson(bodyText);
            if (Option.isNone(parsed) || parsed.value.requests.length === 0) {
              const idleExit =
                executor.hasActiveTasks !== undefined
                  ? !(yield* hasActiveTasks())
                  : (yield* Clock.currentTimeMillis) >= entry.deadlineMs;
              if (!idleExit) continue;
              const drained = yield* drainBeforeExit(observedSeq);
              if (drained.kind === "exit") return;
              if (drained.kind !== "requests") continue;
              requests = drained.requests;
            } else {
              requests = parsed.value.requests;
            }
          }
          for (const req of requests) {
            const currentNow = yield* Clock.currentTimeMillis;
            const liveLinkOpt = yield* input.links
              .get(workerEnv)
              .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
            if (
              Option.isNone(liveLinkOpt) ||
              liveLinkOpt.value.access === "read-only" ||
              DateTime.toEpochMillis(liveLinkOpt.value.expiresAt) <= currentNow
            ) {
              return;
            }
            const reqGen = yield* readLiveGeneration(workerEnv, liveLinkOpt.value);
            if (
              (expectedGeneration !== undefined && reqGen !== expectedGeneration) ||
              (resolved.generation !== undefined && reqGen !== resolved.generation)
            ) {
              return;
            }
            const reply: OpenWorkTaskBridgeReply =
              req.sender.environmentId !== workerEnv
                ? {
                    requestId: req.requestId,
                    ok: false,
                    failure: {
                      code: "capability_denied",
                      message: "Callback sender environment does not match worker link.",
                    },
                  }
                : yield* executor
                    .execute({
                      callerId: `${workerEnv}:${req.sender.threadId}`,
                      machine:
                        liveLinkOpt.value.label.trim() === ""
                          ? null
                          : liveLinkOpt.value.label.trim(),
                      tool: req.tool,
                      arguments: req.arguments,
                    })
                    .pipe(
                      Effect.map((result): OpenWorkTaskBridgeReply => ({
                        requestId: req.requestId,
                        ok: true,
                        result,
                      })),
                      Effect.catch((failure): Effect.Effect<OpenWorkTaskBridgeReply> =>
                        Effect.succeed({
                          requestId: req.requestId,
                          ok: false,
                          failure: { code: failure.code, message: failure.message },
                        }),
                      ),
                    );
            yield* input.httpClient
              .execute(
                HttpClientRequest.post(`${resolved.url}${OPEN_WORK_TASK_BRIDGE_REPLY_PATH}`).pipe(
                  HttpClientRequest.setHeaders({
                    accept: "application/json",
                    authorization: `Bearer ${resolved.token}`,
                  }),
                  HttpClientRequest.setBody(
                    HttpBody.text(encodeBridgeReplyJson(reply), "application/json"),
                  ),
                ),
              )
              .pipe(noRedirects, Effect.ignore);
            yield* Ref.update(active, (map) => {
              const current = map.get(workerEnv);
              if (current === undefined || current.pumpId !== pumpId) return map;
              const next = new Map(map);
              next.set(workerEnv, { ...current, deadlineMs: currentNow + BRIDGE_PUMP_IDLE_MS });
              return next;
            });
          }
        }
      },
      (effect, workerEnv, pumpId) =>
        effect.pipe(
          Effect.ensuring(
            Ref.update(active, (map) => {
              const current = map.get(workerEnv);
              if (current === undefined || current.pumpId !== pumpId) return map;
              const next = new Map(map);
              next.delete(workerEnv);
              return next;
            }),
          ),
          Effect.ignore,
        ),
    );

    const ensurePolling = Effect.fn("Nuko.OpenWorkTaskBridgePump.ensurePolling")(function* (
      workerEnv: EnvironmentId,
      tool: string,
      access: PeerLink["access"],
      generation?: string | undefined,
    ) {
      if (
        input.executor === undefined ||
        !OPEN_WORK_TASK_CALLBACK_CARRIER_TOOLS.has(tool) ||
        access === "read-only"
      ) {
        return;
      }
      // Reject stale generations before they can interrupt or replace the active pairing's pump.
      const liveLinkOpt = yield* input.links
        .get(workerEnv)
        .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
      if (Option.isNone(liveLinkOpt) || liveLinkOpt.value.access === "read-only") return;
      const liveGen = yield* readLiveGeneration(workerEnv, liveLinkOpt.value);
      if (generation !== undefined && liveGen !== generation) return;
      const targetGen = liveGen ?? generation;
      const deadlineMs = (yield* Clock.currentTimeMillis) + BRIDGE_PUMP_IDLE_MS;
      const pumpId = yield* Ref.updateAndGet(nextPumpId, (n) => n + 1);
      type StartDecision =
        | { readonly kind: "reuse" }
        | { readonly kind: "start"; readonly replacedFiber: Fiber.Fiber<void> | undefined };
      const decision = yield* Ref.modify(
        active,
        (map): readonly [StartDecision, ReadonlyMap<EnvironmentId, ActivePumpEntry>] => {
          const existing = map.get(workerEnv);
          if (existing !== undefined && existing.generation === targetGen) {
            const next = new Map(map);
            next.set(workerEnv, { ...existing, deadlineMs, seq: existing.seq + 1 });
            return [{ kind: "reuse" }, next];
          }
          const next = new Map(map);
          next.set(workerEnv, { pumpId, generation: targetGen, deadlineMs, seq: 1 });
          return [{ kind: "start", replacedFiber: existing?.fiber }, next];
        },
      );
      if (decision.kind === "reuse") return;
      if (decision.replacedFiber !== undefined) {
        yield* Fiber.interrupt(decision.replacedFiber).pipe(
          Effect.ignore,
          Effect.forkIn(input.scope),
        );
      }
      const fiber = yield* runPump(workerEnv, pumpId, targetGen).pipe(Effect.forkIn(input.scope));
      yield* Ref.update(active, (map) => {
        const current = map.get(workerEnv);
        if (current === undefined || current.pumpId !== pumpId) return map;
        const next = new Map(map);
        next.set(workerEnv, { ...current, fiber });
        return next;
      });
    });

    /** Restores bridge pumps after a lead restart when open ordered tasks exist. */
    const restoreActivePumps = Effect.fn("Nuko.OpenWorkTaskBridgePump.restoreActivePumps")(
      function* () {
        const executor = input.executor;
        if (executor === undefined || executor.hasActiveTasks === undefined) return;
        yield* Effect.gen(function* () {
          if (input.links.disabled !== undefined) return;
          const hasTasks = yield* executor.hasActiveTasks!().pipe(
            Effect.orElseSucceed(() => false),
          );
          if (!hasTasks) return;
          const names = yield* input.links.names.pipe(
            Effect.catchCause(() =>
              Effect.succeed([] as ReadonlyArray<{ readonly environmentId: EnvironmentId }>),
            ),
          );
          const nowMs = yield* Clock.currentTimeMillis;
          for (const entry of names) {
            const linkOpt = yield* input.links
              .get(entry.environmentId)
              .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
            if (
              Option.isNone(linkOpt) ||
              linkOpt.value.access === "read-only" ||
              DateTime.toEpochMillis(linkOpt.value.expiresAt) <= nowMs
            ) {
              continue;
            }
            const gen = yield* readLiveGeneration(entry.environmentId, linkOpt.value);
            yield* ensurePolling(
              entry.environmentId,
              "t3_thread_launch",
              linkOpt.value.access,
              gen,
            );
          }
        }).pipe(Effect.ignore, Effect.forkIn(input.scope));
      },
    );

    return { ensurePolling, restoreActivePumps };
  },
);

/** Verifies an incoming direct one-way task callback request, link activity, and link generation. */
export const verifyIncomingOpenWorkTaskCallback = Effect.fn(
  "Nuko.verifyIncomingOpenWorkTaskCallback",
)(function* (
  request: HttpServerRequest.HttpServerRequest,
  capturedLinks?: PeerLinks.PeerLinks["Service"] | undefined,
) {
  if (request.headers.origin !== undefined) {
    return { ok: false as const, response: HttpServerResponse.empty({ status: 403 }) };
  }
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // A managed policy turns links off here: they wait until it no longer does.
  const linksDisabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  if (linksDisabled !== undefined) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "linked_environments_off", message: linksDisabled },
        { status: 403, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const token = parseBearerToken(request) ?? "";
  if (token.length === 0) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_callback_token",
          message: "A valid open-work task callback token is required.",
        },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const secretOpt = yield* secrets
    .get(CALLBACK_SIGNING_SECRET_NAME)
    .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
  if (Option.isNone(secretOpt)) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_callback_token",
          message: "Task callback token is not valid on this server.",
        },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const payload = yield* verifyCallbackToken(secretOpt.value, token);
  const localEnvId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const nowMs = yield* Clock.currentTimeMillis;
  if (payload === undefined || payload.originEnv !== localEnvId || nowMs > payload.exp) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "invalid_callback_token", message: "Task callback token is invalid or expired." },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  // Revoking, expiring, or re-pairing the lead -> worker link invalidates prior callback tokens.
  const links =
    capturedLinks ?? Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  if (links === undefined) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "callback_unavailable", message: "Peer links are not available on this server." },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const linkOpt = yield* links
    .get(payload.workerEnv)
    .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
  if (
    Option.isNone(linkOpt) ||
    linkOpt.value.access === "read-only" ||
    DateTime.toEpochMillis(linkOpt.value.expiresAt) <= nowMs
  ) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "callback_revoked", message: "The worker link is no longer active." },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const currentGen =
    links.generation !== undefined
      ? Option.getOrUndefined(
          yield* links
            .generation(payload.workerEnv)
            .pipe(Effect.catchCause(() => Effect.succeed(Option.none<string>()))),
        )
      : DateTime.formatIso(linkOpt.value.linkedAt);
  if (currentGen === undefined || currentGen !== payload.gen) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        {
          error: "callback_revoked",
          message: "The worker link was replaced; old callback revoked.",
        },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
  const parsedBody = decodeCallbackRequestBody(rawBody);
  if (Option.isNone(parsedBody)) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        {
          ok: false,
          failure: {
            code: "invalid_request",
            message: "Malformed open-work task callback payload.",
          },
        },
        { status: 200, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  if (parsedBody.value.sender.environmentId !== payload.workerEnv) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "sender_mismatch", message: "Callback sender environment does not match token." },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  return { ok: true as const, payload, body: parsedBody.value };
});
