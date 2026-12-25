import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export class MemoryServiceUnreachable extends Schema.TaggedError<MemoryServiceUnreachable>()(
  "MemoryServiceUnreachable",
  { refused: Schema.optional(Schema.Literal(true)) },
) {}

const NEVER_ACCEPTED = new Set([400, 413, 422]);
const withoutRemoteTextOrCredentials = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  NEVER_ACCEPTED.has(error.reason.response.status)
    ? new MemoryServiceUnreachable({ refused: true })
    : new MemoryServiceUnreachable();

/** Only an opted-in, observed HTTP status can produce this local (non-JSON) value. */
export const MEMORY_HTTP_503 = Symbol("Memory service explicitly returned HTTP 503");

/**
 * Sends a JSON request to a memory service and returns the JSON body of a 2xx response.
 * `emptyOn404` stands in for the body of a 404. A GET or DELETE sends no body.
 */
export const sendJson = Effect.fn("NukoMemory.sendJson")(function* (request: {
  readonly url: URL;
  readonly key: Redacted.Redacted<string> | undefined;
  readonly body: object;
  readonly timeoutMs: number;
  readonly emptyOn404?: unknown;
  readonly report503?: true;
  readonly method?: "POST" | "PATCH" | "GET" | "DELETE";
}) {
  const method = request.method ?? "POST";
  const base = HttpClientRequest.make(method)(request.url);
  const bodyless = method === "GET" || method === "DELETE";
  return yield* (
    request.key === undefined ? base : HttpClientRequest.bearerToken(base, request.key)
  ).pipe(
    (http) => (bodyless ? Effect.succeed(http) : HttpClientRequest.bodyJson(http, request.body)),
    Effect.flatMap((http) =>
      HttpClient.HttpClient.use((client) => HttpClient.withScope(client).execute(http)),
    ),
    Effect.flatMap((response) =>
      request.emptyOn404 !== undefined && response.status === 404
        ? Effect.succeed<unknown>(request.emptyOn404)
        : request.report503 === true && response.status === 503
          ? Effect.succeed<unknown>(MEMORY_HTTP_503)
          : HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.json)),
    ),
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeout(request.timeoutMs),
    Effect.mapError(withoutRemoteTextOrCredentials),
  );
});
