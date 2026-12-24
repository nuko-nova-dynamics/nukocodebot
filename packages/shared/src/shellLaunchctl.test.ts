import { it as effectIt } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import { PosixProbeTimeoutError, type PosixProbe, readPathFromLaunchctl } from "./shell.ts";

effectIt.effect("queries the fixed launchctl PATH fallback with an empty child environment", () =>
  Effect.gen(function* () {
    const probe = vi.fn<PosixProbe>(() => Effect.succeed(" \t/usr/bin:/bin\n"));

    expect(yield* readPathFromLaunchctl(probe)).toBe("/usr/bin:/bin");
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      "/bin/launchctl",
      ["getenv", "PATH"],
      Duration.seconds(2),
      {},
    );
  }),
);

effectIt.effect.each(["", " \t\n"])(
  "leaves the PATH fallback unset when launchctl returns %j",
  (output) =>
    Effect.gen(function* () {
      expect(yield* readPathFromLaunchctl(() => Effect.succeed(output))).toBeUndefined();
    }),
);

effectIt.effect("leaves the PATH fallback unset when launchctl is unavailable", () =>
  Effect.gen(function* () {
    expect(
      yield* readPathFromLaunchctl((file) => Effect.fail(new PosixProbeTimeoutError({ file }))),
    ).toBeUndefined();
  }),
);
