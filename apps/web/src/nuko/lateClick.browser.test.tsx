import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { stopLateClicks } from "./lateClick";

const guard = (): Disposable => ({ [Symbol.dispose]: stopLateClicks(document) });

function Requests(props: { readonly answered: Array<string> }) {
  const [open, setOpen] = useState(["migrate", "refund", "erase"]);
  return open.map((request) => (
    <div key={request} data-nuko-request={request}>
      <button
        type="button"
        style={{ display: "block", height: 40, width: 160 }}
        onClick={() => {
          props.answered.push(request);
          setOpen((current) => current.filter((entry) => entry !== request));
        }}
      >
        Approve {request}
      </button>
    </div>
  ));
}

it("does not answer the request that moved under a second click", async () => {
  const answered: Array<string> = [];
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} />);
  await userEvent.click(page.getByRole("button", { name: "Approve migrate" }));
  await userEvent.click(page.getByRole("button", { name: "Approve refund" }));
  expect(answered).toEqual(["migrate"]);
  await userEvent.click(page.getByRole("button", { name: "Approve refund" }));
  expect(answered).toEqual(["migrate", "refund"]);
});

it("lets a click aimed at another request through at once", async () => {
  const answered: Array<string> = [];
  using _guard = guard();
  await using _view = await render(<Requests answered={answered} />);
  await userEvent.click(page.getByRole("button", { name: "Approve migrate" }));
  await userEvent.click(page.getByRole("button", { name: "Approve erase" }));
  expect(answered).toEqual(["migrate", "erase"]);
});
