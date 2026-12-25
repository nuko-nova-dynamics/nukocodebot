import { useEffect, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { isLateKey, onLateClickStopped, stopLateClicks } from "./lateClick";

const time: { now: number; clicksMadeAt: number | null } = { now: 0, clicksMadeAt: null };

function clockOnlyTheTestMoves(): Disposable {
  const timers = fakeTimers();
  const reading = vi.spyOn(performance, "now").mockImplementation(() => time.now);
  const real = Object.getOwnPropertyDescriptor(Event.prototype, "timeStamp")!;
  Object.assign(time, { now: 0, clicksMadeAt: null });
  Object.defineProperty(Event.prototype, "timeStamp", {
    ...real,
    get: () => time.clicksMadeAt ?? time.now,
  });
  return {
    [Symbol.dispose]: () => {
      Object.defineProperty(Event.prototype, "timeStamp", real);
      reading.mockRestore();
      timers[Symbol.dispose]();
    },
  };
}

const pass = (ms: number) => {
  time.now += ms;
  return act(() => vi.advanceTimersByTimeAsync(ms));
};

const pageIsBusyFor = (ms: number) => {
  time.now += ms;
  vi.advanceTimersByTime(ms);
};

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
  using _clock = clockOnlyTheTestMoves();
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
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} sendMs={61_000} />);
  await userEvent.click(approve("migrate"));
  await pass(61_000);
  await pass(300);
  await pass(3_000);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate"]);
  await pass(6_000);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate", "refund"]);
});

it("stops a click just as a request leaves that took over a minute", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} sendMs={61_000} />);
  await userEvent.click(approve("migrate"));
  await pass(61_000);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate"]);
});

it("lets a click aimed at another request through at once", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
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

it("stops the second half of a double click that a busy page handles late", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  const stopTelling = onLateClickStopped(() => pageIsBusyFor(700));
  await using _view = await render(<Requests answered={answered} />);
  await userEvent.click(approve("migrate"));
  await pass(300);
  time.clicksMadeAt = time.now;
  await userEvent.dblClick(approve("refund"));
  expect(answered).toEqual(["migrate"]);
  stopTelling();
  time.clicksMadeAt = null;
  await pass(600);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate", "refund"]);
});

it("stops a double click that begins as the guard ends, until the clicks pause", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} sendMs={10_000} />);
  await userEvent.click(approve("migrate"));
  await pass(10_000);
  await pass(300);
  for (const wait of [4_900, 200, 400]) {
    await pass(wait);
    await userEvent.click(approve("refund"));
  }
  approve("refund").element().parentElement!.hidden = true;
  await pass(200);
  await userEvent.click(approve("erase"));
  expect(answered).toEqual(["migrate"]);
  await pass(600);
  await userEvent.click(approve("erase"));
  expect(answered).toEqual(["migrate", "erase"]);
});

it("stops a click made right after an answer that a busy page handles much later", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} />);
  await userEvent.click(approve("migrate"));
  await pass(300);
  await pass(300);
  time.clicksMadeAt = time.now;
  await pass(6_000);
  await userEvent.click(approve("refund"));
  expect(answered).toEqual(["migrate"]);
});

it("stops a late press of Space that a busy page is slow to handle", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} />);
  const press = async (request: string) => {
    (approve(request).element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
  };
  await press("migrate");
  await pass(300);
  time.clicksMadeAt = time.now;
  document.addEventListener("keyup", () => pageIsBusyFor(120), { once: true });
  await press("refund");
  expect(answered).toEqual(["migrate"]);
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
  using _clock = clockOnlyTheTestMoves();
  using _guard = guard();
  await using _view = await render(<Enrollment decided={decided} />);
  await userEvent.click(page.getByRole("button", { name: "Approve" }));
  await pass(900);
  await userEvent.click(page.getByRole("button", { name: "Revoke" }));
  expect(decided).toEqual(["Approve"]);
});

it("does not answer the next request with a second or a held press of the same key", async () => {
  const answered: Array<string> = [];
  using _clock = clockOnlyTheTestMoves();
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
  using _clock = clockOnlyTheTestMoves();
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
