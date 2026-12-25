import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { StandbyApproval, StandbyError } from "@t3tools/contracts/nuko/standby";
import { StandbyHandBack } from "@t3tools/contracts/nuko/standbyChat";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { isStandbyGatewayStatus } from "./peerRoute.ts";

export const copyRoute = "/api/nuko/standby/copy/v1";
export const copyChunkChars = 64 * 1024;
export const copyChunkCount = 1024;
export const maxCopyRequestBytes = 2 * 1024 * 1024;
export const maxHandBackBytes = 1024 * 1024;
export const standbyChatProtocolHeader = "x-nuko-standby-chat";

const enrollment = {
  home: EnvironmentId,
  standby: EnvironmentId,
  bot: ThreadId,
  enrollmentId: Schema.String.check(Schema.isMinLength(24), Schema.isMaxLength(64)),
  chatProtocol: Schema.optionalKey(Schema.Literal(1)),
};
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const chunkCount = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(copyChunkCount),
);

export const CopyRequest = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("verifyLink"),
    ...enrollment,
    digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  }),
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
  Schema.Struct({ op: Schema.Literal("handBack"), ...enrollment, record: StandbyHandBack }),
]);
export type CopyRequest = typeof CopyRequest.Type;
export type Enrollment = Pick<CopyRequest, "home" | "standby" | "bot" | "enrollmentId">;

const CopyFailure = Schema.Struct({ reason: Schema.String.check(Schema.isMaxLength(240)) });

/** What the standby says back. An older standby says nothing; an older home ignores it. */
export const CopyAnswer = Schema.Struct({ approval: Schema.optionalKey(StandbyApproval) });
export type CopyAnswer = typeof CopyAnswer.Type;
const noAnswer: CopyAnswer = {};

class StandbyPeerError extends Schema.TaggedError<StandbyPeerError>()("StandbyPeerError", {
  kind: Schema.Literals(["unreachable", "rejected"]),
  message: Schema.String,
}) {}

const isPeerError = Schema.is(StandbyPeerError);
export const isStandbyError = Schema.is(StandbyError);
export const standbyError = (message: string) => new StandbyError({ message });

export const openCopyConnection = Effect.fn("StandbyCopy.connect")(function* (
  target: EnvironmentId,
  route?: string,
  requireChat = false,
) {
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const link = yield* links.resolve(target, route).pipe(
    Effect.mapError(
      (error) =>
        new StandbyPeerError({
          kind:
            error.reason === "unreachable" && !error.message.includes("certificate")
              ? "unreachable"
              : "rejected",
          message: error.message,
        }),
    ),
  );
  const url = new URL(copyRoute, link.url);
  return Effect.fn("StandbyCopy.send")(function* (input: CopyRequest) {
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${link.token}` }),
      HttpClientRequest.bodyJsonUnsafe({ ...input, chatProtocol: 1 }),
    );
    const { expiresAt, answer } = yield* Effect.gen(function* () {
      const response = yield* HttpClient.withScope(http).execute(request);
      if (response.status === 200) {
        if (requireChat && response.headers[standbyChatProtocolHeader] !== "1") {
          return yield* new StandbyPeerError({
            kind: "rejected",
            message: "Update home to a Nuko version that supports standby chat.",
          });
        }
        return {
          expiresAt: response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER],
          answer: yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(CopyAnswer)),
            Effect.orElseSucceed(() => noAnswer),
          ),
        };
      }
      const reason = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CopyFailure)),
        Effect.map(({ reason }) => reason),
        Effect.orElseSucceed(
          () =>
            "The other machine does not accept this standby link. Check both links and Nuko versions.",
        ),
      );
      return yield* new StandbyPeerError({
        kind: isStandbyGatewayStatus(response.status) ? "unreachable" : "rejected",
        message: reason,
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout("15 seconds"),
      Effect.mapError((error) =>
        isPeerError(error)
          ? error
          : new StandbyPeerError({
              kind:
                PeerLinks.certificateErrorCode(error) === undefined ? "unreachable" : "rejected",
              message: "The other machine did not answer the standby request.",
            }),
      ),
    );

    const expiry = Option.flatMap(Option.fromNullishOr(expiresAt), DateTime.make);
    if (Option.isSome(expiry)) yield* links.recordExpiry(target, expiry.value);
    return answer;
  });
});

export const standbyLinkDigest = (token: string) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(token)),
  ).pipe(Effect.provide(Digest.layerWebCrypto), Effect.orDie);

export const verifyStandbyLink = Effect.fn("StandbyCopy.verifyLink")(function* (
  target: EnvironmentId,
  digest: string,
) {
  const links = yield* PeerLinks.PeerLinks;
  const link = yield* links
    .resolve(target)
    .pipe(Effect.mapError((error) => standbyError(error.message)));
  return Mac.timingSafeEqual(
    Buffer.from(digest, "hex"),
    Buffer.from(yield* standbyLinkDigest(link.token), "hex"),
  );
});

export const sendCopyRequest = (target: EnvironmentId, input: CopyRequest) =>
  openCopyConnection(target).pipe(
    Effect.flatMap((send) => send(input)),
    Effect.mapError((error) => standbyError(error.message)),
  );

export const probeHome = Effect.fn("StandbyCopy.probeHome")(function* (enrollment: Enrollment) {
  const links = yield* PeerLinks.PeerLinks;
  const stored = yield* links.get(enrollment.home).pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(stored) || stored.value.urls.length === 0) {
    return { state: "rejected", reason: "Link to the bot’s home again." } as const;
  }
  const rejections: string[] = [];
  const answered = yield* Effect.raceAll(
    stored.value.urls.map((route) =>
      openCopyConnection(enrollment.home, route, true).pipe(
        Effect.flatMap((send) => send({ ...enrollment, op: "confirm" })),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error.kind === "rejected") rejections.push(error.message);
          }),
        ),
      ),
    ),
  ).pipe(Effect.option);
  if (Option.isSome(answered)) return { state: "reachable" } as const;
  if (rejections[0] !== undefined) return { state: "rejected", reason: rejections[0] } as const;
  return { state: "unreachable" } as const;
});
