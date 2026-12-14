import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { managedBoxUrl, noteBoxUse } from "./registry.ts";

/** Set on the owner's own reads of a box, which must not count as use of it. */
export const BoxReaderCall = Context.Reference<boolean>("nuko/boxes/BoxReaderCall", {
  defaultValue: () => false,
});

/** How long a call waits for a paused box to resume (instabox says up to 45 s). */
const BOX_WAKE_BUDGET_MS = 60_000;
const DEFAULT_RETRY_MS = 2_000;
const PROBE_TIMEOUT_MS = 25_000;

/** `Retry-After` in seconds, bounded to 1 to 15 s; instabox sends it with its 503 while resuming. */
export const retryAfterMs = (header: string | undefined) => {
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(15_000, Math.max(1_000, seconds * 1_000))
    : DEFAULT_RETRY_MS;
};

/**
 * Before a call to a Nuko box, reads its public address until it answers, retrying 502 and 503
 * (with `Retry-After`) for up to a minute: that request resumes a paused box, and retrying a read
 * never repeats a tool call. Never fails; a box still asleep lets the call report it unreachable.
 */
export const nukoWakeBox = Effect.fn("Nuko.wakeBox")(function* (
  httpClient: HttpClient.HttpClient,
  environmentId: string,
) {
  const url = managedBoxUrl(environmentId);
  if (url === undefined) return "not-a-box" as const;
  const started = yield* Clock.currentTimeMillis;
  if (!(yield* BoxReaderCall)) noteBoxUse(environmentId, started);
  for (;;) {
    // Never past the budget, however late in it the probe starts.
    const left = BOX_WAKE_BUDGET_MS - ((yield* Clock.currentTimeMillis) - started);
    if (left <= 0) return "still-asleep" as const;
    const answer = yield* httpClient
      .execute(HttpClientRequest.get(`${url}/.well-known/t3/environment`))
      .pipe(
        Effect.timeout(Duration.millis(Math.min(PROBE_TIMEOUT_MS, left))),
        Effect.map((response) => ({
          status: response.status,
          retryAfter: response.headers["retry-after"],
        })),
        Effect.orElseSucceed(() => ({ status: 0, retryAfter: undefined })),
      );
    if (answer.status !== 0 && answer.status !== 502 && answer.status !== 503)
      return "awake" as const;
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    const delay = retryAfterMs(answer.retryAfter);
    if (elapsed + delay >= BOX_WAKE_BUDGET_MS) return "still-asleep" as const;
    yield* Effect.sleep(Duration.millis(delay));
  }
});
