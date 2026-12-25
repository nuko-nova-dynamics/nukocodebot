import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  NukoBotTools,
  NukoBotToolsPeerReply,
  NukoBotToolsPeerRequest,
} from "@t3tools/contracts/nuko/botTools";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { NukoBotToolsService } from "./tag.ts";

export const botToolsPeerRoute = "/api/nuko/bot-tools/check/v1";
const maxRequestBytes = 4 * 1024;

const decodeRequest = Schema.decodeUnknownEffect(NukoBotToolsPeerRequest);
const decodeTools = Schema.decodeUnknownEffect(Schema.fromJsonString(NukoBotTools));
// Encoding through the schema drops anything a check carries beyond its fields.
const encodeReply = Schema.encodeEffect(NukoBotToolsPeerReply);

const refused = (status: number, reason: string) =>
  HttpServerResponse.jsonUnsafe({ reason }, { status, headers: { "cache-control": "no-store" } });

/**
 * Answers a Bot's home that asks how the Bot's names look here. Only the peer session that sent
 * this machine the named enrollment's copy, once accepted, may ask, and only about the names in
 * that copy; the answer holds statuses and details, never a value.
 */
export const botToolsPeerRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const botTools = yield* NukoBotToolsService;
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    // A managed policy turns links off here: the standby refuses its home's link until it no longer does.
    const linksDisabled = managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments");
    return HttpRouter.add(
      "POST",
      botToolsPeerRoute,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // A browser never holds a link's token; refuse one before reading credentials.
        if (request.headers.origin !== undefined) return refused(403, "A peer link is required.");
        if (linksDisabled !== undefined) return refused(403, linksDisabled);
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const caller = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
        if (Option.isNone(caller)) return refused(401, "The link was refused. Check both links.");
        if (!caller.value.peerLink) return refused(403, "A peer link is required.");
        if (Number(request.headers["content-length"] ?? "0") > maxRequestBytes)
          return refused(413, "The request is too large.");
        const decoded = yield* request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxRequestBytes)),
          Effect.flatMap(decodeRequest),
          Effect.option,
        );
        if (Option.isNone(decoded)) return refused(400, "The request is incompatible.");
        // The standby's tables exist once its standby service has started. A removed standby's
        // old copy can outlive its re-enrollment, so only the enrollment home names counts.
        const [copy] = yield* sql<{
          readonly tools: string | null;
          readonly snapshot: number;
          readonly approved: number | null;
        }>`
          SELECT json_extract(copy.snapshot_json, '$.botConfig.tools') AS tools,
            copy.snapshot_json IS NOT NULL AS snapshot, decision.approved
          FROM nuko_standby_copy AS copy
          LEFT JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
          WHERE copy.enrollment_id = ${decoded.value.enrollmentId}
            AND copy.home = ${decoded.value.home} AND copy.bot = ${decoded.value.bot}
            AND copy.session_id = ${caller.value.sessionId}
        `.pipe(Effect.orElseSucceed(() => []));
        if (copy !== undefined && copy.approved === null)
          return HttpServerResponse.jsonUnsafe(
            {
              reason: "This machine's owner hasn't approved the Bot here yet.",
              awaitingApproval: true,
            },
            { status: 409, headers: { "cache-control": "no-store" } },
          );
        if (copy === undefined || copy.approved !== 1 || copy.snapshot !== 1)
          return refused(409, "This machine doesn't stand by for that Bot.");
        const tools = copy.tools === null ? {} : yield* decodeTools(copy.tools);
        const reply = yield* botTools.checkNames(tools).pipe(Effect.flatMap(encodeReply));
        return HttpServerResponse.jsonUnsafe(reply, { headers: { "cache-control": "no-store" } });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not answer a linked machine's Bot tools check.", { cause }).pipe(
            Effect.as(refused(500, "This machine could not check the names.")),
          ),
        ),
      ),
    );
  }),
);
