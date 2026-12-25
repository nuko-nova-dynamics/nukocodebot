import type { ModelInfo as ClaudeModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { customClaudeApiEndpointHost } from "./Drivers/ClaudeSkills.ts";

const ModelsResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      display_name: Schema.optional(Schema.NullOr(Schema.String)),
      description: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

/**
 * Claude Code applies its settings files' `env` over the instance's, so it never asks the instance's endpoint.
 * T3 Code asks, because pointing Claude Code there would send it the settings file's credentials.
 * https://code.claude.com/docs/en/llm-gateway-protocol#model-discovery
 * Undefined when Claude Code asks that endpoint itself; null when it did not answer. */
export const readClaudeEndpointModels = Effect.fn("readClaudeEndpointModels")(function* (input: {
  readonly instanceEnvironment: ProviderInstanceEnvironment | undefined;
  readonly settingsBaseUrl: string | undefined;
  /** Claude Code's discovery timeout; 0 when discovery is off. */
  readonly timeoutMs: number;
}) {
  const instanceValue = (name: string) => {
    const value = input.instanceEnvironment?.findLast((variable) => variable.name === name)?.value;
    // An unresolved secret reference is not a string.
    return typeof value === "string" ? value.trim() : "";
  };
  const withoutTrailingSlash = (url: string) => url.trim().replace(/\/+$/, "");
  const baseUrl = withoutTrailingSlash(instanceValue("ANTHROPIC_BASE_URL"));
  const settingsBaseUrl = withoutTrailingSlash(input.settingsBaseUrl ?? "");
  if (
    input.timeoutMs === 0 ||
    settingsBaseUrl === "" ||
    settingsBaseUrl === baseUrl ||
    customClaudeApiEndpointHost(baseUrl) === undefined
  ) {
    return undefined;
  }
  const authToken = instanceValue("ANTHROPIC_AUTH_TOKEN");
  const apiKey = instanceValue("ANTHROPIC_API_KEY");
  const httpClient = yield* HttpClient.HttpClient;
  return yield* httpClient
    .execute(
      HttpClientRequest.get(`${baseUrl}/v1/models`).pipe(
        HttpClientRequest.setUrlParam("limit", "1000"),
        HttpClientRequest.setHeaders({
          "anthropic-version": "2023-06-01",
          ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
          ...(apiKey ? { "x-api-key": apiKey } : {}),
        }),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ModelsResponse)),
      // A redirect must not carry the credentials to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout(Duration.millis(input.timeoutMs)),
      Effect.map(({ data }) =>
        data
          .filter(({ id }) => /claude|anthropic/i.test(id))
          .map(({ id, display_name, description }): ClaudeModelInfo => ({
            value: id,
            displayName: display_name ?? id,
            description: description ?? "",
          })),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Claude instance endpoint did not list its models.", {
          errorTag: error._tag,
        }).pipe(Effect.as(null)),
      ),
    );
});
