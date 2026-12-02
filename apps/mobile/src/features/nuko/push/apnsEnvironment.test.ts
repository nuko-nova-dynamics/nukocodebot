import { describe, expect, it } from "vite-plus/test";

import { apnsEnvironment } from "./apnsEnvironment";

describe("apnsEnvironment", () => {
  it("registers a TestFlight build, which has no provisioning profile, for production APNs", () => {
    expect(apnsEnvironment(null, true)).toBe("production");
  });

  it("follows the entitlement when the build embeds a provisioning profile", () => {
    expect(apnsEnvironment("development", false)).toBe("sandbox");
    expect(apnsEnvironment("production", false)).toBe("production");
  });

  it("reports no environment for a simulator build", () => {
    expect(apnsEnvironment(null, false)).toBeNull();
  });
});
