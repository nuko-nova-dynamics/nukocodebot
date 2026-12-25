import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  CopyRequest,
  copyRoute,
  maxCopyRequestBytes,
  standbyChatProtocolHeader,
  standbyLinkDigest,
} from "./peerCopy.ts";
import { StandbyService } from "./StandbyService.ts";

const response = (status: number, reason: string) =>
  HttpServerResponse.jsonUnsafe({ reason }, { status, headers: { "cache-control": "no-store" } });

export const standbyCopyRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* StandbyService;
    return HttpRouter.add(
      "POST",
      copyRoute,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return response(403, "A peer link is required.");
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const authenticated = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
        if (Option.isNone(authenticated))
          return response(401, "The standby link was refused. Check both links.");
        const peer = authenticated.value;
        if (!peer.peerLink) return response(403, "A peer link is required.");
        if (Number(request.headers["content-length"] ?? "0") > maxCopyRequestBytes)
          return response(413, "The standby request is too large.");
        const decoded = yield* request.json.pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(maxCopyRequestBytes),
          ),
          Effect.flatMap(Schema.decodeUnknownEffect(CopyRequest)),
          Effect.option,
        );
        if (Option.isNone(decoded)) return response(400, "The standby request is incompatible.");
        const token = EnvironmentAuth.parseBearerToken(request);
        if (token === null) return response(401, "The standby link was refused. Check both links.");
        const digest = yield* standbyLinkDigest(token);
        return yield* service.receive(decoded.value, peer.sessionId, digest).pipe(
          Effect.match({
            onFailure: (error) => response(409, error.message),
            onSuccess: (answer) =>
              HttpServerResponse.jsonUnsafe(answer, {
                headers: {
                  "cache-control": "no-store",
                  [standbyChatProtocolHeader]: "1",
                  ...(peer.linkExpiresAt === undefined
                    ? {}
                    : {
                        [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(
                          peer.linkExpiresAt,
                        ),
                      }),
                },
              }),
          }),
        );
      }),
    );
  }),
);
