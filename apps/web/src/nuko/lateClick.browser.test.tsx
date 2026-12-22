import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { stopLateClicks } from "./lateClick";

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function guard(): Disposable & { stops: number } {
  const stop = stopLateClicks(document, () => {
    started.stops += 1;
  });
  const started = { stops: 0, [Symbol.dispose]: stop };
  return started;
}

function Requests(props: { readonly answered: Array<string>; readonly sendMs?: number }) {
  const [open, setOpen] = useState(["migrate", "refund", "erase"]);
  return open.map((request) => (
    <div key={request} data-nuko-request={request}>
      <button
        type="button"
        style={{ display: "block", height: 40, width: 160 }}
        onClick={() => {
          props.answered.push(request);
          setTimeout(
            () => setOpen((current) => current.filter((entry) => entry !== request)),
            props.sendMs ?? 0,
          );
        }}
      >
        Approve {request}
      </button>
    </div>
  ));
}

const approve = (request: string) => page.getByRole("button", { name: `Approve ${request}` });

it("does not answer the request that moved under a second click, or a double click", async () => {
  const answered: Array<string> = [];
  using _timers = fakeTimers();
  using guarded = guard();
  await using _view = await render(<Requests answered={answered} />);
  await userEvent.click(approve("migrate"));
  await pass(300);
  await userEvent.dblClick(approve("refund"));
  expect(answered).toEqual(["migrate"]);
  expect(guarded.stops).toBe(2);
  await pass(600);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate", "refund"]);
});

it("counts from when the answered request leaves, not from the click", async () => {
  const answered: Array<string> = [];
  using _timers = fakeTimers();
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} sendMs={9_000} />);
  await userEvent.click(approve("migrate"));
  await pass(9_100);
  await pass(3_000);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate"]);
  await pass(6_000);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate", "refund"]);
});

it("lets a click aimed at another request through at once", async () => {
  const answered: Array<string> = [];
  using _timers = fakeTimers();
  using guarded = guard();
  await using _view = await render(<Requests answered={answered} />);
  await userEvent.click(approve("migrate"));
  await pass(300);
  await userEvent.click(approve("erase"));
  await pass(300);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate", "erase", "refund"]);
  expect(guarded.stops).toBe(0);
});
