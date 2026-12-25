/** Shared fixtures for linkedReplyOutbox.test.ts and its moved regression tests. */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { type NukoLinkedBotReply } from "./linkedReply.ts";

export const notTold = () => Effect.die("nobody should be told that this answer was lost");

export const mac = EnvironmentId.make("env-mac");

export const film = ThreadId.make("thread-film");

export const reply: NukoLinkedBotReply = {
  botThreadId: ThreadId.make("bot-nico"),
  providerInstanceId: ProviderInstanceId.make("claude"),
  environmentId: mac,
  threadId: film,
  text: "Nico's answer to your message:\n\nYes, after 6 pm.",
  requestId: "nuko-bot-reply:run-1:env-mac/thread-film",
};

export const offline = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Linked environment did not answer.",
});

export const refused = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "The link is read-only.",
});
