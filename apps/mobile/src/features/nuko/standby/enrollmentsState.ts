import { createStandbyEnrollmentEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby-enrollments";

import { connectionAtomRuntime } from "../../../connection/runtime";

export const standbyEnrollmentEnvironment =
  createStandbyEnrollmentEnvironmentAtoms(connectionAtomRuntime);
