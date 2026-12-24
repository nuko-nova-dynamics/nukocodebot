import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { useBotFidget } from "./useBotFidget";

function Avatar() {
  return <i data-fidgeting={useBotFidget(true, 1000, 0)} />;
}

it("lets an avatar in a pop-out move while that window has focus, and not the main one", async () => {
  using _timers = fakeTimers();
  using main = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const popout = window.open("about:blank", "", "popup")!;
  using focus = vi.spyOn(popout.document, "hasFocus").mockReturnValue(false);
  {
    await using _screen = await render(
      <OwnerWindowContext value={popout}>
        {createPortal(<Avatar />, popout.document.body)}
      </OwnerWindowContext>,
    );
    let moves = 0;
    const watch = new popout.window.MutationObserver(() => (moves += 1));
    watch.observe(popout.document.body, { attributes: true, subtree: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(moves).toBe(0);

    main.mockReturnValue(false);
    focus.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(moves).toBeGreaterThan(0);
  }
  popout.close();
});
