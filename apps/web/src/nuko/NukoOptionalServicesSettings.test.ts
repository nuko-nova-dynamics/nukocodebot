import { describe, expect, it } from "vite-plus/test";

import { nukoServiceStatus } from "./NukoOptionalServicesSettings";

const services = {
  sharedMemory: true,
  onePassword: false,
  instabox: false,
  modelProxy: true,
};

describe("optional services rows", () => {
  it("reads each service from the server, and nothing from a server too old to say", () => {
    expect(nukoServiceStatus("sharedMemory", services)).toBe("on");
    expect(nukoServiceStatus("onePassword", services)).toBe("off");
    expect(nukoServiceStatus("sharedMemory", undefined)).toBeNull();
  });

  it("reads the model proxy from the server, which sees its own environment", () => {
    expect(nukoServiceStatus("modelProxy", services)).toBe("on");
    expect(nukoServiceStatus("modelProxy", { ...services, modelProxy: false })).toBe("off");
    // A server from before it sent the proxy says nothing about it.
    const { modelProxy: _proxy, ...older } = services;
    expect(nukoServiceStatus("modelProxy", older as typeof services)).toBeNull();
  });

  it("reads Needs setup when memory has an engine a Bot can't save to yet", () => {
    expect(
      nukoServiceStatus("sharedMemory", {
        ...services,
        sharedMemory: false,
        sharedMemoryMissing: "banks",
      }),
    ).toBe("needs-setup");
    expect(nukoServiceStatus("sharedMemory", { ...services, sharedMemory: false })).toBe("off");
  });
});
