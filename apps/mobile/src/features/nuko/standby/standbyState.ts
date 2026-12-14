import { createStandbyEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { botChatEnvironment } from "../botChat/botChatState";

export const standbyEnvironment = createStandbyEnvironmentAtoms(
  connectionAtomRuntime,
  botChatEnvironment.toolMachines,
);
