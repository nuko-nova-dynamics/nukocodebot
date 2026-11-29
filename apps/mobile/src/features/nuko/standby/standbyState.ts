import { createStandbyEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby";

import { connectionAtomRuntime } from "../../../connection/runtime";

export const standbyEnvironment = createStandbyEnvironmentAtoms(connectionAtomRuntime);
