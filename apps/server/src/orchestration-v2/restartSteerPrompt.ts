import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { nukoWithQuotedMentions } from "@t3tools/shared/nuko/typedSkills"; // nuko:
import * as Effect from "effect/Effect";

import { nukoPartsAlong, nukoTogetherPrompt } from "../nuko/messagesTogether.ts"; // nuko:
import { nukoCameWithTheStart } from "../nuko/readWithTheStart.ts"; // nuko:
import { nukoMessagePrompt, nukoMessageSkills } from "../nuko/messageSkills.ts"; // nuko:
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly thread: OrchestrationV2AppThread; // nuko:
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // nuko: what waited behind a Bot's turn begins the next one together
    const nukoAlong =
      attempt.reason === "steering_restart" || input.manualResume
        ? []
        : yield* nukoPartsAlong(store, providerMessage.threadId, attempt.runId);
    if (nukoAlong.length > 0) {
      const parts = [
        { ...providerMessage, sentAt: providerMessage.createdAt },
        ...nukoAlong.map(({ item, sentAt }) => ({
          ...withMessageReferences(item, input.session, false),
          sentAt,
        })),
      ];
      const { text, quotedAt } = nukoTogetherPrompt(input.thread, parts);
      return {
        promptText: text,
        promptAttachments: parts.flatMap((part) => part.attachments),
        nukoTypedSkills: [],
        nukoQuotedAt: quotedAt,
        carriedSteerMessageIds: [],
      };
    }
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !nukoCameWithTheStart(item) && // nuko: never part of what replaces its turn
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [withMessageReferences(item, input.session, false)]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const promptMessages = [...carriedSteers, providerMessage];
    const nukoTypedSkills = promptMessages.flatMap((part) => nukoMessageSkills(input.thread, part)); // nuko:
    const { text: promptText, quotedAt: nukoQuotedAt } = nukoWithQuotedMentions((quote) =>
      promptMessages
        .map((part, index) => {
          const text = nukoMessagePrompt(input.thread, part, quote); // nuko:
          return part.createdBy === "user" && promptMessages[index - 1]?.createdBy === "agent"
            ? `User message:\n${text}`
            : text;
        })
        .join("\n\n"),
    );
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      nukoTypedSkills, // nuko: skills any part may start
      nukoQuotedAt,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
