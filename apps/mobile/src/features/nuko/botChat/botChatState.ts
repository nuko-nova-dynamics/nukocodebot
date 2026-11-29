import { createBotChatEnvironmentAtoms } from "@t3tools/client-runtime/nuko/bot-chat";

import { connectionAtomRuntime } from "../../../connection/runtime";

export const botChatEnvironment = createBotChatEnvironmentAtoms(connectionAtomRuntime);
