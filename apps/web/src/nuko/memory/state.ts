import { createMemoryCleanupEnvironmentAtoms } from "@t3tools/client-runtime/nuko/memory-cleanup";

import { connectionAtomRuntime } from "~/connection/runtime";

export const memoryCleanupEnvironment = createMemoryCleanupEnvironmentAtoms(connectionAtomRuntime);
