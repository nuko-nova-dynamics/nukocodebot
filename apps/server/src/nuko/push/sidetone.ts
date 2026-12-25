import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const TITLE_MAX = 80;
const BODY_MAX = 2_000;
const TIMEOUT = Duration.seconds(10);

const PageResponse = Schema.Struct({
  pageId: Schema.optional(Schema.String),
  delivered: Schema.optional(Schema.Number),
  deduplicated: Schema.optional(Schema.Boolean),
});

export type SidetonePageResult =
  | {
      readonly status: "paged";
      readonly pageId: string | undefined;
      readonly deduplicated: boolean;
    }
  | { readonly status: "failed"; readonly reason: string };

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export const pageSidetone = Effect.fn("NukoSidetone.page")(function* (input: {
  readonly webhookUrl: string;
  readonly title: string;
  readonly body: string;
  readonly dedupKey: string;
}) {
  const http = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.post(input.webhookUrl).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      title: clip(input.title, TITLE_MAX),
      body: clip(input.body, BODY_MAX),
      urgency: "high",
      dedupKey: input.dedupKey,
    }),
  );
  return yield* http.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.flatMap((response): Effect.Effect<SidetonePageResult, unknown> =>
      response.status >= 200 && response.status < 300
        ? HttpClientResponse.schemaBodyJson(PageResponse)(response).pipe(
            Effect.map((body) => ({
              status: "paged" as const,
              pageId: body.pageId,
              deduplicated: body.deduplicated === true,
            })),
            Effect.orElseSucceed(() => ({
              status: "paged" as const,
              pageId: undefined,
              deduplicated: false,
            })),
          )
        : Effect.succeed({
            status: "failed" as const,
            reason: `Sidetone answered HTTP ${response.status}`,
          }),
    ),
    Effect.timeout(TIMEOUT),
    Effect.orElseSucceed(() => ({
      status: "failed" as const,
      reason: "Sidetone could not be reached",
    })),
  );
});
