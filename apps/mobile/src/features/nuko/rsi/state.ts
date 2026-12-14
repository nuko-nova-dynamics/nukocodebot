import { createRsiEnvironmentAtoms } from "@t3tools/client-runtime/nuko/rsi";

import { connectionAtomRuntime } from "../../../connection/runtime";

export const rsiEnvironment = createRsiEnvironmentAtoms(connectionAtomRuntime);
