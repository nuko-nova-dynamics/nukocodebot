import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { nukoPosterState } from "./nukoPosterState";

const state = (
  result: AsyncResult.AsyncResult<unknown, unknown>,
  requested = true,
  cached = false,
) => nukoPosterState({ result, requested, cached });

it("tells a video that is loading from one whose file could not be read", () => {
  expect(state(AsyncResult.initial(true))).toBe("loading");
  expect(state(AsyncResult.success(null))).toBe("failed");
  expect(state(AsyncResult.success({ width: 480, height: 270 }))).toBe("ready");
});

it("says nothing about a video that is off screen, and keeps a picture it already has", () => {
  expect(state(AsyncResult.initial(), false)).toBe("idle");
  expect(state(AsyncResult.success(null), true, true)).toBe("ready");
});
