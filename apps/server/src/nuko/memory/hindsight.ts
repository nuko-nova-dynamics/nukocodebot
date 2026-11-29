import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { MemoryConfig } from "./config.ts";

export class MemoryUnavailable extends Schema.TaggedError<MemoryUnavailable>()(
  "MemoryUnavailable",
  {},
) {
  override get message() {
    return "Hindsight is unavailable.";
  }
}

const RecallResponse = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
});
const RetainResponse = Schema.Struct({
  success: Schema.Literal(true),
  bank_id: Schema.String,
  items_count: Schema.Literal(1),
  async: Schema.Literal(false),
});

const isRecallResponse = Schema.is(RecallResponse);
const isRetainResponse = Schema.is(RetainResponse);

const post = Effect.fn("Hindsight.post")(function* (
  config: MemoryConfig,
  bank: string,
  recall: boolean,
  body: object,
  timeoutMs: number,
) {
  const endpoint = new URL(
    `v1/default/banks/${encodeURIComponent(bank)}/memories${recall ? "/recall" : ""}`,
    config.url,
  );
  const request = HttpClientRequest.post(endpoint);
  return yield* (
    config.key === undefined ? request : HttpClientRequest.bearerToken(request, config.key)
  ).pipe(
    HttpClientRequest.bodyJson(body),
    Effect.flatMap((request) =>
      HttpClient.HttpClient.use((http) => HttpClient.withScope(http).execute(request)),
    ),
    Effect.flatMap((response) =>
      // A bank exists only after its first save; recalling from one that was never written is empty.
      recall && response.status === 404
        ? Effect.succeed<unknown>({ results: [] })
        : HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.json)),
    ),
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeout(timeoutMs),
    // The remote error or response can contain memory text or credentials.
    Effect.mapError(() => new MemoryUnavailable()),
  );
});

export interface RecallResult {
  readonly matches: readonly { readonly bank: string; readonly text: string }[];
  readonly unavailableBanks: readonly string[];
}

export const recallBanks = Effect.fn("Hindsight.recallBanks")(function* (
  config: MemoryConfig,
  banks: readonly string[],
  query: string,
  maxTokens: number,
  timeoutMs: number,
) {
  const results = yield* Effect.forEach(
    new Set(banks),
    (bank) =>
      post(config, bank, true, { query, budget: "low", max_tokens: maxTokens }, timeoutMs).pipe(
        Effect.flatMap((body) =>
          isRecallResponse(body)
            ? Effect.succeed(body.results.map(({ text }) => ({ bank, text })))
            : Effect.fail(new MemoryUnavailable()),
        ),
        Effect.match({
          onSuccess: (matches) => ({ bank, matches }),
          onFailure: () => ({ bank, matches: undefined }),
        }),
      ),
    { concurrency: "unbounded" },
  );
  const unavailableBanks: string[] = [];
  const groups: Array<RecallResult["matches"]> = [];
  for (const { bank, matches } of results) {
    if (matches === undefined) unavailableBanks.push(bank);
    else groups.push(matches);
  }
  // Keep each bank's ranking and give each bank a turn before taking its next hit.
  // The service can return one fact as both a fact and an observation with the same text.
  const seen = new Set<string>();
  const matches: Array<RecallResult["matches"][number]> = [];
  for (let rank = 0; groups.some((group) => rank < group.length); rank++) {
    for (const group of groups) {
      const match = group[rank];
      if (match === undefined || seen.has(match.text)) continue;
      seen.add(match.text);
      matches.push(match);
    }
  }
  return { matches, unavailableBanks };
});

function documentKeyBytes(bank: string, content: string) {
  return new TextEncoder().encode(JSON.stringify([bank, content]));
}

export const retain = Effect.fn("Hindsight.retain")(function* (
  config: MemoryConfig,
  bank: string,
  content: string,
) {
  const documentId = yield* Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, documentKeyBytes(bank, content)),
  ).pipe(Effect.provide(Digest.layerWebCrypto));
  const response = yield* post(
    config,
    bank,
    false,
    { items: [{ content, document_id: documentId }] },
    30_000,
  );
  if (!isRetainResponse(response) || response.bank_id !== bank) {
    return yield* new MemoryUnavailable();
  }
});
