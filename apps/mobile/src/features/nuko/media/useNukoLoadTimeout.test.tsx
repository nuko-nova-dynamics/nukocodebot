import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useNukoLoadTimeout } from "./useNukoLoadTimeout";

function Probe(props: { readonly load: string | null; readonly done: boolean }) {
  return <p>{useNukoLoadTimeout(props.load, props.done) ? "too long" : "waiting"}</p>;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it("reports a download that hangs, waits again after Retry, and yields to a late file", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = (load: string | null, done: boolean) =>
    act(async () => root.render(<Probe load={load} done={done} />));
  const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

  await show("clip|0", false);
  await wait(19_000);
  expect(container.textContent).toBe("waiting");
  await wait(1_000);
  expect(container.textContent).toBe("too long");

  await show("clip|1", false);
  expect(container.textContent).toBe("waiting");
  await wait(20_000);
  expect(container.textContent).toBe("too long");

  await show("clip|1", true);
  expect(container.textContent).toBe("waiting");
  await show("clip|1", false);
  await wait(20_000);
  expect(container.textContent, "a pause to buffer while playing").toBe("waiting");
  await act(async () => root.unmount());
});
