import { EnvironmentId, StandbyError, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

export const copyRoute = "/api/nuko/standby/copy/v1";
export const copyChunkChars = 64 * 1024;
export const copyChunkCount = 1024;
export const maxCopyRequestBytes = 512 * 1024;

const enrollment = {
  home: EnvironmentId,
  standby: EnvironmentId,
  bot: ThreadId,
  enrollmentId: Schema.String.check(Schema.isMinLength(24), Schema.isMaxLength(64)),
};
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const chunkCount = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(copyChunkCount),
);

export const CopyRequest = Schema.Union([
  Schema.Struct({ op: Schema.Literal("enroll"), ...enrollment }),
  Schema.Struct({ op: Schema.Literal("confirm"), ...enrollment }),
  Schema.Struct({ op: Schema.Literal("retire"), ...enrollment }),
  Schema.Struct({ op: Schema.Literal("status"), ...enrollment, revision }),
  Schema.Struct({
    op: Schema.Literal("chunk"),
    ...enrollment,
    revision,
    total: chunkCount,
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThan(copyChunkCount)),
    text: Schema.String.check(Schema.isMaxLength(copyChunkChars)),
  }),
  Schema.Struct({ op: Schema.Literal("apply"), ...enrollment, revision }),
]);
export type CopyRequest = typeof CopyRequest.Type;
export type Enrollment = Pick<CopyRequest, "home" | "standby" | "bot" | "enrollmentId">;

const CopyFailure = Schema.Struct({ reason: Schema.String.check(Schema.isMaxLength(240)) });

export const isStandbyError = Schema.is(StandbyError);
export const standbyError = (message: string) => new StandbyError({ message });

export const openCopyConnection = Effect.fn("StandbyCopy.connect")(function* (
  target: EnvironmentId,
) {
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const link = yield* links
    .resolve(target)
    .pipe(Effect.mapError((error) => standbyError(error.message)));
  const url = new URL(copyRoute, link.url);
  return Effect.fn("StandbyCopy.send")(function* (input: CopyRequest) {
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${link.token}` }),
      HttpClientRequest.bodyJsonUnsafe(input),
    );
    const expiresAt = yield* Effect.gen(function* () {
      const response = yield* HttpClient.withScope(http).execute(request);
      if (response.status === 200) {
        return response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER];
      }
      const reason = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CopyFailure)),
        Effect.map(({ reason }) => reason),
        Effect.orElseSucceed(
          () =>
            "The other machine does not accept this standby link. Check both links and Nuko versions.",
        ),
      );
      return yield* standbyError(reason);
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout("15 seconds"),
      Effect.mapError((error) =>
        isStandbyError(error)
          ? error
          : standbyError("The other machine did not answer the standby request."),
      ),
    );

    const expiry = Option.flatMap(Option.fromNullishOr(expiresAt), DateTime.make);
    if (Option.isSome(expiry)) yield* links.recordExpiry(target, expiry.value);
  });
});

export const sendCopyRequest = (target: EnvironmentId, input: CopyRequest) =>
  openCopyConnection(target).pipe(Effect.flatMap((send) => send(input)));
