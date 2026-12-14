import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import * as HostProcess from "./HostProcess.ts";

it("LinuxLibc builds no diagnostic report off Linux", () => {
  const getReport = vi.spyOn(process.report, "getReport").mockReturnValue({});
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    assert.strictEqual(HostProcess.LinuxLibc.defaultValue(), "gnu");
    assert.strictEqual(getReport.mock.calls.length, 0);
  } finally {
    Object.defineProperty(process, "platform", platform);
    getReport.mockRestore();
  }
});
