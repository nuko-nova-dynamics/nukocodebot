import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";

describe("DiffFilePathCopyButton", () => {
  it("names the button Copied while the checkmark shows", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(
      <DiffFilePathCopyButton filePath="src/index.ts" workspaceRoot={undefined} />,
      { router: false },
    );

    // nuko: the label lasts one second, which a busy runner can spend before the first look.
    using _timers = fakeTimers();
    await userEvent.click(screen.getByRole("button", { name: "Copy file path" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTime(1_000));
    await expect.element(screen.getByRole("button", { name: "Copy file path" })).toBeVisible();
    writeText.mockRestore();
  });
});
