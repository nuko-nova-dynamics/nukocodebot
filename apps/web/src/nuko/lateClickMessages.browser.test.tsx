import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { ToastProvider, toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";
import { answersRequest, stopLateClicks } from "./lateClick";

function clickAt(button: Element, spot = button.getBoundingClientRect()) {
  button.dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      detail: 1,
      clientX: spot.x + spot.width / 2,
      clientY: spot.y + spot.height / 2,
    }),
  );
}

async function show(titles: ReadonlyArray<string>, approve: () => void) {
  await act(() => {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: "Pixel 9 wants to connect",
        timeout: 0,
        actionProps: { ...answersRequest("pixel"), children: "Approve", onClick: approve },
      }),
    );
    for (const title of titles) {
      const id: string = toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          timeout: 0,
          actionProps: { children: `Close ${title}`, onClick: () => toastManager.close(id) },
        }),
      );
    }
  });
}

const button = (name: string) => page.getByRole("button", { name, exact: true }).element();

it.each(["its button", "its X"])(
  "stops a late click on Approve after a message goes away by %s",
  async (way) => {
    const approve = vi.fn();
    const stop = stopLateClicks(document);
    await using _view = await render(<ToastProvider>{null}</ToastProvider>);
    await show(["Offline"], approve);
    const first =
      way === "its X"
        ? page.getByRole("button", { name: "Dismiss notification" }).first().element()
        : button("Close Offline");
    const spot = first.getBoundingClientRect();
    await act(() => clickAt(first, spot));
    await act(() => clickAt(button("Approve"), spot));
    expect(approve).not.toHaveBeenCalled();
    stop();
    await act(() => toastManager.close());
  },
);

it("closes several messages one after another without extra clicks", async () => {
  const stop = stopLateClicks(document);
  await using _view = await render(<ToastProvider>{null}</ToastProvider>);
  await show(["One", "Two", "Three"], () => {});
  const spot = button("Close Three").getBoundingClientRect();
  for (const title of ["Three", "Two", "One"]) {
    await act(() => clickAt(button(`Close ${title}`), spot));
    await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
  }
  stop();
  await act(() => toastManager.close());
});
