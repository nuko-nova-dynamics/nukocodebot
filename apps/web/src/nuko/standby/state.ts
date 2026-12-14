import { createStandbyEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby";
import { createStandbyChatEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby-chat";

import { connectionAtomRuntime } from "~/connection/runtime";
import { botChatEnvironment } from "~/nuko/botUi/state";

export const standbyEnvironment = createStandbyEnvironmentAtoms(
  connectionAtomRuntime,
  botChatEnvironment.toolMachines,
);
export const standbyChatEnvironment = createStandbyChatEnvironmentAtoms(connectionAtomRuntime);
