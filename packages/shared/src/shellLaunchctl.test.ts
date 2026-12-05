import { expect, it, vi } from "vite-plus/test";

import { readPathFromLaunchctl } from "./shell.ts";

it("queries the fixed launchctl PATH fallback with an empty child environment", () => {
  const execFile = vi.fn(() => " \t/usr/bin:/bin\n");

  expect(readPathFromLaunchctl(execFile)).toBe("/usr/bin:/bin");
  expect(execFile).toHaveBeenCalledExactlyOnceWith("/bin/launchctl", ["getenv", "PATH"], {
    encoding: "utf8",
    timeout: 2000,
    env: {},
  });
});

it.each(["", " \t\n"])("leaves the PATH fallback unset when launchctl returns %j", (output) => {
  expect(readPathFromLaunchctl(() => output)).toBeUndefined();
});

it("leaves the PATH fallback unset when launchctl is unavailable", () => {
  expect(
    readPathFromLaunchctl(() => {
      throw new Error("fixture: launchctl unavailable");
    }),
  ).toBeUndefined();
});
