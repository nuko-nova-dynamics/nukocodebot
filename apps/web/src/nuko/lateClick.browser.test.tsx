import { useEffect, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { isLateKey, onLateClickStopped, stopLateClicks } from "./lateClick";

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function guard(): Disposable & { stops: number } {
  const stopTelling = onLateClickStopped(() => {
    started.stops += 1;
  });
  const stop = stopLateClicks(document);
  const started = {
    stops: 0,
    [Symbol.dispose]: () => {
      stop();
      stopTelling();
    },
  };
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

function Enrollment(props: { readonly decided: Array<string> }) {
  const [status, setStatus] = useState("pending");
  const action = status === "pending" ? "Approve" : "Revoke";
  return (
    <div data-nuko-request={`atlas:${status}`}>
      <button
        type="button"
        style={{ height: 40, width: 160 }}
        onClick={() => {
          props.decided.push(action);
          setStatus("approved");
        }}
      >
        {action}
      </button>
    </div>
  );
}

it("does not undo an answer when its button turns into the opposite one", async () => {
  const decided: Array<string> = [];
  using _timers = fakeTimers();
  using _guard = guard();
  await using _view = await render(<Enrollment decided={decided} />);
  await userEvent.click(page.getByRole("button", { name: "Approve" }));
  await pass(900);
  await userEvent.click(page.getByRole("button", { name: "Revoke" }));
  expect(decided).toEqual(["Approve"]);
});

it("does not answer the next request with a second or a held press of the same key", async () => {
  const answered: Array<string> = [];
  using _timers = fakeTimers();
  using guarded = guard();
  await using _view = await render(<Requests answered={answered} />);
  const press = async (request: string, keys: string) => {
    (approve(request).element() as HTMLElement).focus();
    await userEvent.keyboard(keys);
    await pass(300);
  };
  await press("migrate", "{Enter}");
  await press("refund", "{Enter}");
  await press("refund", "{Enter>20/}");
  expect(answered).toEqual(["migrate"]);
  expect(guarded.stops).toBeGreaterThan(0);
  await pass(600);
  await press("refund", "{Enter}");
  expect(answered).toEqual(["migrate", "refund"]);
  await press("erase", "{ArrowDown}{Enter}");
  expect(answered).toEqual(["migrate", "refund", "erase"]);
});

it("does not answer the next part of a question with a second press of its number", async () => {
  const picked: Array<number> = [];
  function Parts() {
    const [part, setPart] = useState(0);
    const card = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== "1" || isLateKey(event, card.current)) return;
        picked.push(part);
        setPart(part + 1);
      };
      document.addEventListener("keydown", onKey);
      return () => document.removeEventListener("keydown", onKey);
    }, [part]);
    return (
      <div ref={card} data-nuko-request={`release:${part}`}>
        Part {part}
      </div>
    );
  }
  using _timers = fakeTimers();
  using _guard = guard();
  await using _view = await render(<Parts />);
  await userEvent.keyboard("1");
  await pass(900);
  await userEvent.keyboard("1");
  expect(picked).toEqual([0]);
  await pass(600);
  await userEvent.keyboard("1");
  expect(picked).toEqual([0, 1]);
});
