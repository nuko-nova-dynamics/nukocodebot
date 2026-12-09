import { createBoxEnvironmentAtoms } from "@t3tools/client-runtime/nuko/boxes";

import { connectionAtomRuntime } from "~/connection/runtime";

export const boxEnvironment = createBoxEnvironmentAtoms(connectionAtomRuntime);
