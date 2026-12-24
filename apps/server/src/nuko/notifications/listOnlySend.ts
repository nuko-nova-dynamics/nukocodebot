import { OrchestratorMcpFailure } from "@t3tools/contracts";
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

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message: renderOwnerText(message) });

export const nukoGuardListOnlySend = Effect.fn("Nuko.guardListOnlySend")(function* (
  message: string,
) {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (thread?.bot !== true) return;
  if (holdsSecret(message))
    return yield* refuse("Not sent: it holds a secret. Send it again without the value.");
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const rules = yield* loadActiveControlRulesReadOnly(sql, thread.threadId);
  if (isMessageSuppressedByControlRules(rules, undefined, message))
    return yield* refuse("Not sent: {{owner}} asked you to forget or withhold this. Leave it out.");
});
