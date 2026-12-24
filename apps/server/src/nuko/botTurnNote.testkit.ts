/** Shared fixtures for botTurnNote.test.ts and its moved regression tests. */
import { ThreadId, EnvironmentId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotTurn } from "@t3tools/contracts/nuko/botTurnNote";
import {
  type OrchestrationV2ConversationMessage,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { NukoOwner } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

export const caller = {
  id: ThreadId.make("nico"),
  title: "Nico",
  botConfig: {},
  lineage: { parentThreadId: null },
};

export const at = DateTime.makeUnsafe("2026-11-29T12:00:00Z");

export const typed: OrchestrationV2ConversationMessage = {
  id: MessageId.make("typed"),
  threadId: caller.id,
  runId: RunId.make("active"),
  nodeId: null,
  role: "user",
  streaming: false,
  updatedAt: at,
  createdBy: "user",
  creationSource: "web",
  createdAt: at,
  text: "/auto-gone-fishing Ship the missing FitLog features.",
  attachments: [],
};

export const threads = (
  message: OrchestrationV2ConversationMessage,
  ...steers: OrchestrationV2ConversationMessage[]
) =>
  ({
    getThreadShell: () => Effect.succeed({ activeRunId: typed.runId }),
    getThreadRecords: () =>
      Effect.succeed({
        messages: [message, ...steers],
        turnItems: [message, ...steers].map(({ id }, ordinal) => ({
          type: "user_message",
          messageId: id,
          ordinal,
          inputIntent: ordinal === 0 ? "turn_start" : "steer",
        })),
        runs: [
          {
            id: typed.runId,
            userMessageId: steers.at(-1)?.id ?? message.id,
            startedAt: at,
            ordinal: 1,
          },
        ],
      }),
  }) as unknown as ThreadManagement.ThreadManagementService["Service"];

export const scope = {
  environmentId: EnvironmentId.make("local"),
  capabilities: new Set<never>(),
  issuedAt: 0,
  requestNamespace: "test",
  thread: {
    bot: true,
    threadId: caller.id,
    providerSessionId: "shared",
    providerInstanceId: ProviderInstanceId.make("replay"),
  },
  client: undefined,
  nukoCallerRun: { id: RunId.make("active"), enteredAt: DateTime.toEpochMillis(at) + 10000 },
};

export const capture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(McpInvocationContext, scope));

export const render = (
  metadata: { readonly nukoBotTurn?: NukoBotTurn },
  text = "Use the Example Church colors.",
) =>
  withMessageSenderNote(
    {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: caller.id,
      ...metadata,
    },
    text,
  );

export const actsForMe = { ...caller, botConfig: { actsForMe: true as const } };

export const personTurn = { bot: "Nico", personRunId: typed.runId!, personOnly: true as const };

export const unattested = { bot: "Nico", unattested: true };

export const decodeNukoOwner = Schema.decodeEffect(NukoOwner);
