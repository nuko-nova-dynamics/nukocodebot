import type { OrchestrationV2Command, ThreadBotConfig } from "@t3tools/contracts";

/** Only in-process launch code can opt in; JSON inputs cannot express the symbol. */
export const NUKO_BOT_SETUP_PROMPT = Symbol("nuko.botSetupPrompt");

export function nukoBotLaunchConfig(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): ThreadBotConfig | undefined {
  const incoming: ThreadBotConfig | undefined = command.botConfig;
  if (incoming === undefined) return undefined;
  const { setupPromptId: _untrusted, ...config } = incoming;
  const message = command.initialMessage;
  return NUKO_BOT_SETUP_PROMPT in command &&
    command[NUKO_BOT_SETUP_PROMPT] === true &&
    command.createdBy === "user" &&
    command.creationSource === "server" &&
    command.linkOrigin === undefined &&
    command.importedNativeThread === undefined &&
    config.greets !== true &&
    config.standbyOf === undefined &&
    message !== undefined &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined
    ? { ...config, setupPromptId: message.messageId }
    : config;
}
