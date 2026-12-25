import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "../memory/controlRules.ts";
import { holdsSecret } from "../memory/secrets.ts";
import { renderOwnerText } from "../owner.ts";
import { nukoAskedPrivately, nukoReportsPrivateWork } from "../privateTurn.ts";

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message: renderOwnerText(message) });

export const nukoGuardPrivateSend = Effect.fn("Nuko.guardPrivateSend")(function* (
  message: string,
  listOnly: boolean,
) {
  const { thread, nukoCallerRun } = yield* McpInvocationContext.McpInvocationContext;
  if (thread?.bot !== true) return;
  if (listOnly && holdsSecret(message))
    return yield* refuse("Not sent: it holds a secret. Send it again without the value.");
  const { threadId } = thread;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const nowMs = yield* Clock.currentTimeMillis;
  const rules = yield* loadActiveControlRulesReadOnly(sql, threadId, { nowMs });
  const isPrivateTurn = listOnly ? nukoAskedPrivately : nukoReportsPrivateWork;
  const askedPrivately =
    sql !== undefined &&
    nukoCallerRun != null &&
    (yield* isPrivateTurn(sql, threadId, nukoCallerRun.id, rules, nowMs).pipe(
      Effect.mapError(() => refuse("Not sent: Nuko could not read this turn. Try again.")),
    ));
  if (
    askedPrivately ||
    (listOnly && isMessageSuppressedByControlRules(rules, undefined, message, undefined, nowMs))
  )
    return yield* refuse(
      "Not sent: {{owner}} asked for this off the record, or to forget or withhold it. If your reply reaches {{them}}, say it there; otherwise leave it out.",
    );
});
