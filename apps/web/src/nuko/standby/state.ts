import { createStandbyEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby";
import { createStandbyChatEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby-chat";

import { connectionAtomRuntime } from "~/connection/runtime";

export const standbyEnvironment = createStandbyEnvironmentAtoms(connectionAtomRuntime);
export const standbyChatEnvironment = createStandbyChatEnvironmentAtoms(connectionAtomRuntime);
